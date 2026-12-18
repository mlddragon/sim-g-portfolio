import { upstreamOf } from '../application/brain-read-support.js';
import type { ProviderUpstreamFailure } from '../ports/knowledge-provider.js';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type { AuthenticationService } from '../application/authentication-service.js';
import { DomainError } from '../domain/errors.js';
import type { AuthenticatedPrincipal } from '../domain/principal.js';
import type { RequestContext } from '../domain/request-context.js';
import { largestOperationBodyBytes } from './body-limits.js';
import { errorResponse, type ApiErrorCode } from './error-response.js';
import {
  mcpTools,
  mcpToolsByName,
  type McpOperations,
  type McpServices,
  type ToolOutcome,
} from './mcp-tools.js';

/** The ChatGPT connector's MCP endpoint (14b design, section 4). */
export interface McpDependencies {
  /** Verifies gateway access tokens only; never Google ID tokens. */
  readonly authentication: Pick<AuthenticationService, 'authenticate'>;
  /** The RFC 9728 metadata URL named in every 401 challenge. */
  readonly resourceMetadataUrl: string;
  /** Origins accepted besides none; 14f decides whether ChatGPT needs one. */
  readonly allowedOrigins?: readonly string[];
  readonly serverVersion?: string;
  /** Creates the browser confirm link for an elevation (step 6). */
  readonly confirmations: McpServices['confirmations'];
  /** Reconciliation findings for the owner (2026-11-10 design). */
  readonly reconciliation?: McpServices['reconciliation'];
  /** Fetches files attached in ChatGPT, for file_document. */
  readonly chatFiles?: McpServices['chatFiles'];
}

/** What the route needs from the HTTP composition root. */
export interface McpRouteHelpers {
  readonly operations: McpOperations;
  authenticate(request: FastifyRequest): Promise<void>;
  limitAuthenticated(request: FastifyRequest): void;
  /** Takes one mutation token; the wait in seconds when refused. */
  takeMutation(principal: string): number | undefined;
  enter(request: FastifyRequest): {
    readonly authenticated: AuthenticatedPrincipal;
    readonly context: RequestContext;
  };
  annotate(
    request: FastifyRequest,
    fields: {
      readonly tool?: string;
      readonly operationId?: string;
      readonly errorCode?: ApiErrorCode;
      readonly upstream?: ProviderUpstreamFailure;
      readonly rpcMethod?: string;
      readonly rpcReason?: McpRequestRefusal;
      readonly protocolVersion?: string;
      readonly requestedProtocolVersion?: string;
    },
  ): void;
  operate<Value>(
    reply: FastifyReply,
    run: (signal: AbortSignal) => Promise<Value>,
  ): Promise<Value>;
}

export const supportedProtocolVersions = [
  '2025-03-26',
  '2025-06-18',
  '2025-11-25',
] as const;
type ProtocolVersion = (typeof supportedProtocolVersions)[number];
const newestProtocolVersion: ProtocolVersion = '2025-11-25';
/** The specification's assumption when the header is absent. */
const defaultProtocolVersion: ProtocolVersion = '2025-03-26';

const parseFailure = Symbol('mcp_parse_failure');
type ParsedBody = { readonly value: unknown } | typeof parseFailure;
type JsonRpcId = string | number;

function isProtocolVersion(value: unknown): value is ProtocolVersion {
  return (
    typeof value === 'string' &&
    (supportedProtocolVersions as readonly string[]).includes(value)
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Fixed reasons for a refused /mcp request, for the completion log. */
export type McpRequestRefusal =
  | 'missing_body'
  | 'parse_error'
  | 'batch'
  | 'not_jsonrpc'
  | 'invalid_id'
  | 'missing_method'
  | 'invalid_method'
  | 'unsupported_protocol_version';

/**
 * JSON-RPC methods logged by name (14f diagnostics). Anything else is logged
 * as `other`, so a caller-chosen string never reaches the log.
 */
const loggedMethods: ReadonlySet<string> = new Set([
  'initialize',
  'ping',
  'tools/list',
  'tools/call',
  'resources/list',
  'resources/templates/list',
  'resources/read',
  'prompts/list',
  'prompts/get',
  'completion/complete',
  'logging/setLevel',
  'notifications/initialized',
  'notifications/cancelled',
  'notifications/progress',
  'notifications/roots/list_changed',
]);

function loggedMethod(method: string): string {
  return loggedMethods.has(method) ? method : 'other';
}

/** A protocol version is logged only in its date shape, else `invalid`. */
function loggedVersion(value: string): string {
  return /^\d{4}-\d{2}-\d{2}$/u.test(value) ? value : 'invalid';
}

function isId(value: unknown): value is JsonRpcId {
  return (
    (typeof value === 'string' && value.length <= 512) ||
    (typeof value === 'number' && Number.isFinite(value))
  );
}

const rpcError = (id: JsonRpcId | null, code: number, message: string) => ({
  jsonrpc: '2.0',
  id,
  error: { code, message },
});

/** The bearer challenge (RFC 6750 3.1, RFC 9728 5.1). */
function challenge(resourceMetadataUrl: string, presented: boolean): string {
  const base = `Bearer resource_metadata="${resourceMetadataUrl}"`;
  return presented
    ? `${base}, error="invalid_token", error_description="The access token is missing, expired or revoked"`
    : base;
}

/**
 * A plain sentence beside a failed result's JSON (Tester's retest,
 * 2026-12-06): ChatGPT labelled every failed tool result INVALID_ARGUMENT,
 * so the model could not tell a passing provider failure from its own bad
 * input. Codes and flags only; never provider text.
 */
export function errorSummary(
  structured: Record<string, unknown>,
): string | undefined {
  const error = structured['error'];
  if (
    structured['state'] === 'failed' &&
    typeof structured['reason'] === 'string'
  ) {
    return (
      `Refused: ${structured['reason']}. The gateway did not make this ` +
      'change; this is not a problem with the arguments, and retrying the ' +
      'same call will not help.'
    );
  }
  if (typeof error !== 'object' || error === null) return undefined;
  const { code, retryable, details } = error as Record<string, unknown>;
  if (typeof code !== 'string') return undefined;
  const reason =
    typeof details === 'object' &&
    details !== null &&
    typeof (details as Record<string, unknown>)['reason'] === 'string'
      ? ` (${String((details as Record<string, unknown>)['reason'])})`
      : '';
  // Retryable only with more arguments, never unchanged (Tester's prod
  // check, 2026-12-14: told to retry the same call, which failed the same).
  if (code === 'insufficient_metadata') {
    const missing =
      typeof details === 'object' && details !== null
        ? (details as Record<string, unknown>)['missing']
        : undefined;
    const names = Array.isArray(missing)
      ? missing.filter((item): item is string => typeof item === 'string')
      : [];
    return (
      'Missing semanticMetadata' +
      (names.length > 0 ? `: ${names.join(', ')}` : '') +
      '. Add them (durability is free text such as lasting or temporary) ' +
      'and call again; the same call unchanged will fail the same way.'
    );
  }
  if (code === 'routing_ambiguous') {
    const supported =
      typeof details === 'object' && details !== null
        ? (details as Record<string, unknown>)['supported_record_types']
        : undefined;
    const types = Array.isArray(supported)
      ? supported.filter((item): item is string => typeof item === 'string')
      : [];
    if (types.length > 0) {
      return (
        `Unsupported recordType${reason}: use one of ${types.join(', ')} ` +
        '(a receipt or scanned paper is source_document) and call again; ' +
        'the same call unchanged will fail the same way.'
      );
    }
    return (
      `Needs a choice${reason}: see details.required_decision, change the ` +
      'arguments to match, and call again; the same call unchanged will ' +
      'fail the same way.'
    );
  }
  if (retryable === true) {
    return (
      `Temporary failure: ${code}${reason}. This is not a problem with the ` +
      'arguments. Wait a few seconds and retry the same call.'
    );
  }
  if (code === 'invalid_request') {
    return `Invalid request${reason}: the arguments were not accepted.`;
  }
  return `Refused: ${code}${reason}. Retrying the same call will not help.`;
}

function toolResult(
  structured: Record<string, unknown>,
  isError: boolean,
  version: ProtocolVersion,
): Record<string, unknown> {
  const summary = isError ? errorSummary(structured) : undefined;
  return {
    content: [
      { type: 'text', text: JSON.stringify(structured) },
      ...(summary === undefined ? [] : [{ type: 'text', text: summary }]),
    ],
    // structuredContent arrived after 2025-03-26.
    ...(version === '2025-03-26' ? {} : { structuredContent: structured }),
    isError,
  };
}

/**
 * Stateless MCP streamable HTTP: one JSON-RPC message per `POST /mcp`, one
 * `application/json` reply, no SSE stream and no session. Checks run in the
 * design's order: Origin, bearer token (before the body is read), JSON-RPC
 * shape, then the tool's existing strict schema.
 */
export async function registerMcpRoutes(
  app: FastifyInstance,
  mcp: McpDependencies,
  helpers: McpRouteHelpers,
): Promise<void> {
  const allowedOrigins = new Set(mcp.allowedOrigins ?? []);
  const serverInfo = {
    name: 'family-brain',
    title: 'Family Brain',
    version: mcp.serverVersion ?? '1.0.0',
  };
  const tools = mcpTools.map((tool) => ({
    name: tool.name,
    title: tool.title,
    description: tool.description,
    inputSchema: tool.inputSchema,
    annotations: { title: tool.title, ...tool.annotations },
    securitySchemes: [{ type: 'oauth2', scopes: ['family_brain'] }],
    ...(tool.meta === undefined ? {} : { _meta: tool.meta }),
  }));

  const checkOrigin = (request: FastifyRequest): Promise<void> => {
    const origin = request.headers.origin;
    if (origin !== undefined && !allowedOrigins.has(origin)) {
      return Promise.reject(
        new DomainError('unauthorized', false, {
          reason: 'origin_not_allowed',
        }),
      );
    }
    return Promise.resolve();
  };

  const authenticate = async (
    request: FastifyRequest,
    reply: FastifyReply,
  ): Promise<void> => {
    try {
      await helpers.authenticate(request);
    } catch (error) {
      if (error instanceof DomainError && error.code === 'unauthenticated') {
        const presented = error.details['reason'] !== 'bearer_token_required';
        reply.header(
          'www-authenticate',
          challenge(mcp.resourceMetadataUrl, presented),
        );
      }
      throw error;
    }
  };

  const callTool = async (
    request: FastifyRequest,
    reply: FastifyReply,
    params: unknown,
    version: ProtocolVersion,
  ): Promise<Record<string, unknown> | 'invalid_params'> => {
    if (!isRecord(params) || typeof params['name'] !== 'string') {
      return 'invalid_params';
    }
    const tool = mcpToolsByName.get(params['name']);
    const args = params['arguments'] ?? {};
    if (tool === undefined || !isRecord(args)) return 'invalid_params';
    helpers.annotate(request, { tool: tool.name });
    const { authenticated, context } = helpers.enter(request);

    // Every read and approval result, failed or not, carries the request ID
    // the gateway logs (Tester's QA, 2026-12-10). Change tools are left out:
    // there requestId is the caller's own idempotency key.
    const withRequestId = (body: Record<string, unknown>) =>
      tool.mutation ? body : { ...body, requestId: context.requestId };
    const refuse = (error: unknown) => {
      const mapped = errorResponse(error, false);
      const upstream = upstreamOf(error);
      helpers.annotate(request, {
        errorCode: mapped.code,
        ...(upstream === undefined ? {} : { upstream }),
      });
      return toolResult(withRequestId(mapped.body), true, version);
    };
    const invalid = (reason: string) =>
      refuse(new DomainError('invalid_request', false, { reason }));

    if (Buffer.byteLength(JSON.stringify(args), 'utf8') > tool.bodyLimit) {
      return invalid('body_too_large');
    }
    const prepared = tool.prepare(args, authenticated, context);
    if (prepared === undefined) return invalid('invalid_tool_arguments');
    helpers.annotate(request, {
      ...(prepared.operationId === undefined
        ? {}
        : { operationId: prepared.operationId }),
    });
    if (tool.mutation) {
      const wait = helpers.takeMutation(authenticated.principal.id);
      if (wait !== undefined) {
        helpers.annotate(request, { errorCode: 'rate_limited' });
        return toolResult(
          {
            error: {
              code: 'rate_limited',
              retryable: true,
              details: {
                reason: 'mutation_rate_limited',
                retryAfterSeconds: wait,
              },
            },
          },
          true,
          version,
        );
      }
    }

    let outcome: ToolOutcome;
    try {
      outcome = await helpers.operate(reply, (signal) =>
        prepared.run(
          {
            operations: helpers.operations,
            confirmations: mcp.confirmations,
            ...(mcp.reconciliation === undefined
              ? {}
              : { reconciliation: mcp.reconciliation }),
            ...(mcp.chatFiles === undefined
              ? {}
              : { chatFiles: mcp.chatFiles }),
          },
          signal,
        ),
      );
    } catch (error) {
      return refuse(error);
    }
    return toolResult(
      withRequestId({
        ...outcome.structured,
        actingAs: authenticated.principal.displayName,
      }),
      outcome.isError,
      version,
    );
  };

  await app.register((routes, _options, done) => {
    // Malformed JSON becomes a JSON-RPC parse error, not the API envelope;
    // the prototype-poisoning checks of the default parser still apply.
    const json = routes.getDefaultJsonParser('error', 'error');
    routes.removeAllContentTypeParsers();
    routes.addContentTypeParser(
      'application/json',
      { parseAs: 'string', bodyLimit: largestOperationBodyBytes },
      (request, body, parsed) => {
        void json(request, String(body), (error, value: unknown) => {
          parsed(null, error === null ? { value } : parseFailure);
        });
      },
    );

    for (const method of ['GET', 'DELETE'] as const) {
      routes.route({
        method,
        url: '/mcp',
        handler: (_request, reply) =>
          reply
            .status(405)
            .header('allow', 'POST')
            .send({
              error: {
                code: 'invalid_request',
                retryable: false,
                details: { reason: 'method_not_allowed' },
              },
            }),
      });
    }

    routes.post(
      '/mcp',
      {
        bodyLimit: largestOperationBodyBytes,
        onRequest: [
          checkOrigin,
          authenticate,
          (request: FastifyRequest) => {
            helpers.limitAuthenticated(request);
            return Promise.resolve();
          },
        ],
      },
      async (request, reply) => {
        helpers.enter(request);
        const invalidRequest = (message: string, reason: McpRequestRefusal) => {
          helpers.annotate(request, {
            errorCode: 'invalid_request',
            rpcReason: reason,
          });
          return reply.status(400).send(rpcError(null, -32600, message));
        };
        const body = request.body as ParsedBody | undefined;
        if (body === undefined) {
          return invalidRequest('Invalid Request', 'missing_body');
        }
        if (body === parseFailure) {
          helpers.annotate(request, {
            errorCode: 'invalid_request',
            rpcReason: 'parse_error',
          });
          return reply.status(400).send(rpcError(null, -32700, 'Parse error'));
        }
        const message = body.value;
        if (Array.isArray(message)) {
          return invalidRequest('Batches are not supported', 'batch');
        }
        if (!isRecord(message) || message['jsonrpc'] !== '2.0') {
          return invalidRequest('Invalid Request', 'not_jsonrpc');
        }
        const hasId = Object.hasOwn(message, 'id');
        if (hasId && !isId(message['id'])) {
          return invalidRequest('Invalid Request', 'invalid_id');
        }
        const method = message['method'];
        if (method === undefined) {
          // A response to a server request; this server never sends any.
          return hasId &&
            (Object.hasOwn(message, 'result') ||
              Object.hasOwn(message, 'error'))
            ? reply.status(202).send()
            : invalidRequest('Invalid Request', 'missing_method');
        }
        if (typeof method !== 'string') {
          return invalidRequest('Invalid Request', 'invalid_method');
        }
        helpers.annotate(request, { rpcMethod: loggedMethod(method) });
        // Notifications get no response.
        if (!hasId) return reply.status(202).send();
        const id = message['id'] as JsonRpcId;

        let version: ProtocolVersion = defaultProtocolVersion;
        if (method !== 'initialize') {
          const header = request.headers['mcp-protocol-version'];
          if (header !== undefined && header !== '') {
            helpers.annotate(request, {
              protocolVersion:
                typeof header === 'string' ? loggedVersion(header) : 'invalid',
            });
            if (!isProtocolVersion(header)) {
              return invalidRequest(
                'Unsupported MCP-Protocol-Version',
                'unsupported_protocol_version',
              );
            }
            version = header;
          }
        }

        const respond = (result: unknown) =>
          reply.status(200).send({ jsonrpc: '2.0', id, result });
        const params = message['params'];
        switch (method) {
          case 'initialize': {
            const requested = isRecord(params)
              ? params['protocolVersion']
              : undefined;
            if (typeof requested === 'string') {
              helpers.annotate(request, {
                requestedProtocolVersion: loggedVersion(requested),
              });
            }
            return respond({
              protocolVersion: isProtocolVersion(requested)
                ? requested
                : newestProtocolVersion,
              capabilities: { tools: { listChanged: false } },
              serverInfo,
            });
          }
          case 'ping':
            return respond({});
          case 'tools/list':
            return respond({ tools });
          case 'tools/call': {
            const result = await callTool(request, reply, params, version);
            return result === 'invalid_params'
              ? reply.status(200).send(rpcError(id, -32602, 'Invalid params'))
              : respond(result);
          }
          default:
            return reply
              .status(200)
              .send(rpcError(id, -32601, 'Method not found'));
        }
      },
    );
    done();
  });
}
