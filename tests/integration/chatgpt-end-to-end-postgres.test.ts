import { readFileSync } from 'node:fs';
import { PassThrough } from 'node:stream';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
} from 'vitest';

import { OutboxOAuthAuditRecorder } from '../../src/adapters/audit/outbox-oauth-audit-recorder.js';
import { GatewayAccessTokenIdentityProvider } from '../../src/adapters/identity/gateway-access-token-identity-provider.js';
import { runMigrations } from '../../src/adapters/state/postgres/migrate.js';
import { PostgresBrowserConfirmationStore } from '../../src/adapters/state/postgres/postgres-browser-confirmation-store.js';
import { PostgresOAuthStateStore } from '../../src/adapters/state/postgres/postgres-oauth-state-store.js';
import { PostgresOperationalStateStore } from '../../src/adapters/state/postgres/postgres-operational-state-store.js';
import { oauthMetadataDocuments } from '../../src/api/oauth-metadata.js';
import { AuthenticationService } from '../../src/application/authentication-service.js';
import { BrowserConfirmationService } from '../../src/application/browser-confirmation-service.js';
import { OAuthAuthorizationService } from '../../src/application/oauth-authorization-service.js';
import { composeGateway } from '../../src/bootstrap.js';
import { DomainError } from '../../src/domain/errors.js';
import { providerRecordId } from '../../src/domain/identifiers.js';
import { loadExecutablePolicy } from '../../src/domain/policy/policy-loader.js';
import {
  brainReadNow,
  brainReadRecord,
  brainReadSummary,
} from '../support/brain-read-fixtures.js';
import {
  FakeFetchableKnowledgeProvider,
  FakeMutableKnowledgeProvider,
} from '../support/fake-knowledge-providers.js';
import {
  authorizeQuery,
  chatgptClientId,
  chatgptClientSecret,
  chatgptRedirectUri,
  chatgptVerifier,
  fakeGoogle,
  form,
  formHeaders,
  googleClientId,
  hostedDomain,
  oauthConfig,
  oauthIssuer,
  oauthResource,
  type FakeGoogle,
} from '../support/oauth-fixtures.js';
import {
  createTestPool,
  queryRows,
  requireTestDatabaseUrl,
  resetOperationalState,
} from '../support/postgres.js';

// 14e step 7: the official MCP SDK client against the composed gateway, the
// OAuth flow against a fake Google, then reads, writes, Participant's limits and
// an elevated change confirmed in the browser. Fictional data only.
const connectionString = requireTestDatabaseUrl();
const policy = loadExecutablePolicy(
  readFileSync(
    new URL('../../config/policy/family-brain-v1.yaml', import.meta.url),
    'utf8',
  ),
);
const people = {
  operator: {
    subject: 'synthetic-subject-operator',
    email: 'operator@example.invalid',
  },
  participant: {
    subject: 'synthetic-subject-participant',
    email: 'participant@example.invalid',
  },
};
const shared = brainReadSummary('notion', 'chatgpt-e2e');
const searchable = brainReadRecord({
  ...shared,
  canonicalLocation: {
    provider: 'notion',
    containerRef: 'notion.family_shared',
  },
});
const protectedBase = brainReadRecord(
  brainReadSummary('notion', 'chatgpt-protected'),
);
const protectedRecord = {
  ...protectedBase,
  canonicalLocation: {
    provider: 'notion' as const,
    containerRef: 'notion.family_shared',
  },
  policy: {
    ...protectedBase.policy,
    sensitivity: 'protected' as const,
    protectedClass: 'protected' as const,
  },
};
const unboundIdentity = {
  verify: () =>
    Promise.reject(
      new DomainError('unauthenticated', false, {
        reason: 'identity_verification_failed',
      }),
    ),
};

describe('ChatGPT end to end over PostgreSQL (14b design, section 12 step 7)', () => {
  const pool = createTestPool(connectionString);
  const store = new PostgresOperationalStateStore(pool);
  const apps: Awaited<ReturnType<typeof composeGateway>>[] = [];
  let now = brainReadNow;
  let google: FakeGoogle;

  beforeAll(async () => {
    await runMigrations(pool);
    google = await fakeGoogle(() => now);
  });

  beforeEach(async () => {
    await resetOperationalState(pool);
    now = brainReadNow;
    google.next = null;
    await pool.query(
      `INSERT INTO identity_bindings (id, principal_id, issuer, external_subject, email)
       VALUES
         ('idb_operator', 'prn_operator', 'https://accounts.google.com', $1, $2),
         ('idb_participant', 'prn_participant', 'https://accounts.google.com', $3, $4)`,
      [
        people.operator.subject,
        people.operator.email,
        people.participant.subject,
        people.participant.email,
      ],
    );
    await pool.query(
      `INSERT INTO brain_record_aliases
         (brain_record_id, provider, provider_record_id, canonical_location, created_at, updated_at)
       VALUES ('brn_chatgpt_protected', 'notion', $1,
         '{"provider":"notion","containerRef":"notion.family_shared","displayPath":"Family Shared / Synthetic protected plan"}', $2, $2)`,
      [protectedRecord.provenance.providerRecordId, brainReadNow],
    );
  });

  afterEach(async () => {
    await Promise.all(apps.splice(0).map((app) => app.close()));
  });

  afterAll(async () => {
    await pool.end();
  });

  async function gateway() {
    const clock = { now: () => now };
    const oauthStore = new PostgresOAuthStateStore(pool);
    const audit = new OutboxOAuthAuditRecorder(store);
    const notion = new FakeMutableKnowledgeProvider(
      'notion',
      [searchable, protectedRecord],
      {
        configuredAccess: {
          brainScopes: ['family_shared', 'parent_and_stewardship', 'legal'],
          rootRefs: Object.values(policy.routing.containers.notion),
        },
        now: () => now,
      },
    );
    let updates = 0;
    const update = notion.update.bind(notion);
    notion.update = (...args) => {
      updates += 1;
      return update(...args);
    };
    const confirm = new BrowserConfirmationService(
      {
        issuer: oauthIssuer,
        clientId: chatgptClientId,
        google: { clientId: googleClientId, hostedDomain },
      },
      {
        store: new PostgresBrowserConfirmationStore(pool),
        googleCodes: google.codeExchange,
        signIn: google.verifier,
        bindings: store,
        audit,
      },
    );
    const chunks: string[] = [];
    const logStream = new PassThrough();
    logStream.on('data', (chunk: Buffer) =>
      chunks.push(chunk.toString('utf8')),
    );
    const app = await composeGateway(
      {
        store,
        identity: unboundIdentity,
        providers: {
          notion,
          drive: new FakeMutableKnowledgeProvider('drive', [], {
            configuredAccess: {
              brainScopes: ['family_shared'],
              rootRefs: Object.values(policy.routing.containers.drive),
            },
            now: () => now,
          }),
          github: new FakeFetchableKnowledgeProvider('github', [], {
            configuredAccess: { brainScopes: [], rootRefs: [] },
          }),
        },
        surfaces: [
          {
            provider: 'notion',
            containerKey: 'notion.family_shared',
            scope: 'family_shared',
          },
          {
            provider: 'drive',
            containerKey: 'drive.family_shared',
            scope: 'family_shared',
          },
          {
            provider: 'notion',
            containerKey: 'notion.parent_and_stewardship',
            scope: 'parent_and_stewardship',
          },
        ],
        approvalProjection: {
          findByApprovalRequestId: () => Promise.resolve(null),
          create: () =>
            Promise.resolve({
              providerRecordId: providerRecordId(
                '40000000-0000-4000-8000-000000000092',
              ),
            }),
          update: () => Promise.resolve(),
        },
        policy,
        clock,
        connector: {
          oauth: new OAuthAuthorizationService(oauthConfig, {
            store: oauthStore,
            googleCodes: google.codeExchange,
            signIn: google.verifier,
            bindings: store,
            audit,
            clock,
          }),
          confirm,
          mcpAuthentication: new AuthenticationService(
            new GatewayAccessTokenIdentityProvider({
              store: oauthStore,
              resource: oauthResource,
              clientId: chatgptClientId,
            }),
            store,
          ),
          resourceMetadataUrl: `${oauthIssuer}/.well-known/oauth-protected-resource/mcp`,
          metadata: oauthMetadataDocuments({
            issuer: oauthIssuer,
            resource: oauthResource,
          }),
          allowedOrigins: [],
        },
      },
      { logStream },
    );
    apps.push(app);
    return { app, updates: () => updates, logs: () => chunks.join('') };
  }

  type App = Awaited<ReturnType<typeof gateway>>['app'];

  /** The person's whole linking flow, then ChatGPT's token exchange. */
  async function connectChatgpt(app: App, who: (typeof people)['operator']) {
    const authorized = await app.inject({
      method: 'GET',
      url: `/oauth/authorize?${authorizeQuery()}`,
    });
    const linkCookie =
      /^__Host-fbg_oauth=([^;]*);/u.exec(
        String(authorized.headers['set-cookie']),
      )?.[1] ?? '';
    const toGoogle = new URL(String(authorized.headers['location']));
    google.next = { ...who, nonce: toGoogle.searchParams.get('nonce') ?? '' };
    await app.inject({
      method: 'GET',
      url: `/oauth/google/callback?${new URLSearchParams({
        state: toGoogle.searchParams.get('state') ?? '',
        code: 'synthetic-google-code',
      }).toString()}`,
      headers: { cookie: `__Host-fbg_oauth=${linkCookie}` },
    });
    const consent = await app.inject({
      method: 'GET',
      url: '/oauth/consent',
      headers: { cookie: `__Host-fbg_oauth=${linkCookie}` },
    });
    const csrf =
      /name="csrf_token" value="([^"]+)"/u.exec(consent.body)?.[1] ?? '';
    const allowed = await app.inject({
      method: 'POST',
      url: '/oauth/consent',
      headers: { ...formHeaders, cookie: `__Host-fbg_oauth=${linkCookie}` },
      payload: form({ csrf_token: csrf, decision: 'allow' }),
    });
    const code =
      new URL(String(allowed.headers['location'])).searchParams.get('code') ??
      '';
    const issued = await app.inject({
      method: 'POST',
      url: '/oauth/token',
      headers: formHeaders,
      payload: form({
        grant_type: 'authorization_code',
        code,
        redirect_uri: chatgptRedirectUri,
        code_verifier: chatgptVerifier,
        resource: oauthResource,
        client_id: chatgptClientId,
        client_secret: chatgptClientSecret,
      }),
    });
    expect(issued.statusCode).toBe(200);
    return issued.json<{ access_token: string }>().access_token;
  }

  function injectFetch(app: App): typeof fetch {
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

  async function sdkClient(app: App, token: string) {
    const client = new Client({ name: 'synthetic-chatgpt', version: '1' });
    await client.connect(
      new StreamableHTTPClientTransport(new URL(`${oauthIssuer}/mcp`), {
        fetch: injectFetch(app),
        requestInit: { headers: { authorization: `Bearer ${token}` } },
      }),
    );
    return client;
  }

  /** What the person does in the browser for a confirm link. */
  async function confirmInBrowser(
    app: App,
    confirmUrl: string,
    who: (typeof people)['operator'],
  ) {
    const started = await app.inject({
      method: 'GET',
      url: new URL(confirmUrl).pathname,
    });
    const cookie =
      /^__Host-fbg_confirm=([^;]*);/u.exec(
        String(started.headers['set-cookie']),
      )?.[1] ?? '';
    const toGoogle = new URL(String(started.headers['location']));
    google.next = { ...who, nonce: toGoogle.searchParams.get('nonce') ?? '' };
    await app.inject({
      method: 'GET',
      url: `/oauth/google/callback?${new URLSearchParams({
        state: toGoogle.searchParams.get('state') ?? '',
        code: 'synthetic-google-code',
      }).toString()}`,
      headers: { cookie: `__Host-fbg_confirm=${cookie}` },
    });
    const page = await app.inject({
      method: 'GET',
      url: '/confirm',
      headers: { cookie: `__Host-fbg_confirm=${cookie}` },
    });
    const csrf =
      /name="csrf_token" value="([^"]+)"/u.exec(page.body)?.[1] ?? '';
    const decided = await app.inject({
      method: 'POST',
      url: '/confirm',
      headers: { ...formHeaders, cookie: `__Host-fbg_confirm=${cookie}` },
      payload: form({ csrf_token: csrf, decision: 'confirm' }),
    });
    return { page, decided };
  }

  it('connects Operator, then searches and saves as Operator through MCP', async () => {
    const { app } = await gateway();
    const token = await connectChatgpt(app, people.operator);
    const client = await sdkClient(app, token);

    expect((await client.listTools()).tools).toHaveLength(9);
    const found = await client.callTool({
      name: 'search_brain',
      arguments: { query: 'Synthetic', limit: 5 },
    });
    expect(found.isError).toBe(false);
    expect(found.structuredContent).toMatchObject({ actingAs: 'Operator' });
    expect(JSON.stringify(found.structuredContent)).toContain(searchable.title);

    const saved = await client.callTool({
      name: 'persist_knowledge',
      arguments: {
        requestId: 'req_chatgpt_e2e_persist',
        title: 'Synthetic ChatGPT note',
        content: 'Synthetic content saved through ChatGPT.',
        semanticMetadata: {
          subject: 'synthetic chatgpt procedure',
          recordType: 'knowledge',
          durability: 'durable',
          sensitivity: 'family_shared',
        },
      },
    });
    expect(saved.structuredContent).toMatchObject({
      state: 'completed',
      actingAs: 'Operator',
    });
    const rows = await queryRows<{ principal_id: string; client_id: string }>(
      pool,
      "SELECT principal_id, client_id FROM operations WHERE request_id = 'req_chatgpt_e2e_persist'",
    );
    expect(rows).toEqual([
      { principal_id: 'prn_operator', client_id: 'chatgpt' },
    ]);
    await client.close();
  });

  // Production first use (2026-11-18): a client derived its idempotency key
  // from the note's title, and the gateway logged and audited it verbatim.
  it('never writes a client-chosen request ID into logs or audit events', async () => {
    const { app, logs } = await gateway();
    const client = await sdkClient(
      app,
      await connectChatgpt(app, people.operator),
    );
    const telltale = 'marigold';
    const clientKey = `synthetic-${telltale}-picnic-note-20261117-a1`;
    const save = {
      name: 'persist_knowledge',
      arguments: {
        requestId: clientKey,
        title: 'Synthetic picnic note',
        content: 'Synthetic content saved through ChatGPT.',
        semanticMetadata: {
          subject: 'synthetic picnic planning',
          recordType: 'knowledge',
          durability: 'durable',
          sensitivity: 'family_shared',
        },
      },
    };

    const saved = await client.callTool(save);
    const retried = await client.callTool(save);

    expect(saved.structuredContent).toMatchObject({ state: 'completed' });
    // Idempotency still matches on the client's own key in PostgreSQL.
    expect(retried.structuredContent).toEqual(saved.structuredContent);
    expect(
      await queryRows<{ request_id: string }>(
        pool,
        'SELECT request_id FROM operations',
      ),
    ).toEqual([{ request_id: clientKey }]);

    const events = await queryRows<{
      event: { eventType: string; requestId: string; operationId?: string };
    }>(pool, 'SELECT event FROM audit_outbox ORDER BY id');
    const mutationEvents = events
      .map(({ event }) => event)
      .filter((event) => event.operationId !== undefined);
    expect(mutationEvents.map((event) => event.eventType)).toEqual(
      expect.arrayContaining([
        'brain.mutation.transitioned',
        'brain.request.completed',
      ]),
    );
    // One stable, gateway-derived correlation ID across the operation and its retry.
    const correlation = new Set(mutationEvents.map((event) => event.requestId));
    expect(correlation.size).toBe(1);
    expect([...correlation][0]).toMatch(/^req_[0-9a-f]{64}$/u);

    expect(logs()).not.toContain(telltale);
    expect(JSON.stringify(events)).not.toContain(telltale);
    await client.close();
  });

  it('keeps Participant inside her own limits through MCP', async () => {
    const { app } = await gateway();
    const client = await sdkClient(
      app,
      await connectChatgpt(app, people.participant),
    );

    const approvals = await client.callTool({
      name: 'list_approvals',
      arguments: {},
    });
    // Her own parent requests only (amendment 2026-11-21, 4.7): none yet.
    expect(approvals.isError).not.toBe(true);
    expect(approvals.structuredContent).toMatchObject({ approvals: [] });

    const parentOnly = await client.callTool({
      name: 'persist_knowledge',
      arguments: {
        requestId: 'req_chatgpt_e2e_participant',
        title: 'Synthetic parent title',
        content: 'Synthetic parent body',
        semanticMetadata: {
          subject: 'synthetic parent procedure',
          recordType: 'knowledge',
          durability: 'durable',
          sensitivity: 'parent_and_stewardship',
        },
      },
    });
    expect(parentOnly.isError).toBe(true);
    expect(parentOnly.structuredContent).toMatchObject({
      state: 'failed',
      actingAs: 'Participant',
    });
    await client.close();
  });

  it('completes an elevated change only after Operator confirms it in the browser', async () => {
    const { app, updates, logs } = await gateway();
    const client = await sdkClient(
      app,
      await connectChatgpt(app, people.operator),
    );
    const change = {
      requestId: 'synthetic-marigold-elevated-title-change',
      brainRecordId: 'brn_chatgpt_protected',
      mutation: {
        mode: 'patch',
        patch: { title: 'Synthetic confirmed title' },
      },
    };

    const challenged = await client.callTool({
      name: 'update_record',
      arguments: change,
    });
    expect(challenged.isError).toBe(false);
    const elevation = (
      challenged.structuredContent as {
        state: string;
        elevation: { challengeId: string; confirmUrl: string };
      }
    ).elevation;
    expect(challenged.structuredContent).toMatchObject({
      state: 'elevation_required',
    });
    expect(JSON.stringify(challenged)).not.toContain('confirmationToken');
    expect(updates()).toBe(0);

    // A retry before the browser confirmation changes nothing.
    const early = await client.callTool({
      name: 'update_record',
      arguments: {
        ...change,
        elevation: { challengeId: elevation.challengeId },
      },
    });
    expect(early.isError).toBe(true);
    expect(updates()).toBe(0);

    const { page, decided } = await confirmInBrowser(
      app,
      elevation.confirmUrl,
      people.operator,
    );
    expect(page.body).toContain('Family Shared / Synthetic protected plan');
    expect(decided.statusCode).toBe(200);

    const completed = await client.callTool({
      name: 'update_record',
      arguments: {
        ...change,
        elevation: { challengeId: elevation.challengeId },
      },
    });
    expect(completed.structuredContent).toMatchObject({
      state: 'completed',
      actingAs: 'Operator',
    });
    expect(updates()).toBe(1);

    const events = await queryRows<{ event: { eventType: string } }>(
      pool,
      'SELECT event FROM audit_outbox ORDER BY id',
    );
    const types = events.map(({ event }) => event.eventType);
    expect(types).toEqual(
      expect.arrayContaining([
        'auth.oauth.token_issued',
        'auth.confirm.started',
        'auth.confirm.confirmed',
      ]),
    );
    expect(logs()).not.toContain('Synthetic confirmed title');
    // The client's request ID never reaches logs or audit, on any path
    // (challenge, early retry, confirmation, completion).
    expect(logs()).not.toContain('marigold');
    expect(JSON.stringify(events)).not.toContain('marigold');
    await client.close();
  });

  it('refuses MCP without a token and after the grant is revoked', async () => {
    const { app } = await gateway();
    const token = await connectChatgpt(app, people.operator);
    const anonymous = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: { 'content-type': 'application/json' },
      payload: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    });
    expect(anonymous.statusCode).toBe(401);
    await new PostgresOAuthStateStore(pool).revokeGrants(
      { all: true },
      'operator',
      now,
    );
    const revoked = await app.inject({
      method: 'POST',
      url: '/mcp',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${token}`,
      },
      payload: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
    });
    expect(revoked.statusCode).toBe(401);
  });
});
