import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import { afterEach, describe, expect, it } from 'vitest';

import {
  classify,
  createFrontDoor,
  frontDoorSettings,
  googleComputeClient,
  type ComputeClient,
  type DevelopmentVm,
  type FrontDoorHandler,
} from '../../../src/front-door/front-door.js';

type Seen = {
  method: string | undefined;
  url: string | undefined;
  headers: IncomingHttpHeaders;
  body: string;
};

const servers: Server[] = [];
const handlers: FrontDoorHandler[] = [];

afterEach(async () => {
  for (const handler of handlers.splice(0)) handler.close();
  await Promise.all(
    servers.splice(0).map(
      (server) =>
        new Promise<void>((resolve) => {
          server.closeAllConnections();
          server.close(() => {
            resolve();
          });
        }),
    ),
  );
});

async function listen(server: Server): Promise<number> {
  servers.push(server);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', resolve);
  });
  return (server.address() as AddressInfo).port;
}

/** Development's edge, played by a local server that records each request. */
async function development(): Promise<{ port: number; seen: Seen[] }> {
  const seen: Seen[] = [];
  const port = await listen(
    createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on('data', (chunk: Buffer) => chunks.push(chunk));
      request.on('end', () => {
        seen.push({
          method: request.method,
          url: request.url,
          headers: request.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        });
        response.writeHead(201, {
          'content-type': 'application/json',
          'set-cookie': [
            '__Host-a=1; Path=/; Secure',
            '__Host-b=2; Path=/; Secure',
          ],
          'x-upstream': 'yes',
        });
        response.end('{"ok":true}');
      });
    }),
  );
  return { port, seen };
}

/** A closed port: development runs but its edge does not answer yet. */
async function closedPort(): Promise<number> {
  const server = createServer();
  const port = await listen(server);
  await new Promise<void>((resolve) => {
    server.close(() => {
      resolve();
    });
  });
  servers.splice(servers.indexOf(server), 1);
  return port;
}

class FakeCompute implements ComputeClient {
  vm: DevelopmentVm;
  gets = 0;
  startCalls = 0;
  failGet = false;
  failStart = false;

  constructor(vm: DevelopmentVm) {
    this.vm = vm;
  }

  get = (): Promise<DevelopmentVm> => {
    this.gets += 1;
    return this.failGet
      ? Promise.reject(new Error('compute down'))
      : Promise.resolve(this.vm);
  };

  start = (): Promise<void> => {
    this.startCalls += 1;
    return this.failStart
      ? Promise.reject(new Error('permission denied'))
      : Promise.resolve();
  };
}

async function frontDoor(compute: FakeCompute, upstreamPort: number) {
  let clock = Date.UTC(2046, 0, 1);
  const logs: Record<string, unknown>[] = [];
  const handler = createFrontDoor({
    upstream: new URL(`http://dev.sim-g.test:${String(upstreamPort)}`),
    compute,
    now: () => clock,
    log: (line) => logs.push({ ...line }),
    connectTimeoutMs: 1_000,
  });
  handlers.push(handler);
  const port = await listen(createServer(handler));
  return {
    url: (path: string) => `http://127.0.0.1:${String(port)}${path}`,
    logs,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

const running = { status: 'RUNNING', address: '127.0.0.1' } as const;
const asleep = { status: 'TERMINATED', address: undefined } as const;

describe('the development front door while development runs', () => {
  it('passes a request and its answer through unchanged, to the VM address', async () => {
    const upstream = await development();
    const compute = new FakeCompute(running);
    const door = await frontDoor(compute, upstream.port);

    const answer = await fetch(door.url('/mcp?probe=1'), {
      method: 'POST',
      headers: {
        authorization: 'Bearer synthetic-access-token',
        'content-type': 'application/json',
        'mcp-protocol-version': '2025-11-25',
        'x-forwarded-for': '203.0.113.9',
        forwarded: 'for=203.0.113.9',
      },
      body: '{"jsonrpc":"2.0","id":7,"method":"tools/list"}',
    });

    expect(answer.status).toBe(201);
    expect(await answer.text()).toBe('{"ok":true}');
    expect(answer.headers.get('x-upstream')).toBe('yes');
    expect(answer.headers.getSetCookie()).toEqual([
      '__Host-a=1; Path=/; Secure',
      '__Host-b=2; Path=/; Secure',
    ]);
    expect(compute.startCalls).toBe(0);
    const seen = upstream.seen[0];
    expect(seen?.method).toBe('POST');
    expect(seen?.url).toBe('/mcp?probe=1');
    expect(seen?.body).toBe('{"jsonrpc":"2.0","id":7,"method":"tools/list"}');
    expect(seen?.headers.host).toBe(`dev.sim-g.test:${String(upstream.port)}`);
    expect(seen?.headers.authorization).toBe('Bearer synthetic-access-token');
    expect(seen?.headers['mcp-protocol-version']).toBe('2025-11-25');
    // Development's own edge sets the forwarding headers.
    expect(seen?.headers['x-forwarded-for']).toBeUndefined();
    expect(seen?.headers.forwarded).toBeUndefined();
  });

  it('logs the route class and outcome, never the path, query or headers', async () => {
    const upstream = await development();
    const door = await frontDoor(new FakeCompute(running), upstream.port);

    await (
      await fetch(door.url('/confirm/synthetic-confirmation-id?code=secret'), {
        headers: { authorization: 'Bearer synthetic-access-token' },
      })
    ).text();

    expect(door.logs).toEqual([
      expect.objectContaining({
        msg: 'front_door_request',
        route: 'browser',
        outcome: 'proxied',
        vmStatus: 'RUNNING',
        statusCode: 201,
      }),
    ]);
    const text = JSON.stringify(door.logs);
    expect(text).not.toContain('synthetic-confirmation-id');
    expect(text).not.toContain('secret');
    expect(text).not.toContain('synthetic-access-token');
  });

  it('says development is finishing starting when the VM runs but its edge does not answer', async () => {
    const compute = new FakeCompute(running);
    const door = await frontDoor(compute, await closedPort());

    const answer = await fetch(door.url('/oauth/token'), {
      method: 'POST',
      body: 'grant_type=refresh_token',
    });

    expect(answer.status).toBe(503);
    expect(answer.headers.get('retry-after')).toBe('60');
    expect(await answer.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description:
        'SIM-G development is finishing starting up. Try again in about a minute.',
    });
    expect(compute.startCalls).toBe(0);
    // The cached status is dropped, so the next request looks again.
    await (await fetch(door.url('/healthz'))).text();
    expect(compute.gets).toBe(2);
  });
});

describe('the development front door while development sleeps', () => {
  it('starts development on a sign-in renewal and never passes the renewal on', async () => {
    const upstream = await development();
    const compute = new FakeCompute(asleep);
    const door = await frontDoor(compute, upstream.port);

    const answer = await fetch(door.url('/oauth/token'), {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: 'grant_type=refresh_token&refresh_token=synthetic',
    });

    expect(answer.status).toBe(503);
    expect(answer.headers.get('retry-after')).toBe('180');
    expect(answer.headers.get('cache-control')).toBe('no-store');
    expect(await answer.json()).toEqual({
      error: 'temporarily_unavailable',
      error_description:
        'SIM-G development is starting (it sleeps when idle). Try again in about 3 minutes.',
    });
    expect(compute.startCalls).toBe(1);
    expect(upstream.seen).toEqual([]);
    expect(door.logs.map((line) => line['msg'])).toEqual([
      'front_door_start_requested',
      'front_door_request',
    ]);
  });

  it('answers an MCP call that carries a token with a JSON-RPC error for its id', async () => {
    const compute = new FakeCompute(asleep);
    const door = await frontDoor(compute, await closedPort());

    const answer = await fetch(door.url('/mcp'), {
      method: 'POST',
      headers: {
        authorization: 'Bearer synthetic-access-token',
        'content-type': 'application/json',
      },
      body: '{"jsonrpc":"2.0","id":"call-4","method":"tools/call"}',
    });

    expect(answer.status).toBe(503);
    expect(await answer.json()).toEqual({
      jsonrpc: '2.0',
      id: 'call-4',
      error: {
        code: -32000,
        message:
          'SIM-G development is starting (it sleeps when idle). Try again in about 3 minutes.',
      },
    });
    expect(compute.startCalls).toBe(1);
  });

  it('starts nothing for an MCP call without a token, a probe or an unknown path', async () => {
    const compute = new FakeCompute(asleep);
    const door = await frontDoor(compute, await closedPort());

    const mcp = await fetch(door.url('/mcp'), {
      method: 'POST',
      body: '{"jsonrpc":"2.0","id":1,"method":"initialize"}',
    });
    expect(mcp.status).toBe(503);
    expect(mcp.headers.get('retry-after')).toBeNull();
    expect(await mcp.json()).toMatchObject({
      id: 1,
      error: { message: 'SIM-G development is asleep.' },
    });
    for (const path of ['/healthz', '/', '/wp-login.php']) {
      const answer = await fetch(door.url(path));
      expect(answer.status, path).toBe(503);
      expect(await answer.text(), path).toBe('SIM-G development is asleep.\n');
    }
    expect(
      (await fetch(door.url('/oauth/token'))).status,
      'a renewal is a POST',
    ).toBe(503);
    expect(compute.startCalls).toBe(0);
  });

  it('gives a sign-in page that reloads itself until development answers', async () => {
    const compute = new FakeCompute(asleep);
    const door = await frontDoor(compute, await closedPort());

    const answer = await fetch(door.url('/oauth/authorize?client_id=x'), {
      headers: { accept: 'text/html,application/xhtml+xml' },
    });

    expect(answer.status).toBe(503);
    expect(answer.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const page = await answer.text();
    expect(page).toContain('<meta http-equiv="refresh" content="30">');
    expect(page).toContain('SIM-G development is starting');
    expect(compute.startCalls).toBe(1);
  });

  it('asks for a start at most once a minute and six times an hour', async () => {
    const compute = new FakeCompute(asleep);
    const door = await frontDoor(compute, await closedPort());
    const renew = async () =>
      (
        await fetch(door.url('/oauth/token'), { method: 'POST', body: 'x' })
      ).json() as Promise<{ error_description: string }>;

    await renew();
    door.advance(30_000);
    await renew();
    expect(compute.startCalls).toBe(1);
    for (let start = 2; start <= 6; start += 1) {
      door.advance(61_000);
      await renew();
      expect(compute.startCalls).toBe(start);
    }
    door.advance(61_000);
    expect((await renew()).error_description).toBe(
      'SIM-G development has been started too often this hour. Try again later.',
    );
    expect(compute.startCalls).toBe(6);
    expect(door.logs.map((line) => line['msg'])).toContain(
      'front_door_wake_limited',
    );
    door.advance(3_600_000);
    await renew();
    expect(compute.startCalls).toBe(7);
  });

  it('waits for a VM that is stopping, and starts nothing for one already booting', async () => {
    const compute = new FakeCompute({ status: 'STOPPING', address: undefined });
    const door = await frontDoor(compute, await closedPort());

    const stopping = await fetch(door.url('/oauth/token'), {
      method: 'POST',
      body: 'x',
    });
    expect(stopping.headers.get('retry-after')).toBe('120');
    expect(await stopping.json()).toMatchObject({
      error_description:
        'SIM-G development is shutting down after being idle. Try again in about 2 minutes, which will start it again.',
    });

    compute.vm = { status: 'STAGING', address: undefined };
    door.advance(6_000);
    const booting = await fetch(door.url('/oauth/token'), {
      method: 'POST',
      body: 'x',
    });
    expect(booting.headers.get('retry-after')).toBe('180');
    expect(compute.startCalls).toBe(0);
  });

  it('reports a status it cannot read or a start that fails, without detail', async () => {
    const compute = new FakeCompute(asleep);
    const door = await frontDoor(compute, await closedPort());

    compute.failStart = true;
    const failed = await fetch(door.url('/oauth/token'), {
      method: 'POST',
      body: 'x',
    });
    expect(failed.status).toBe(503);
    expect(await failed.json()).toMatchObject({
      error_description: 'SIM-G development cannot be reached right now.',
    });

    compute.failGet = true;
    door.advance(6_000);
    const unread = await fetch(door.url('/mcp'), {
      method: 'POST',
      headers: { authorization: 'Bearer synthetic-access-token' },
      body: '{}',
    });
    expect(unread.status).toBe(503);
    expect(door.logs).toContainEqual(
      expect.objectContaining({
        msg: 'front_door_start_failed',
        error: 'Error',
      }),
    );
    expect(door.logs).toContainEqual(
      expect.objectContaining({ outcome: 'state_unreadable', error: 'Error' }),
    );
  });
});

describe('route classes', () => {
  it('maps paths to the classes that decide a wake', () => {
    expect(classify('/mcp')).toBe('mcp');
    expect(classify('/mcp/')).toBe('other');
    expect(classify('/oauth/token')).toBe('oauth_token');
    expect(classify('/oauth/authorize')).toBe('oauth');
    expect(classify('/oauth/google/callback')).toBe('oauth');
    expect(classify('/confirm')).toBe('browser');
    expect(classify('/confirm/abc')).toBe('browser');
    expect(classify('/confirmation')).toBe('other');
    expect(classify('/safety-review/start')).toBe('browser');
    expect(classify('/.well-known/oauth-protected-resource/mcp')).toBe(
      'discovery',
    );
    expect(classify('/healthz')).toBe('healthz');
    expect(classify('/')).toBe('other');
  });
});

describe('the Compute Engine client', () => {
  const instance =
    'projects/synthetic-gateway-dev/zones/us-central1-a/instances/family-brain-gateway';

  function recorder(answers: Response[]) {
    const calls: { url: string; init: RequestInit | undefined }[] = [];
    const send: typeof fetch = (input, init) => {
      calls.push({
        url:
          typeof input === 'string'
            ? input
            : input instanceof URL
              ? input.href
              : input.url,
        init,
      });
      const answer = answers.shift();
      return answer === undefined
        ? Promise.reject(new Error('unexpected call'))
        : Promise.resolve(answer);
    };
    return { calls, send };
  }

  const token = () =>
    Response.json({ access_token: 'synthetic-token', expires_in: 3599 });

  it('reads the status and external address with a metadata-server token', async () => {
    const { calls, send } = recorder([
      token(),
      Response.json({
        status: 'RUNNING',
        networkInterfaces: [{ accessConfigs: [{ natIP: '198.51.100.7' }] }],
      }),
      Response.json({ status: 'TERMINATED', networkInterfaces: [{}] }),
    ]);
    const client = googleComputeClient({
      instance,
      fetch: send,
      metadataUrl: 'http://metadata.test/token',
      computeUrl: 'https://compute.test',
    });

    expect(await client.get()).toEqual({
      status: 'RUNNING',
      address: '198.51.100.7',
    });
    expect(await client.get()).toEqual({
      status: 'TERMINATED',
      address: undefined,
    });
    // One token, reused until a minute before it expires.
    expect(calls.map((call) => call.url)).toEqual([
      'http://metadata.test/token',
      `https://compute.test/compute/v1/${instance}?fields=status,networkInterfaces(accessConfigs(natIP))`,
      `https://compute.test/compute/v1/${instance}?fields=status,networkInterfaces(accessConfigs(natIP))`,
    ]);
    expect(calls[0]?.init?.headers).toEqual({ 'Metadata-Flavor': 'Google' });
    expect(calls[1]?.init?.headers).toEqual({
      Authorization: 'Bearer synthetic-token',
    });
  });

  it('starts the VM with a POST and fails without echoing the token', async () => {
    const { calls, send } = recorder([
      token(),
      Response.json({ kind: 'compute#operation' }),
      new Response('denied', { status: 403 }),
    ]);
    const client = googleComputeClient({
      instance,
      fetch: send,
      metadataUrl: 'http://metadata.test/token',
      computeUrl: 'https://compute.test',
    });

    await client.start();
    expect(calls[1]?.url).toBe(
      `https://compute.test/compute/v1/${instance}/start`,
    );
    expect(calls[1]?.init?.method).toBe('POST');
    const failure = client.start();
    await expect(failure).rejects.toThrow('instance start HTTP 403');
    await expect(failure).rejects.not.toThrow(/synthetic-token/u);
  });

  it('refuses anything but one instance path', () => {
    for (const bad of [
      '',
      'projects/p/zones/us-central1-a/instances/x',
      `${instance}/start`,
      `https://compute.googleapis.com/${instance}`,
    ]) {
      expect(() => googleComputeClient({ instance: bad }), bad).toThrow();
    }
  });
});

describe('front door settings', () => {
  const instance =
    'projects/synthetic-gateway-dev/zones/us-central1-a/instances/family-brain-gateway';

  it('accepts the instance, an https origin and a port', () => {
    expect(
      frontDoorSettings({
        SIM_G_DEVELOPMENT_INSTANCE: instance,
        SIM_G_UPSTREAM: 'https://dev.sim-g.test',
        PORT: '8080',
      }),
    ).toEqual({
      instance,
      upstream: new URL('https://dev.sim-g.test'),
      port: 8080,
    });
  });

  it('refuses a plain-HTTP, path-carrying or missing upstream and a bad port', () => {
    for (const upstream of [
      undefined,
      'http://dev.sim-g.test',
      'https://dev.sim-g.test/mcp',
      'https://dev.sim-g.test/',
    ]) {
      expect(
        () =>
          frontDoorSettings({
            SIM_G_DEVELOPMENT_INSTANCE: instance,
            SIM_G_UPSTREAM: upstream,
          }),
        String(upstream),
      ).toThrow('SIM_G_UPSTREAM must be an https origin');
    }
    expect(() =>
      frontDoorSettings({
        SIM_G_DEVELOPMENT_INSTANCE: instance,
        SIM_G_UPSTREAM: 'https://dev.sim-g.test',
        PORT: '80a',
      }),
    ).toThrow('PORT must be a TCP port');
  });
});
