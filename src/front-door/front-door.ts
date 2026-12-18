import type {
  IncomingHttpHeaders,
  IncomingMessage,
  OutgoingHttpHeaders,
  ServerResponse,
} from 'node:http';
import { Agent as HttpAgent, request as httpRequest } from 'node:http';
import { Agent as HttpsAgent, request as httpsRequest } from 'node:https';
import { isIPv4, type LookupFunction } from 'node:net';

/**
 * The development front door (owner decision 2026-12-13, thread "Run dev on
 * demand with auto-wake"). Development powers itself off after 30 idle
 * minutes. ChatGPT's QA connector points here instead of at the VM, so a
 * call can wake it:
 *
 * - While development is running, every request passes through unchanged,
 *   to the VM's current address with TLS checked against its own host name
 *   (no wait for DNS after a wake, and never a released address).
 * - While it sleeps, a request that a person or ChatGPT makes (a sign-in
 *   renewal, an MCP call that carries a token, a sign-in or confirmation
 *   page) starts it, and the answer says it is starting and when to retry.
 *   Anything else (scanners, uptime probes) is told it is asleep and starts
 *   nothing.
 *
 * It never answers for development: no token, tool list or tool result is
 * made up or replayed, and a sign-in renewal is never held or retried, since
 * refresh tokens rotate and a renewal ChatGPT gave up on would end its
 * sign-in. It holds no secret and logs no header, query or body.
 *
 * One file of Node built-ins, so it runs on any host with Node 24. Starting
 * the VM is the one Google-specific part (`googleComputeClient`).
 */

export type DevelopmentVm = {
  /** Compute Engine's instance status, such as RUNNING or TERMINATED. */
  readonly status: string;
  /** The external IPv4 while it has one. */
  readonly address: string | undefined;
};

export type ComputeClient = {
  readonly get: () => Promise<DevelopmentVm>;
  readonly start: () => Promise<void>;
};

export type FrontDoorLog = (line: Readonly<Record<string, unknown>>) => void;

export type FrontDoorOptions = {
  /** Development's own origin, such as https://dev.brain.example.com. */
  readonly upstream: URL;
  readonly compute: ComputeClient;
  readonly now?: () => number;
  readonly log?: FrontDoorLog;
  readonly connectTimeoutMs?: number;
  readonly idleTimeoutMs?: number;
};

export type FrontDoorHandler = ((
  request: IncomingMessage,
  response: ServerResponse,
) => void) & { readonly close: () => void };

type Route =
  | 'mcp'
  | 'oauth_token'
  | 'oauth'
  | 'browser'
  | 'discovery'
  | 'healthz'
  | 'other';

type Phase =
  | 'starting'
  | 'booting'
  | 'stopping'
  | 'asleep'
  | 'wake_limited'
  | 'unavailable';

/** A wake takes about three minutes (measured 2026-12-13: 3 min 6 s). */
const wakeSeconds = 180;
const statusCacheMs = 5_000;
/** A start is asked for at most once a minute, and six times an hour. */
const startIntervalMs = 60_000;
const startsPerHour = 6;
const bodyPeekBytes = 64 * 1024;

const phaseMessages: Readonly<Record<Phase, string>> = {
  starting:
    'SIM-G development is starting (it sleeps when idle). Try again in about 3 minutes.',
  booting:
    'SIM-G development is finishing starting up. Try again in about a minute.',
  stopping:
    'SIM-G development is shutting down after being idle. Try again in about 2 minutes, which will start it again.',
  asleep: 'SIM-G development is asleep.',
  wake_limited:
    'SIM-G development has been started too often this hour. Try again later.',
  unavailable: 'SIM-G development cannot be reached right now.',
};

const retryAfterSeconds: Readonly<Record<Phase, number | undefined>> = {
  starting: wakeSeconds,
  booting: 60,
  stopping: 120,
  asleep: undefined,
  wake_limited: undefined,
  unavailable: undefined,
};

const bootingStatuses = new Set(['PROVISIONING', 'STAGING', 'REPAIRING']);
const stoppingStatuses = new Set(['STOPPING', 'SUSPENDING']);
const stoppedStatuses = new Set(['TERMINATED', 'STOPPED']);

// RFC 9110 section 7.6.1, plus the proxy and forwarding headers a hop sets:
// development's edge sets its own forwarding headers.
const requestHeadersDropped = new Set([
  'connection',
  'forwarded',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'x-cloud-trace-context',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-forwarded-proto',
  'x-real-ip',
]);
const responseHeadersDropped = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

/** The route class logged and used to decide on a wake; never the path. */
export function classify(path: string): Route {
  if (path === '/mcp') return 'mcp';
  if (path === '/oauth/token') return 'oauth_token';
  if (path.startsWith('/oauth/')) return 'oauth';
  if (
    path === '/confirm' ||
    path.startsWith('/confirm/') ||
    path === '/safety-review' ||
    path.startsWith('/safety-review/')
  ) {
    return 'browser';
  }
  if (path.startsWith('/.well-known/oauth-')) return 'discovery';
  if (path === '/healthz') return 'healthz';
  return 'other';
}

/**
 * Whether a request is one a family member or ChatGPT makes, and so may
 * start development: a sign-in renewal, an MCP call that carries a token, a
 * sign-in, confirmation or safety-review page, or connector discovery.
 */
export function wakes(route: Route, request: IncomingMessage): boolean {
  switch (route) {
    case 'mcp':
      return /^Bearer\s+\S/iu.test(request.headers.authorization ?? '');
    case 'oauth_token':
      return request.method === 'POST';
    case 'oauth':
    case 'browser':
    case 'discovery':
      return true;
    case 'healthz':
    case 'other':
      return false;
  }
}

function pathOf(url: string | undefined): string {
  try {
    return new URL(url ?? '/', 'http://front-door.invalid').pathname;
  } catch {
    return '/';
  }
}

function forwardedHeaders(
  headers: IncomingHttpHeaders,
  host: string,
): OutgoingHttpHeaders {
  const named = new Set(
    (headers.connection ?? '')
      .split(',')
      .map((name) => name.trim().toLowerCase())
      .filter((name) => name !== ''),
  );
  const result: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined) continue;
    if (requestHeadersDropped.has(name) || named.has(name)) continue;
    result[name] = value;
  }
  result['host'] = host;
  return result;
}

function returnedHeaders(headers: IncomingHttpHeaders): OutgoingHttpHeaders {
  const result: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || responseHeadersDropped.has(name)) continue;
    result[name] = value;
  }
  return result;
}

function fixedLookup(address: string): LookupFunction {
  return (_hostname, options, callback) => {
    if (options.all === true) {
      callback(null, [{ address, family: 4 }]);
    } else {
      callback(null, address, 4);
    }
  };
}

/** Reads at most `bodyPeekBytes` of a JSON-RPC request for its id. */
async function jsonRpcId(
  request: IncomingMessage,
): Promise<string | number | null> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk)
      ? chunk
      : Buffer.from(String(chunk), 'utf8');
    size += buffer.length;
    if (size > bodyPeekBytes) return null;
    chunks.push(buffer);
  }
  try {
    const parsed: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))
      return null;
    const id: unknown = (parsed as Record<string, unknown>)['id'];
    return typeof id === 'string' || typeof id === 'number' ? id : null;
  } catch {
    return null;
  }
}

function errorName(error: unknown): string {
  if (error instanceof Error) {
    const code = (error as NodeJS.ErrnoException).code;
    return typeof code === 'string' ? code : error.name;
  }
  return 'unknown';
}

export function createFrontDoor(options: FrontDoorOptions): FrontDoorHandler {
  const now = options.now ?? Date.now;
  const log = options.log ?? (() => undefined);
  const connectTimeoutMs = options.connectTimeoutMs ?? 5_000;
  const idleTimeoutMs = options.idleTimeoutMs ?? 120_000;
  const upstream = options.upstream;
  const secure = upstream.protocol === 'https:';
  const port =
    upstream.port === '' ? (secure ? 443 : 80) : Number(upstream.port);

  let cached: { vm: DevelopmentVm; at: number } | undefined;
  let lastStartAt = Number.NEGATIVE_INFINITY;
  const starts: number[] = [];
  const agents = new Map<string, HttpAgent | HttpsAgent>();

  async function currentVm(): Promise<DevelopmentVm> {
    if (cached !== undefined && now() - cached.at < statusCacheMs) {
      return cached.vm;
    }
    const vm = await options.compute.get();
    cached = { vm, at: now() };
    return vm;
  }

  function agentFor(address: string): HttpAgent | HttpsAgent {
    const existing = agents.get(address);
    if (existing !== undefined) return existing;
    // Development came back with a new address: the old one is released.
    for (const agent of agents.values()) agent.destroy();
    agents.clear();
    const settings = {
      keepAlive: true,
      maxSockets: 32,
      lookup: fixedLookup(address),
    };
    const agent = secure ? new HttpsAgent(settings) : new HttpAgent(settings);
    agents.set(address, agent);
    return agent;
  }

  async function maybeStart(): Promise<Phase> {
    const at = now();
    if (at - lastStartAt < startIntervalMs) return 'starting';
    while (starts.length > 0 && at - (starts[0] ?? at) >= 3_600_000) {
      starts.shift();
    }
    if (starts.length >= startsPerHour) {
      log({ severity: 'WARNING', msg: 'front_door_wake_limited' });
      return 'wake_limited';
    }
    lastStartAt = at;
    starts.push(at);
    cached = undefined;
    try {
      await options.compute.start();
      log({ severity: 'NOTICE', msg: 'front_door_start_requested' });
      return 'starting';
    } catch (error) {
      log({
        severity: 'ERROR',
        msg: 'front_door_start_failed',
        error: errorName(error),
      });
      return 'unavailable';
    }
  }

  async function phaseFor(
    vm: DevelopmentVm,
    route: Route,
    request: IncomingMessage,
  ): Promise<Phase> {
    if (vm.status === 'RUNNING' || bootingStatuses.has(vm.status)) {
      return vm.status === 'RUNNING' ? 'booting' : 'starting';
    }
    if (stoppingStatuses.has(vm.status)) return 'stopping';
    if (stoppedStatuses.has(vm.status)) {
      return wakes(route, request) ? maybeStart() : 'asleep';
    }
    return 'unavailable';
  }

  async function answerNotServing(
    request: IncomingMessage,
    response: ServerResponse,
    route: Route,
    phase: Phase,
    bodyRead: boolean,
  ): Promise<void> {
    const message = phaseMessages[phase];
    const retryAfter = retryAfterSeconds[phase];
    const headers: OutgoingHttpHeaders = { 'cache-control': 'no-store' };
    if (retryAfter !== undefined) headers['retry-after'] = String(retryAfter);

    let body: string;
    if (route === 'mcp') {
      const id = bodyRead ? null : await jsonRpcId(request);
      headers['content-type'] = 'application/json';
      body = JSON.stringify({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message },
      });
    } else if (route === 'oauth_token') {
      headers['content-type'] = 'application/json';
      body = JSON.stringify({
        error: 'temporarily_unavailable',
        error_description: message,
      });
    } else if (
      request.method === 'GET' &&
      (request.headers.accept ?? '').includes('text/html')
    ) {
      // A sign-in or confirmation page reloads itself until development
      // answers; the address is the same, so nothing is resubmitted.
      headers['content-type'] = 'text/html; charset=utf-8';
      const refresh =
        retryAfter === undefined
          ? ''
          : `<meta http-equiv="refresh" content="${String(Math.min(retryAfter, 30))}">`;
      body = `<!doctype html><html lang="en"><head><meta charset="utf-8">${refresh}<title>SIM-G development</title></head><body><p>${message}</p></body></html>`;
    } else {
      headers['content-type'] = 'text/plain; charset=utf-8';
      body = `${message}\n`;
    }
    if (!bodyRead && route !== 'mcp') request.resume();
    if (response.headersSent) {
      response.destroy();
      return;
    }
    response.writeHead(503, headers);
    response.end(body);
  }

  /** Passes the request through; resolves how far it got. */
  function forward(
    request: IncomingMessage,
    response: ServerResponse,
    address: string,
  ): Promise<'answered' | 'unreachable' | 'failed'> {
    return new Promise((resolve) => {
      const send = secure ? httpsRequest : httpRequest;
      let connected = false;
      const upstreamRequest = send({
        protocol: upstream.protocol,
        hostname: upstream.hostname,
        port,
        method: request.method ?? 'GET',
        path: request.url ?? '/',
        headers: forwardedHeaders(request.headers, upstream.host),
        agent: agentFor(address),
      });
      const connectTimer = setTimeout(() => {
        upstreamRequest.destroy(new Error('connect timeout'));
      }, connectTimeoutMs);
      const markConnected = (): void => {
        connected = true;
        clearTimeout(connectTimer);
      };
      upstreamRequest.on('socket', (socket) => {
        if (!socket.connecting) {
          markConnected();
        } else {
          socket.once(secure ? 'secureConnect' : 'connect', markConnected);
        }
      });
      upstreamRequest.setTimeout(idleTimeoutMs, () => {
        upstreamRequest.destroy(new Error('idle timeout'));
      });
      upstreamRequest.on('response', (upstreamResponse) => {
        markConnected();
        response.writeHead(
          upstreamResponse.statusCode ?? 502,
          returnedHeaders(upstreamResponse.headers),
        );
        upstreamResponse.pipe(response);
        upstreamResponse.on('error', () => response.destroy());
        resolve('answered');
      });
      upstreamRequest.on('error', () => {
        clearTimeout(connectTimer);
        if (response.headersSent) {
          response.destroy();
          resolve('answered');
        } else {
          resolve(connected ? 'failed' : 'unreachable');
        }
      });
      response.on('close', () => {
        if (!response.writableFinished) upstreamRequest.destroy();
      });
      request.pipe(upstreamRequest);
    });
  }

  async function handle(
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> {
    const started = now();
    const route = classify(pathOf(request.url));
    const done = (
      outcome: string,
      status: string | undefined,
      extra: Readonly<Record<string, unknown>> = {},
    ): void => {
      log({
        severity: 'INFO',
        msg: 'front_door_request',
        method: request.method,
        route,
        outcome,
        vmStatus: status,
        statusCode: response.statusCode,
        durationMs: now() - started,
        ...extra,
      });
    };

    let vm: DevelopmentVm;
    try {
      vm = await currentVm();
    } catch (error) {
      await answerNotServing(request, response, route, 'unavailable', false);
      done('state_unreadable', undefined, { error: errorName(error) });
      return;
    }

    if (vm.status === 'RUNNING' && vm.address !== undefined) {
      const outcome = await forward(request, response, vm.address);
      if (outcome === 'answered') {
        done('proxied', vm.status);
        return;
      }
      // The VM runs but its edge does not answer yet (or stopped answering):
      // look again next time rather than trust the cached status.
      cached = undefined;
      await answerNotServing(
        request,
        response,
        route,
        outcome === 'unreachable' ? 'booting' : 'unavailable',
        true,
      );
      done(outcome, vm.status);
      return;
    }

    const phase = await phaseFor(vm, route, request);
    await answerNotServing(request, response, route, phase, false);
    done(phase, vm.status);
  }

  const handler = (request: IncomingMessage, response: ServerResponse) => {
    handle(request, response).catch((error: unknown) => {
      log({
        severity: 'ERROR',
        msg: 'front_door_failed',
        error: errorName(error),
      });
      if (!response.headersSent) {
        response.writeHead(502, { 'cache-control': 'no-store' });
      }
      response.end();
    });
  };
  return Object.assign(handler, {
    close: () => {
      for (const agent of agents.values()) agent.destroy();
      agents.clear();
    },
  });
}

export type ComputeClientOptions = {
  /** projects/<project>/zones/<zone>/instances/<name> */
  readonly instance: string;
  readonly fetch?: typeof fetch;
  readonly now?: () => number;
  readonly metadataUrl?: string;
  readonly computeUrl?: string;
};

export const instancePathPattern =
  /^projects\/[a-z][a-z0-9-]{4,28}[a-z0-9]\/zones\/[a-z]+-[a-z]+[0-9]+-[a-z]\/instances\/[a-z]([a-z0-9-]{0,61}[a-z0-9])?$/u;

/**
 * Reads and starts the VM with the service's own identity from the metadata
 * server (Cloud Run, or any Google host). It holds only the development
 * starter role on that one VM: read its status, start it, nothing else.
 */
export function googleComputeClient(
  options: ComputeClientOptions,
): ComputeClient {
  if (!instancePathPattern.test(options.instance)) {
    throw new Error(
      'the instance must be projects/<p>/zones/<z>/instances/<n>',
    );
  }
  const send = options.fetch ?? fetch;
  const now = options.now ?? Date.now;
  const metadataUrl =
    options.metadataUrl ??
    'http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token';
  const base = `${options.computeUrl ?? 'https://compute.googleapis.com'}/compute/v1/${options.instance}`;
  let token: { value: string; until: number } | undefined;

  async function accessToken(): Promise<string> {
    if (token !== undefined && now() < token.until) return token.value;
    const answer = await send(metadataUrl, {
      headers: { 'Metadata-Flavor': 'Google' },
      signal: AbortSignal.timeout(3_000),
    });
    if (!answer.ok)
      throw new Error(`metadata token HTTP ${String(answer.status)}`);
    const body = (await answer.json()) as {
      access_token?: unknown;
      expires_in?: unknown;
    };
    if (
      typeof body.access_token !== 'string' ||
      typeof body.expires_in !== 'number'
    ) {
      throw new Error('metadata token answer is malformed');
    }
    token = {
      value: body.access_token,
      until: now() + Math.max(0, body.expires_in - 60) * 1_000,
    };
    return token.value;
  }

  return {
    async get() {
      const answer = await send(
        `${base}?fields=status,networkInterfaces(accessConfigs(natIP))`,
        {
          headers: { Authorization: `Bearer ${await accessToken()}` },
          signal: AbortSignal.timeout(5_000),
        },
      );
      if (!answer.ok)
        throw new Error(`instance read HTTP ${String(answer.status)}`);
      const body = (await answer.json()) as {
        status?: unknown;
        networkInterfaces?: { accessConfigs?: { natIP?: unknown }[] }[];
      };
      if (typeof body.status !== 'string') {
        throw new Error('instance answer has no status');
      }
      const address = (body.networkInterfaces ?? [])
        .flatMap((network) => network.accessConfigs ?? [])
        .map((config) => config.natIP)
        .find(
          (candidate): candidate is string =>
            typeof candidate === 'string' && isIPv4(candidate),
        );
      return { status: body.status, address };
    },
    async start() {
      const answer = await send(`${base}/start`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${await accessToken()}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (!answer.ok)
        throw new Error(`instance start HTTP ${String(answer.status)}`);
      await answer.body?.cancel();
    },
  };
}

export type FrontDoorSettings = {
  readonly instance: string;
  readonly upstream: URL;
  readonly port: number;
};

/** The service's settings from its environment; refuses anything else. */
export function frontDoorSettings(
  environment: Readonly<Record<string, string | undefined>>,
): FrontDoorSettings {
  const instance = environment['SIM_G_DEVELOPMENT_INSTANCE'] ?? '';
  if (!instancePathPattern.test(instance)) {
    throw new Error(
      'SIM_G_DEVELOPMENT_INSTANCE must be projects/<p>/zones/<z>/instances/<n>',
    );
  }
  const origin = environment['SIM_G_UPSTREAM'] ?? '';
  if (!URL.canParse(origin)) {
    throw new Error('SIM_G_UPSTREAM must be an https origin');
  }
  const upstream = new URL(origin);
  if (upstream.protocol !== 'https:' || upstream.origin !== origin) {
    throw new Error('SIM_G_UPSTREAM must be an https origin');
  }
  const portText = environment['PORT'] ?? '8080';
  const port = Number(portText);
  if (!/^[0-9]{1,5}$/u.test(portText) || port < 1 || port > 65_535) {
    throw new Error('PORT must be a TCP port');
  }
  return { instance, upstream, port };
}
