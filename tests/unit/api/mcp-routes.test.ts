import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { describe, expect, it } from 'vitest';

import { DomainError } from '../../../src/domain/errors.js';
import {
  brainRecordId,
  elevationChallengeId,
  operationId,
} from '../../../src/domain/identifiers.js';
import { mutationRequestId } from '../../../src/domain/mutation-correlation.js';
import { mutationOperationId } from '../../../src/api/schemas/mutations.js';
import type { ChatFileReference } from '../../../src/ports/chat-file-source.js';
import { syntheticFiledPdf } from '../../support/synthetic-filed-files.js';
import type { MutationResponse } from '../../../src/domain/operations.js';
import type { AuthenticatedPrincipal } from '../../../src/domain/principal.js';
import {
  apiHarness,
  validToken,
  type ApiOverrides,
} from '../../support/api-harness.js';
import { brainReadPrincipal } from '../../support/brain-read-fixtures.js';

// Fictional values only (14b design, section 4).
const operatorToken = 'synthetic'.padEnd(43, 'm');
const participantToken = 'synthetic'.padEnd(43, 'a');
const resourceMetadataUrl =
  'https://brain-dev.example.invalid/.well-known/oauth-protected-resource/mcp';
const confirmationToken = 'synthetic'.padEnd(64, 'c');
const syntheticFindingId = 'rcf_' + 's'.repeat(22);

function viaChatgpt(principal: AuthenticatedPrincipal): AuthenticatedPrincipal {
  return {
    ...principal,
    identity: { ...principal.identity, clientId: 'chatgpt' },
  };
}

interface Harness {
  readonly app: Awaited<ReturnType<typeof apiHarness>>['app'];
  readonly mcpAuthentications: string[];
  readonly harness: Awaited<ReturnType<typeof apiHarness>>;
  readonly links: { principal: string; challengeId: string; now: Date }[];
  /** The fake approval confirmation: whether one is confirmed, or possible. */
  readonly approval: {
    confirmed: boolean;
    confirmable: boolean;
    settledInBrowser: boolean;
  };
  readonly reconciliation: {
    confirmed: boolean;
    settledInBrowser: boolean;
    status: 'open' | 'adopted' | 'superseded';
    decisions: { findingId: string; decision: string; by: string }[];
  };
}

const syntheticChatFileLink =
  'https://files.oaiusercontent.com/file-synthetic?sig=SYNTHETICSIG';
const chatFileFetches: ChatFileReference[] = [];

async function mcpHarness(
  overrides: ApiOverrides = {},
  options: Parameters<typeof apiHarness>[1] = {},
  allowedOrigins?: readonly string[],
): Promise<Harness> {
  const mcpAuthentications: string[] = [];
  const links: Harness['links'] = [];
  const approval = {
    confirmed: false,
    confirmable: true,
    settledInBrowser: false,
  };
  const reconciliation = {
    confirmed: false,
    settledInBrowser: false,
    status: 'open' as 'open' | 'adopted' | 'superseded',
    decisions: [] as { findingId: string; decision: string; by: string }[],
  };
  const harness = await apiHarness(
    {
      mcp: {
        authentication: {
          authenticate: (token) => {
            mcpAuthentications.push(token);
            if (token === operatorToken) {
              return Promise.resolve(viaChatgpt(brainReadPrincipal()));
            }
            if (token === participantToken) {
              return Promise.resolve(
                viaChatgpt(brainReadPrincipal('family_participant')),
              );
            }
            return Promise.reject(
              new DomainError('unauthenticated', false, {
                reason: 'gateway_token_invalid',
              }),
            );
          },
        },
        resourceMetadataUrl,
        confirmations: {
          createForElevation: (principal, challengeId, now) => {
            links.push({ principal: principal.id, challengeId, now });
            return Promise.resolve({
              confirmationId: 'bcf_synthetic_link_0000001',
              confirmUrl:
                'https://brain-dev.example.invalid/confirm/bcf_synthetic_link_0000001',
              expiresAt: new Date('2045-05-06T07:18:09.000Z'),
            });
          },
          createForApproval: () =>
            Promise.resolve(
              approval.confirmable
                ? {
                    confirmationId: 'bcf_synthetic_link_0000002',
                    confirmUrl:
                      'https://brain-dev.example.invalid/confirm/bcf_synthetic_link_0000002',
                    expiresAt: new Date('2045-05-06T07:18:09.000Z'),
                  }
                : null,
            ),
          consumeApproval: () => {
            const was = approval.confirmed;
            approval.confirmed = false;
            return Promise.resolve(was);
          },
          createForReconciliation: () =>
            Promise.resolve({
              confirmationId: 'bcf_synthetic_link_0000003',
              confirmUrl:
                'https://brain-dev.example.invalid/confirm/bcf_synthetic_link_0000003',
              expiresAt: new Date('2045-05-06T07:18:09.000Z'),
            }),
          consumeReconciliation: () => {
            const was = reconciliation.confirmed;
            reconciliation.confirmed = false;
            return Promise.resolve(was);
          },
          confirmedInBrowser: (_principal, target) =>
            Promise.resolve(
              target.kind === 'approval'
                ? approval.settledInBrowser
                : reconciliation.settledInBrowser,
            ),
        },
        reconciliation: {
          describeOpenFindings: () =>
            Promise.resolve({
              more: false,
              findings: [
                {
                  finding: {
                    id: syntheticFindingId,
                    provider: 'drive' as const,
                    providerRecordId: 'drive-synthetic-seeded',
                    rootRef: 'drive.protected',
                    kind: 'drifted' as const,
                    status: 'open' as const,
                    detectedBy: 'scan' as const,
                    observedProviderVersion:
                      'revision-7@2045-05-06T06:00:00.000Z',
                    firstDetectedAt: new Date('2045-05-06T06:30:00.000Z'),
                    lastDetectedAt: new Date('2045-05-06T06:30:00.000Z'),
                  },
                  record: {
                    state: 'present' as const,
                    brainRecordId: brainRecordId(
                      'brn_drive_syntheticcandidate0000000000000',
                    ),
                    title: 'Synthetic medication schedule',
                    link: 'https://docs.google.com/document/d/synthetic/edit',
                    canonicalLocation: {
                      provider: 'drive' as const,
                      containerRef: 'drive.protected',
                      displayPath: 'Synthetic Brain / Protected',
                    },
                    createdAt: new Date('2045-05-01T10:00:00.000Z'),
                    lastEditedAt: new Date('2045-05-06T06:00:00.000Z'),
                    lastEditedBy: 'Synthetic Parent',
                    gatewayMarker: { kind: 'update' as const },
                  },
                  brainRecordId: brainRecordId(
                    'brn_drive_syntheticalias000000000000000000',
                  ),
                  lastGatewayWrite: {
                    kind: 'update' as const,
                    operation: 'update_record' as const,
                    at: new Date('2045-05-05T09:00:00.000Z'),
                  },
                },
              ],
            }),
          findingStatus: () => Promise.resolve(reconciliation.status),
          decide: (principal, request) => {
            reconciliation.decisions.push({
              findingId: request.findingId,
              decision: request.decision,
              by: principal.id,
            });
            return Promise.resolve(
              request.decision === 'adopt'
                ? { outcome: 'superseded' as const }
                : { outcome: 'superseded' as const },
            );
          },
        },
        ...(allowedOrigins === undefined ? {} : { allowedOrigins }),
        chatFiles: {
          fetch: (reference) => {
            chatFileFetches.push(reference);
            return reference.downloadUrl === syntheticChatFileLink
              ? Promise.resolve(syntheticFiledPdf())
              : Promise.reject(
                  new DomainError('invalid_request', false, {
                    reason: 'file_download_host_not_allowed',
                    host: new URL(reference.downloadUrl).hostname,
                  }),
                );
          },
        },
      },
      ...overrides,
    },
    options,
  );
  return {
    app: harness.app,
    mcpAuthentications,
    harness,
    links,
    approval,
    reconciliation,
  };
}

function post(
  app: Harness['app'],
  body: unknown,
  headers: Record<string, string> = {},
) {
  return app.inject({
    method: 'POST',
    url: '/mcp',
    headers: {
      authorization: `Bearer ${operatorToken}`,
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': '2025-11-25',
      ...headers,
    },
    payload: typeof body === 'string' ? body : JSON.stringify(body),
  });
}

const rpc = (method: string, params?: unknown, id: number | string = 1) => ({
  jsonrpc: '2.0',
  id,
  method,
  ...(params === undefined ? {} : { params }),
});

const call = (name: string, args: unknown, id: number | string = 7) =>
  rpc('tools/call', { name, arguments: args }, id);

interface ToolResult {
  content: { type: string; text: string }[];
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}

function resultOf(response: { json: () => unknown }): ToolResult {
  return (response.json() as { result: ToolResult }).result;
}

describe('MCP endpoint transport (14b design, section 4)', () => {
  it.each(['GET', 'DELETE'] as const)(
    'answers %s /mcp with 405 and no stream',
    async (method) => {
      const { app } = await mcpHarness();
      const response = await app.inject({
        method,
        url: '/mcp',
        headers: { authorization: `Bearer ${operatorToken}` },
      });
      expect(response.statusCode).toBe(405);
      expect(response.headers['allow']).toBe('POST');
      expect(response.headers['content-type'] ?? '').not.toMatch(
        /event-stream/u,
      );
    },
  );

  it('refuses a browser Origin before authentication', async () => {
    const { app, mcpAuthentications } = await mcpHarness();
    const response = await post(app, rpc('ping'), {
      origin: 'https://attacker.example.invalid',
    });
    expect(response.statusCode).toBe(403);
    expect(mcpAuthentications).toEqual([]);
  });

  it('accepts a configured Origin', async () => {
    const { app } = await mcpHarness({}, {}, ['https://chatgpt.com']);
    const response = await post(app, rpc('ping'), {
      origin: 'https://chatgpt.com',
    });
    expect(response.statusCode).toBe(200);
  });

  it('answers a missing token with 401 and the resource metadata, before reading the body', async () => {
    const { app, mcpAuthentications } = await mcpHarness();
    const response = await post(app, '{not json', { authorization: '' });
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe(
      `Bearer resource_metadata="${resourceMetadataUrl}"`,
    );
    expect(mcpAuthentications).toEqual([]);
  });

  it('answers a refused token with 401 invalid_token', async () => {
    const { app } = await mcpHarness();
    const response = await post(app, rpc('ping'), {
      authorization: `Bearer ${'synthetic'.padEnd(43, 'x')}`,
    });
    expect(response.statusCode).toBe(401);
    expect(response.headers['www-authenticate']).toBe(
      `Bearer resource_metadata="${resourceMetadataUrl}", error="invalid_token", ` +
        'error_description="The access token is missing, expired or revoked"',
    );
  });

  it('takes only gateway tokens on /mcp and only Google tokens on /v1', async () => {
    const { app, harness, mcpAuthentications } = await mcpHarness();
    const google = await post(app, rpc('ping'), {
      authorization: `Bearer ${validToken}`,
    });
    expect(google.statusCode).toBe(401);
    expect(mcpAuthentications).toEqual([validToken]);

    const gateway = await app.inject({
      method: 'POST',
      url: '/v1/operations/list_approvals',
      headers: {
        authorization: `Bearer ${operatorToken}`,
        'content-type': 'application/json',
      },
      payload: '{}',
    });
    expect(gateway.statusCode).toBe(401);
    expect(harness.authentications.map((entry) => entry.token)).toEqual([
      operatorToken,
    ]);
  });

  it('is not registered when the connector is not configured', async () => {
    const harness = await apiHarness();
    const response = await post(harness.app, rpc('ping'));
    expect(response.statusCode).toBe(404);
  });

  it('answers malformed JSON with a JSON-RPC parse error', async () => {
    const { app } = await mcpHarness();
    const response = await post(app, '{not json');
    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: 'Parse error' },
    });
  });

  it.each([
    ['a batch', [rpc('ping')]],
    ['a non-object', 'true'],
    ['a wrong version', { jsonrpc: '1.0', id: 1, method: 'ping' }],
    ['a missing method', { jsonrpc: '2.0', id: 1 }],
    ['a null id', { jsonrpc: '2.0', id: null, method: 'ping' }],
    ['an object id', { jsonrpc: '2.0', id: {}, method: 'ping' }],
  ])('refuses %s as an invalid request', async (_label, body) => {
    const { app } = await mcpHarness();
    const response = await post(
      app,
      typeof body === 'string' ? body : JSON.stringify(body),
    );
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32600 },
    });
  });

  it('accepts a notification with 202 and no body', async () => {
    const { app } = await mcpHarness();
    const response = await post(app, {
      jsonrpc: '2.0',
      method: 'notifications/initialized',
    });
    expect(response.statusCode).toBe(202);
    expect(response.body).toBe('');
  });

  it('answers an unknown method with method not found and the same id', async () => {
    const { app } = await mcpHarness();
    const response = await post(app, rpc('resources/list', {}, 'abc'));
    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({
      jsonrpc: '2.0',
      id: 'abc',
      error: { code: -32601, message: 'Method not found' },
    });
  });

  it.each([
    ['2025-03-26', '2025-03-26'],
    ['2025-06-18', '2025-06-18'],
    ['2025-11-25', '2025-11-25'],
    ['2024-11-05', '2025-11-25'],
  ])(
    'initializes with protocol %s as %s, without a session',
    async (requested, agreed) => {
      const { app } = await mcpHarness();
      const response = await post(
        app,
        rpc('initialize', {
          protocolVersion: requested,
          capabilities: {},
          clientInfo: { name: 'synthetic-client', version: '1' },
        }),
        { 'mcp-protocol-version': '' },
      );
      expect(response.statusCode).toBe(200);
      expect(response.headers['mcp-session-id']).toBeUndefined();
      expect(response.headers['content-type']).toMatch(/^application\/json/u);
      expect(response.json()).toMatchObject({
        jsonrpc: '2.0',
        id: 1,
        result: {
          protocolVersion: agreed,
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'family-brain' },
        },
      });
    },
  );

  it('refuses an unsupported MCP-Protocol-Version header', async () => {
    const { app } = await mcpHarness();
    const response = await post(app, rpc('ping'), {
      'mcp-protocol-version': '2024-11-05',
    });
    expect(response.statusCode).toBe(400);
    expect(response.json()).toMatchObject({ error: { code: -32600 } });
  });

  it('answers ping', async () => {
    const { app } = await mcpHarness();
    expect((await post(app, rpc('ping'))).json()).toEqual({
      jsonrpc: '2.0',
      id: 1,
      result: {},
    });
  });
});

describe('MCP tools (14b design, section 4)', () => {
  const annotations = {
    search_brain: [true, false, true],
    fetch_record: [true, false, true],
    list_approvals: [true, false, true],
    persist_knowledge: [false, false, true],
    append_to_record: [false, false, true],
    update_record: [false, true, true],
    delete_record: [false, true, true],
    resolve_approval: [false, true, true],
    file_document: [false, false, true],
  } as const;

  interface ListedTool {
    name: string;
    description: string;
    inputSchema: Record<string, unknown>;
    annotations: Record<string, unknown>;
    securitySchemes: unknown;
  }

  it('lists exactly the nine tools with their hints and OAuth scheme', async () => {
    const { app } = await mcpHarness();
    const response = await post(app, rpc('tools/list'));
    const tools = response.json<{ result: { tools: ListedTool[] } }>().result
      .tools;
    expect(tools.map((tool) => tool.name).sort()).toEqual(
      Object.keys(annotations).sort(),
    );
    for (const tool of tools) {
      const [readOnlyHint, destructiveHint, idempotentHint] =
        annotations[tool.name as keyof typeof annotations];
      expect(tool.annotations).toMatchObject({
        readOnlyHint,
        destructiveHint,
        idempotentHint,
        openWorldHint: false,
      });
      expect(tool.securitySchemes).toEqual([
        { type: 'oauth2', scopes: ['family_brain'] },
      ]);
      expect(tool.inputSchema).toMatchObject({
        type: 'object',
        additionalProperties: false,
      });
      expect(tool.inputSchema).not.toHaveProperty('$schema');
      expect(tool.description.length).toBeGreaterThan(40);
    }
    expect(response.body).not.toContain('confirmationToken');
    for (const tool of tools) {
      const properties = tool.inputSchema['properties'] as Record<
        string,
        unknown
      >;
      if (
        [
          'persist_knowledge',
          'update_record',
          'append_to_record',
          'delete_record',
          'file_document',
        ].includes(tool.name)
      ) {
        expect(properties['elevation']).toEqual({
          type: 'object',
          properties: {
            challengeId: { type: 'string', pattern: '^[\\x21-\\x7e]{1,512}$' },
          },
          required: ['challengeId'],
          additionalProperties: false,
        });
      } else {
        expect(properties).not.toHaveProperty('elevation');
      }
    }
  });

  it('runs search_brain as the verified principal, as client chatgpt, and names who it acts as', async () => {
    const { app, harness } = await mcpHarness();
    const response = await post(
      app,
      call('search_brain', { query: 'synthetic garden plan', limit: 5 }),
    );
    expect(response.statusCode).toBe(200);
    const [search] = harness.searches;
    expect(search?.request).toEqual({
      query: 'synthetic garden plan',
      limit: 5,
    });
    expect(search?.authenticated.principal.id).toBe('prn_operator');
    expect(search?.context.clientId).toBe('chatgpt');

    const result = resultOf(response);
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({ actingAs: 'operator' });
    expect(result.structuredContent).toMatchObject({
      requestId: search?.context.requestId,
      results: [{ canonicalLocation: { provider: 'notion' } }],
      completeness: { complete: false },
    });
    expect(result.content).toEqual([
      { type: 'text', text: JSON.stringify(result.structuredContent) },
    ]);
  });

  it('carries content only under protocol 2025-03-26', async () => {
    const { app } = await mcpHarness();
    const result = resultOf(
      await post(app, call('list_approvals', {}), {
        'mcp-protocol-version': '',
      }),
    );
    expect(result.structuredContent).toBeUndefined();
    expect(JSON.parse(result.content[0]?.text ?? '{}')).toMatchObject({
      actingAs: 'operator',
      approvals: [{ approvalRequestId: 'apr_api_1' }],
    });
  });

  it('refuses invalid arguments as a tool error, without running anything', async () => {
    const { app, harness } = await mcpHarness();
    const result = resultOf(
      await post(
        app,
        call('search_brain', { query: 'x', limit: 5, principal: 'steward' }),
      ),
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: {
        code: 'invalid_request',
        retryable: false,
        details: { reason: 'invalid_tool_arguments' },
      },
      requestId: expect.stringMatching(/^req_/) as unknown,
    });
    expect(harness.searches).toEqual([]);
  });

  it('gives list_approvals the requestId that the gateway logs', async () => {
    const { app, harness } = await mcpHarness();
    const result = resultOf(await post(app, call('list_approvals', {})));
    const [listing] = harness.listings;
    expect(listing?.context.requestId).toBeDefined();
    expect(result.structuredContent).toMatchObject({
      requestId: listing?.context.requestId,
    });
  });

  it('declares file_document as a ChatGPT file tool with the documented file shape', async () => {
    const { app } = await mcpHarness();
    const response = await post(app, rpc('tools/list'));
    const tools = response.json<{
      result: {
        tools: {
          name: string;
          inputSchema: Record<string, unknown>;
          _meta?: Record<string, unknown>;
        }[];
      };
    }>().result.tools;
    const tool = tools.find(({ name }) => name === 'file_document');
    expect(tool?._meta).toEqual({ 'openai/fileParams': ['file'] });
    for (const other of tools.filter(({ name }) => name !== 'file_document')) {
      expect(other).not.toHaveProperty('_meta');
    }
    const file = (
      tool?.inputSchema['properties'] as Record<string, Record<string, unknown>>
    )['file'];
    expect(Object.keys(file?.['properties'] ?? {}).sort()).toEqual([
      'download_url',
      'file_id',
      'file_name',
      'mime_type',
    ]);
    expect(file?.['required']).toEqual(['download_url', 'file_id']);
  });

  it('fetches the attached file and files it through persist_knowledge', async () => {
    chatFileFetches.length = 0;
    const { app, harness } = await mcpHarness();
    const result = resultOf(
      await post(
        app,
        call('file_document', {
          requestId: 'req_chatgpt_file_0001',
          file: {
            download_url: syntheticChatFileLink,
            file_id: 'file_synthetic',
            mime_type: 'application/pdf',
            file_name: 'statement.pdf',
          },
          title: 'Synthetic card statement',
          note: 'Synthetic note',
          semanticMetadata: {
            recordType: 'source_document',
            durability: 'lasting',
            sensitivity: 'parent_and_stewardship',
          },
          folderPath: ['Synthetic Records', 'Statements'],
        }),
      ),
    );

    expect(result.isError).toBe(false);
    expect(chatFileFetches).toEqual([
      { downloadUrl: syntheticChatFileLink, fileId: 'file_synthetic' },
    ]);
    const mutation = harness.mutations.at(-1);
    expect(mutation?.operation).toBe('persist_knowledge');
    expect(mutation?.request).toMatchObject({
      title: 'Synthetic card statement',
      content: 'Synthetic note',
      folderPath: ['Synthetic Records', 'Statements'],
      file: { mimeType: 'application/pdf' },
    });
    expect(mutation?.request).not.toHaveProperty('note');
    expect(mutation?.context.requestId).toBe(
      mutationRequestId(
        brainReadPrincipal().principal.id,
        'persist_knowledge',
        'req_chatgpt_file_0001',
      ),
    );
    expect(String(mutation?.request.operationId)).toBe(
      String(
        mutationOperationId(
          brainReadPrincipal().principal.id,
          'file_document',
          'req_chatgpt_file_0001',
        ),
      ),
    );
    expect(JSON.stringify(result.structuredContent)).not.toContain(
      'SYNTHETICSIG',
    );
  });

  it('returns a download refusal as a tool error and never files', async () => {
    const { app, harness } = await mcpHarness();
    const before = harness.mutations.length;
    const result = resultOf(
      await post(
        app,
        call('file_document', {
          requestId: 'req_chatgpt_file_0002',
          file: {
            download_url: 'https://evil.example/file?sig=SYNTHETICSIG',
            file_id: 'file_synthetic',
          },
          title: 'Synthetic card statement',
          semanticMetadata: {
            recordType: 'source_document',
            durability: 'lasting',
            sensitivity: 'family_shared',
          },
        }),
      ),
    );

    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: {
        code: 'invalid_request',
        details: { reason: 'file_download_host_not_allowed' },
      },
    });
    expect(JSON.stringify(result.structuredContent)).not.toContain(
      'SYNTHETICSIG',
    );
    expect(harness.mutations).toHaveLength(before);
  });

  it('refuses a mobile placeholder string in place of the file object', async () => {
    const { app, harness } = await mcpHarness();
    const before = harness.mutations.length;
    const result = resultOf(
      await post(
        app,
        call('file_document', {
          requestId: 'req_chatgpt_file_0003',
          file: 'chat_upload',
          title: 'Synthetic photo',
          semanticMetadata: {
            recordType: 'file_artifact',
            durability: 'lasting',
            sensitivity: 'family_shared',
          },
        }),
      ),
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({
      error: { details: { reason: 'invalid_tool_arguments' } },
    });
    expect(harness.mutations).toHaveLength(before);
  });

  it('leaves requestId on a change tool to the caller', async () => {
    const { app } = await mcpHarness();
    const result = resultOf(
      await post(
        app,
        call('persist_knowledge', {
          requestId: 'req_chatgpt_0009',
          title: 'Synthetic note',
          content: 'Synthetic content.',
          semanticMetadata: { sensitivity: 'family_shared' },
        }),
      ),
    );
    expect(result.isError).toBe(false);
    expect(JSON.stringify(result.structuredContent)).not.toMatch(/req_api_/u);
  });

  it('gives a refused tool call the requestId that the gateway logs', async () => {
    let logged: string | undefined;
    const { app } = await mcpHarness({
      operations: {
        fetchRecord: (_authenticated, context) => {
          logged = context.requestId;
          return Promise.reject(
            new DomainError('not_found', false, { reason: 'record_not_found' }),
          );
        },
      },
    });
    const result = resultOf(
      await post(app, call('fetch_record', { brainRecordId: 'brn_gone' })),
    );
    expect(result.isError).toBe(true);
    expect(logged).toBeDefined();
    expect(result.structuredContent).toMatchObject({
      error: { code: 'not_found', details: { reason: 'record_not_found' } },
      requestId: logged,
    });
  });

  it('refuses arguments over the tool body limit', async () => {
    const { app, harness } = await mcpHarness();
    const result = resultOf(
      await post(
        app,
        call('search_brain', { query: 'q'.repeat(17 * 1024), limit: 5 }),
      ),
    );
    expect(result.structuredContent).toMatchObject({
      error: { code: 'invalid_request', details: { reason: 'body_too_large' } },
    });
    expect(harness.searches).toEqual([]);
  });

  it('answers an unknown tool with invalid params', async () => {
    const { app } = await mcpHarness();
    const response = await post(app, call('drop_everything', {}));
    expect(response.json()).toMatchObject({
      id: 7,
      error: { code: -32602 },
    });
  });

  it('returns fetch_record with the requestId that the gateway logs', async () => {
    const { app, harness } = await mcpHarness();
    const result = resultOf(
      await post(app, call('fetch_record', { brainRecordId: 'brn_x' })),
    );
    expect(result.isError).toBe(false);
    const [fetch] = harness.fetches;
    expect(fetch?.context.requestId).toBeDefined();
    expect(result.structuredContent).toMatchObject({
      requestId: fetch?.context.requestId,
      view: 'full',
    });
  });

  it('maps a domain error to a tool error with the existing error model', async () => {
    const { app } = await mcpHarness({
      operations: {
        fetchRecord: () =>
          Promise.reject(
            new DomainError('unauthorized', false, {
              reason: 'record_outside_allowed_roots',
            }),
          ),
      },
    });
    const result = resultOf(
      await post(app, call('fetch_record', { brainRecordId: 'brn_x' })),
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toEqual({
      error: {
        code: 'unauthorized',
        retryable: false,
        details: { reason: 'record_outside_allowed_roots' },
      },
      requestId: expect.stringMatching(/^req_/) as unknown,
    });
  });

  it('never leaks an unexpected error', async () => {
    const { app } = await mcpHarness({
      operations: {
        listApprovals: () =>
          Promise.reject(new Error('synthetic secret stack detail')),
      },
    });
    const response = await post(app, call('list_approvals', {}));
    expect(resultOf(response).structuredContent).toEqual({
      error: { code: 'internal_error', retryable: false, details: {} },
      requestId: expect.stringMatching(/^req_/) as unknown,
    });
    expect(response.body).not.toContain('synthetic secret');
  });

  it('derives the mutation operation ID from the verified principal and the requestId', async () => {
    const { app, harness } = await mcpHarness();
    const result = resultOf(
      await post(
        app,
        call('persist_knowledge', {
          requestId: 'req_chatgpt_0001',
          title: 'Synthetic note',
          content: 'Synthetic content.',
          semanticMetadata: { sensitivity: 'family_shared' },
        }),
      ),
    );
    expect(result.isError).toBe(false);
    const [mutation] = harness.mutations;
    expect(mutation?.operation).toBe('persist_knowledge');
    expect(mutation?.context.requestId).toBe(
      mutationRequestId(
        'prn_operator',
        'persist_knowledge',
        'req_chatgpt_0001',
      ),
    );
    expect(mutation?.request.requestId).toBe('req_chatgpt_0001');
    expect(mutation?.context.clientId).toBe('chatgpt');
    expect(mutation?.request).toMatchObject({
      principalId: 'prn_operator',
      clientId: 'chatgpt',
      operationId: expect.stringMatching(/^op_[0-9a-f]{64}$/u) as string,
    });
    expect(result.structuredContent).toMatchObject({
      state: 'completed',
      actingAs: 'operator',
    });
  });

  it('refuses an elevation object carrying a token', async () => {
    const { app, harness } = await mcpHarness();
    const result = resultOf(
      await post(
        app,
        call('delete_record', {
          requestId: 'req_chatgpt_0002',
          brainRecordId: 'brn_x',
          explicitIntent: true,
          elevation: { challengeId: 'elc_x', confirmationToken },
        }),
      ),
    );
    expect(result.structuredContent).toMatchObject({
      error: { code: 'invalid_request' },
    });
    expect(harness.mutations).toEqual([]);
  });

  it('retries with the challenge ID alone as browser proof', async () => {
    const { app, harness } = await mcpHarness();
    await post(
      app,
      call('delete_record', {
        requestId: 'req_chatgpt_0002',
        brainRecordId: 'brn_x',
        explicitIntent: true,
        elevation: { challengeId: 'elv_synthetic_0001' },
      }),
    );
    expect(harness.mutations[0]?.request).toMatchObject({
      requestId: 'req_chatgpt_0002',
      elevation: { challengeId: 'elv_synthetic_0001', browserConfirmed: true },
    });
  });

  it('never returns the elevation confirmation token', async () => {
    const elevated: MutationResponse = {
      operationId: operationId('op_api_elevated'),
      state: 'elevation_required',
      elevation: {
        challengeId: elevationChallengeId('elc_synthetic_0001'),
        confirmationToken,
        expiresAt: new Date('2045-05-06T07:13:09.000Z'),
      },
    };
    const { app, links } = await mcpHarness({
      operations: { deleteRecord: () => Promise.resolve(elevated) },
    });
    const response = await post(
      app,
      call('delete_record', {
        requestId: 'req_chatgpt_0003',
        brainRecordId: 'brn_x',
        explicitIntent: true,
      }),
    );
    expect(response.body).not.toContain(confirmationToken);
    const result = resultOf(response);
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      state: 'elevation_required',
      elevation: {
        challengeId: 'elc_synthetic_0001',
        confirmUrl:
          'https://brain-dev.example.invalid/confirm/bcf_synthetic_link_0000001',
        expiresAt: '2045-05-06T07:18:09.000Z',
        instructions: expect.stringContaining('open confirmUrl') as string,
      },
    });
    expect(links).toEqual([
      {
        principal: 'prn_operator',
        challengeId: 'elc_synthetic_0001',
        now: expect.any(Date) as Date,
      },
    ]);
  });

  it('marks a failed mutation as a tool error', async () => {
    const { app } = await mcpHarness({
      operations: {
        appendToRecord: () =>
          Promise.resolve({
            operationId: operationId('op_api_failed'),
            state: 'failed',
          } satisfies MutationResponse),
      },
    });
    const result = resultOf(
      await post(
        app,
        call('append_to_record', {
          requestId: 'req_chatgpt_0004',
          brainRecordId: 'brn_x',
          content: 'More synthetic text.',
        }),
      ),
    );
    expect(result.isError).toBe(true);
    expect(result.structuredContent).toMatchObject({ state: 'failed' });
  });

  it('answers an unconfirmed approve with a confirm link, and resolves after confirmation', async () => {
    const { app, harness, approval } = await mcpHarness();
    const approve = () =>
      post(
        app,
        call('resolve_approval', {
          approvalRequestId: 'apr_api_1',
          resolution: 'approve',
        }),
      );
    const first = resultOf(await approve());
    expect(first.isError).toBe(false);
    expect(first.structuredContent).toMatchObject({
      approvalRequestId: 'apr_api_1',
      state: 'confirmation_required',
      confirmation: {
        confirmUrl:
          'https://brain-dev.example.invalid/confirm/bcf_synthetic_link_0000002',
        expiresAt: '2045-05-06T07:18:09.000Z',
        instructions: expect.stringContaining('resolve_approval') as string,
      },
    });
    expect(harness.resolutions).toEqual([]);

    approval.confirmed = true;
    const second = resultOf(await approve());
    expect(second.structuredContent).toMatchObject({
      approvalStatus: 'approved',
      actingAs: 'operator',
    });
    expect(harness.resolutions).toHaveLength(1);
  });

  it('replays an approval that Confirm already finished, without a new link', async () => {
    const { app, harness, approval } = await mcpHarness();
    approval.settledInBrowser = true;
    approval.confirmable = false;
    const result = resultOf(
      await post(
        app,
        call('resolve_approval', {
          approvalRequestId: 'apr_api_1',
          resolution: 'approve',
        }),
      ),
    );
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      approvalStatus: 'approved',
    });
    expect(result.structuredContent).not.toHaveProperty('confirmation');
    expect(harness.resolutions).toHaveLength(1);
  });

  it('refuses an approve the caller cannot confirm', async () => {
    const { app, harness, approval } = await mcpHarness();
    approval.confirmable = false;
    const result = resultOf(
      await post(
        app,
        call('resolve_approval', {
          approvalRequestId: 'apr_api_1',
          resolution: 'approve',
        }),
      ),
    );
    expect(result.structuredContent).toEqual({
      error: {
        code: 'unauthorized',
        retryable: false,
        details: { reason: 'approval_not_confirmable' },
      },
      requestId: expect.stringMatching(/^req_/) as unknown,
    });
    expect(harness.resolutions).toEqual([]);
  });

  it('declines without browser confirmation', async () => {
    const { app, harness } = await mcpHarness();
    const decline = resultOf(
      await post(
        app,
        call('resolve_approval', {
          approvalRequestId: 'apr_api_1',
          resolution: 'decline',
        }),
      ),
    );
    expect(decline.isError).toBe(false);
    expect(harness.resolutions).toHaveLength(1);
  });

  it('applies the per-principal mutation limit as a retryable tool error', async () => {
    const { app } = await mcpHarness(
      {},
      { rateLimits: { mutationsPerPrincipalPerMinute: 1 } },
    );
    const append = (id: string) =>
      post(
        app,
        call('append_to_record', {
          requestId: id,
          brainRecordId: 'brn_x',
          content: 'Synthetic.',
        }),
      );
    expect(resultOf(await append('req_a')).isError).toBe(false);
    expect(resultOf(await append('req_b')).structuredContent).toMatchObject({
      error: {
        code: 'rate_limited',
        retryable: true,
        details: { reason: 'mutation_rate_limited' },
      },
    });
  });

  it('logs the tool and never the token', async () => {
    const { app, harness } = await mcpHarness();
    await post(
      app,
      call('search_brain', { query: 'synthetic garden plan', limit: 5 }),
    );
    const lines = harness.logs();
    expect(lines.at(-1)).toMatchObject({
      route: '/mcp',
      statusCode: 200,
      tool: 'search_brain',
    });
    expect(JSON.stringify(lines)).not.toContain(operatorToken);
    expect(JSON.stringify(lines)).not.toContain('synthetic garden plan');
  });
});

describe('Reconciliation findings through the approval tools (2026-11-10 design)', () => {
  it('gives the owner a readout of each finding to decide on (owner request 2026-11-18)', async () => {
    const { app, harness } = await mcpHarness();
    const result = resultOf(await post(app, call('list_approvals', {})));
    expect(result.structuredContent).toMatchObject({
      reconciliationFindings: [
        {
          findingId: syntheticFindingId,
          kind: 'drifted',
          provider: 'drive',
          rootRef: 'drive.protected',
          location: 'Synthetic Brain / Protected',
          detectedAt: '2045-05-06T06:30:00.000Z',
          record: {
            status: 'present',
            brainRecordId: 'brn_drive_syntheticalias000000000000000000',
            title: 'Synthetic medication schedule',
            link: 'https://docs.google.com/document/d/synthetic/edit',
            createdAt: '2045-05-01T10:00:00.000Z',
            lastEditedAt: '2045-05-06T06:00:00.000Z',
            lastEditedBy: 'Synthetic Parent',
          },
          lastGatewayWrite: {
            kind: 'update',
            operation: 'update_record',
            at: '2045-05-05T09:00:00.000Z',
          },
        },
      ],
      moreReconciliationFindings: false,
    });
    const [readout] = (
      result.structuredContent as {
        reconciliationFindings: Record<string, string>[];
      }
    ).reconciliationFindings;
    expect(readout?.['whatSimGFound']).toContain('edited outside SIM-G');
    expect(readout?.['whatChanged']).toContain(
      'Last edited 2045-05-06 06:00 UTC by Synthetic Parent.',
    );
    expect(readout?.['whatChanged']).toContain(
      'SIM-G last wrote it with an update at 2045-05-05 09:00 UTC.',
    );
    expect(readout?.['ifApproved']).toContain('browser confirmation');
    expect(readout?.['ifDeclined']).toContain('nothing in the record changes');
    expect(readout?.['beforeDeciding']).toContain('fetch_record');
    // The readout goes only to the owner's client, never to the logs.
    expect(JSON.stringify(harness.logs())).not.toContain(
      'Synthetic medication schedule',
    );
  });

  it('gives nobody but the owner any finding', async () => {
    const { app } = await mcpHarness();
    const result = resultOf(
      await post(app, call('list_approvals', {}), {
        authorization: `Bearer ${participantToken}`,
      }),
    );
    expect(JSON.stringify(result)).not.toContain(syntheticFindingId);
  });

  it('asks for a browser confirmation before adopting, then adopts as the owner', async () => {
    const { app, reconciliation } = await mcpHarness();
    const approve = call('resolve_approval', {
      approvalRequestId: syntheticFindingId,
      resolution: 'approve',
    });
    const first = resultOf(await post(app, approve));
    expect(first.structuredContent).toMatchObject({
      approvalRequestId: syntheticFindingId,
      state: 'confirmation_required',
      confirmation: {
        confirmUrl:
          'https://brain-dev.example.invalid/confirm/bcf_synthetic_link_0000003',
      },
    });
    expect(reconciliation.decisions).toEqual([]);
    reconciliation.confirmed = true;
    const second = resultOf(await post(app, approve));
    expect(second.structuredContent).toMatchObject({
      approvalRequestId: syntheticFindingId,
      kind: 'reconciliation',
      state: 'superseded',
    });
    expect(reconciliation.decisions).toEqual([
      { findingId: syntheticFindingId, decision: 'adopt', by: 'prn_operator' },
    ]);
  });

  it('reports an adoption that Confirm already finished, without a new link', async () => {
    const { app, reconciliation } = await mcpHarness();
    reconciliation.settledInBrowser = true;
    reconciliation.status = 'adopted';
    const result = resultOf(
      await post(
        app,
        call('resolve_approval', {
          approvalRequestId: syntheticFindingId,
          resolution: 'approve',
        }),
      ),
    );
    expect(result.structuredContent).toMatchObject({
      approvalRequestId: syntheticFindingId,
      kind: 'reconciliation',
      state: 'adopted',
    });
    expect(result.structuredContent).not.toHaveProperty('confirmation');
    expect(reconciliation.decisions).toEqual([]);
  });

  it('dismisses on decline without a confirmation', async () => {
    const { app, reconciliation } = await mcpHarness();
    await post(
      app,
      call('resolve_approval', {
        approvalRequestId: syntheticFindingId,
        resolution: 'decline',
      }),
    );
    expect(reconciliation.decisions).toEqual([
      {
        findingId: syntheticFindingId,
        decision: 'dismiss',
        by: 'prn_operator',
      },
    ]);
  });

  it('refuses anyone but the owner', async () => {
    const { app, reconciliation } = await mcpHarness();
    const result = resultOf(
      await post(
        app,
        call('resolve_approval', {
          approvalRequestId: syntheticFindingId,
          resolution: 'decline',
        }),
        { authorization: `Bearer ${participantToken}` },
      ),
    );
    expect(result.isError).toBe(true);
    expect(reconciliation.decisions).toEqual([]);
  });
});

describe('MCP diagnostics in the completion log (14f)', () => {
  const last = (harness: Harness['harness']) =>
    harness.logs().at(-1) as Record<string, unknown>;

  it('logs the JSON-RPC method and the protocol header, never the params', async () => {
    const { app, harness } = await mcpHarness();
    await post(app, rpc('tools/list', { cursor: 'synthetic-cursor' }));
    expect(last(harness)).toMatchObject({
      route: '/mcp',
      statusCode: 200,
      rpcMethod: 'tools/list',
      protocolVersion: '2025-11-25',
    });
    expect(last(harness)['rpcReason']).toBeUndefined();
    expect(JSON.stringify(harness.logs())).not.toContain('synthetic-cursor');
  });

  it('logs the protocol version initialize asks for', async () => {
    const { app, harness } = await mcpHarness();
    await post(
      app,
      rpc('initialize', {
        protocolVersion: '2024-11-05',
        capabilities: {},
        clientInfo: { name: 'synthetic-client', version: '1' },
      }),
      { 'mcp-protocol-version': '' },
    );
    expect(last(harness)).toMatchObject({
      rpcMethod: 'initialize',
      requestedProtocolVersion: '2024-11-05',
    });
    expect(last(harness)['protocolVersion']).toBeUndefined();
  });

  it('logs notifications by their method', async () => {
    const { app, harness } = await mcpHarness();
    await post(app, { jsonrpc: '2.0', method: 'notifications/initialized' });
    expect(last(harness)).toMatchObject({
      statusCode: 202,
      rpcMethod: 'notifications/initialized',
    });
  });

  it('logs an unknown method as other, never the caller string', async () => {
    const { app, harness } = await mcpHarness();
    await post(app, rpc('synthetic/<unlisted-method>'));
    expect(last(harness)).toMatchObject({ rpcMethod: 'other' });
    expect(JSON.stringify(harness.logs())).not.toContain('unlisted-method');
  });

  it.each([
    ['malformed JSON', '{not json', {}, 'parse_error'],
    ['a batch', JSON.stringify([rpc('ping')]), {}, 'batch'],
    ['a non-object', 'true', {}, 'not_jsonrpc'],
    [
      'a wrong version',
      JSON.stringify({ jsonrpc: '1.0', id: 1, method: 'ping' }),
      {},
      'not_jsonrpc',
    ],
    [
      'a null id',
      JSON.stringify({ jsonrpc: '2.0', id: null, method: 'ping' }),
      {},
      'invalid_id',
    ],
    [
      'a missing method',
      JSON.stringify({ jsonrpc: '2.0', id: 1 }),
      {},
      'missing_method',
    ],
    [
      'a non-string method',
      JSON.stringify({ jsonrpc: '2.0', id: 1, method: 7 }),
      {},
      'invalid_method',
    ],
    [
      'an unsupported protocol header',
      JSON.stringify(rpc('tools/list')),
      { 'mcp-protocol-version': '2024-11-05' },
      'unsupported_protocol_version',
    ],
  ])('logs a fixed reason for %s', async (_label, body, headers, reason) => {
    const { app, harness } = await mcpHarness();
    const response = await post(app, body, headers);
    expect(response.statusCode).toBe(400);
    expect(last(harness)).toMatchObject({
      errorCode: 'invalid_request',
      rpcReason: reason,
    });
  });

  it('logs an unsupported protocol header by value only when it is a date', async () => {
    const { app, harness } = await mcpHarness();
    await post(app, rpc('tools/list'), {
      'mcp-protocol-version': '2024-11-05',
    });
    expect(last(harness)).toMatchObject({
      rpcMethod: 'tools/list',
      protocolVersion: '2024-11-05',
    });
    await post(app, rpc('tools/list'), {
      'mcp-protocol-version': 'synthetic<header>',
    });
    expect(last(harness)).toMatchObject({ protocolVersion: 'invalid' });
    expect(JSON.stringify(harness.logs())).not.toContain('synthetic<header>');
  });
});

describe('MCP conformance with the official SDK client', () => {
  function injectFetch(app: Harness['app']): typeof fetch {
    return async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(
        typeof input === 'string' || input instanceof URL ? input : input.url,
      );
      const response = await app.inject({
        method: (init?.method ?? 'GET') as 'GET' | 'POST' | 'DELETE',
        url: url.pathname + url.search,
        headers: Object.fromEntries(new Headers(init?.headers).entries()),
        ...(typeof init?.body === 'string' ? { payload: init.body } : {}),
      });
      const headers = new Headers();
      for (const [name, value] of Object.entries(response.headers)) {
        if (value !== undefined) headers.set(name, String(value));
      }
      return new Response(
        response.statusCode === 202 || response.statusCode === 405
          ? null
          : response.body,
        { status: response.statusCode, headers },
      );
    };
  }

  async function connect(app: Harness['app'], token = operatorToken) {
    const client = new Client({ name: 'synthetic-sdk-client', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(
        new URL('https://brain-dev.example.invalid/mcp'),
        {
          fetch: injectFetch(app),
          requestInit: { headers: { authorization: `Bearer ${token}` } },
        },
      ),
    );
    return client;
  }

  it('initializes, lists the tools and calls one', async () => {
    const { app } = await mcpHarness();
    const client = await connect(app);
    expect(client.getServerVersion()).toMatchObject({
      name: 'family-brain',
    });
    await client.ping();
    const { tools } = await client.listTools();
    expect(tools).toHaveLength(9);
    const result = await client.callTool({
      name: 'list_approvals',
      arguments: {},
    });
    expect(result.isError).toBe(false);
    expect(result.structuredContent).toMatchObject({
      actingAs: 'operator',
      approvals: [{ approvalRequestId: 'apr_api_1' }],
    });
    await client.close();
  });

  it("acts as Participant with Participant's token", async () => {
    const { app, harness } = await mcpHarness();
    const client = await connect(app, participantToken);
    await client.callTool({
      name: 'search_brain',
      arguments: { query: 'synthetic shared note', limit: 3 },
    });
    expect(harness.searches[0]?.authenticated.principal.role).toBe(
      'family_participant',
    );
    await client.close();
  });
});
