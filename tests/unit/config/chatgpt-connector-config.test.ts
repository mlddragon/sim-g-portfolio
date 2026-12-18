import { describe, expect, it } from 'vitest';

import {
  parseEnvironment,
  type EnvironmentName,
} from '../../../src/config/environment.js';
import { DomainError } from '../../../src/domain/errors.js';
import { syntheticConfigDocument } from '../../support/environment-fixtures.js';

// Fictional values only (14b design, sections 5.2 and 7).
const issuer = 'https://brain-dev.example.invalid';
const resource = `${issuer}/mcp`;
const redirectUri =
  'https://chatgpt.com/connector/oauth/synthetic-callback-0001';

function connector(environment: EnvironmentName = 'development') {
  return {
    environment,
    issuer,
    resource,
    chatgptClient: {
      clientId: 'fbg-chatgpt-synthetic-0001',
      redirectUri,
      clientSecretHash: {
        environment,
        name: `chatgpt_client_secret_hash_${environment}`,
      },
    },
    googleClientSecret: {
      environment,
      name: `google_oauth_client_secret_${environment}`,
    },
  } as Record<string, unknown>;
}

type Document = Record<string, unknown>;

/** A document with the connector section and its two bindings. */
function documentWith(
  section: Record<string, unknown> = connector(),
  extra: Document = {},
  environment: 'development' | 'production' = 'development',
): Document {
  const document = syntheticConfigDocument(environment);
  const secrets = document['secrets'] as {
    provider: string;
    bindings: Record<string, string>;
  };
  return {
    ...document,
    secrets: {
      ...secrets,
      bindings: {
        ...secrets.bindings,
        [`chatgpt_client_secret_hash_${environment}`]:
          'CHATGPT_CLIENT_SECRET_HASH',
        [`google_oauth_client_secret_${environment}`]:
          'GOOGLE_OAUTH_CLIENT_SECRET',
      },
    },
    chatgptConnector: section,
    ...extra,
  };
}

function withField(
  path: readonly string[],
  value: unknown,
  environment: 'development' | 'production' = 'development',
): Document {
  const section = structuredClone(connector(environment));
  let cursor: Record<string, unknown> = section;
  for (const key of path.slice(0, -1)) {
    cursor = cursor[key] as Record<string, unknown>;
  }
  const last = path.at(-1) as string;
  if (value === undefined) {
    Reflect.deleteProperty(cursor, last);
  } else {
    cursor[last] = value;
  }
  return documentWith(section, {}, environment);
}

function expectInvalid(document: Document): void {
  expect(() => parseEnvironment(document)).toThrow(
    'invalid_environment_configuration',
  );
}

describe('ChatGPT connector configuration (14e step 1)', () => {
  it('is optional: a document without the section is unchanged', () => {
    const parsed = parseEnvironment(syntheticConfigDocument('development'));

    expect(parsed.chatgptConnector).toBeUndefined();
  });

  it('accepts a complete section and defaults lifetimes to the caps', () => {
    const parsed = parseEnvironment(
      documentWith(connector('production'), {}, 'production'),
    );

    expect(parsed.chatgptConnector).toEqual({
      ...connector('production'),
      lifetimes: {
        accessTokenSeconds: 900,
        refreshIdleSeconds: 1_209_600,
        grantMaxSeconds: 2_592_000,
      },
    });
  });

  // Owner decision 2026-12-17: ChatGPT renews a connector's sign-in each
  // time its access token runs out, around the clock, and each renewal woke
  // the napping development VM through the front door.
  it('defaults development access tokens to 4 hours', () => {
    const parsed = parseEnvironment(documentWith());

    expect(parsed.chatgptConnector).toEqual({
      ...connector(),
      lifetimes: {
        accessTokenSeconds: 14_400,
        refreshIdleSeconds: 1_209_600,
        grantMaxSeconds: 2_592_000,
      },
    });
  });

  it('lets development access tokens last up to 4 hours and no longer', () => {
    const lifetimes = {
      accessTokenSeconds: 14_400,
      refreshIdleSeconds: 86_400,
      grantMaxSeconds: 604_800,
    };

    expect(
      parseEnvironment(withField(['lifetimes'], lifetimes)).chatgptConnector
        ?.lifetimes,
    ).toEqual(lifetimes);
    expectInvalid(
      withField(['lifetimes'], { ...lifetimes, accessTokenSeconds: 14_401 }),
    );
  });

  it('keeps production access tokens at 15 minutes or less', () => {
    const lifetimes = {
      accessTokenSeconds: 900,
      refreshIdleSeconds: 86_400,
      grantMaxSeconds: 604_800,
    };

    expect(
      parseEnvironment(withField(['lifetimes'], lifetimes, 'production'))
        .chatgptConnector?.lifetimes,
    ).toEqual(lifetimes);
    for (const accessTokenSeconds of [901, 14_400]) {
      expectInvalid(
        withField(
          ['lifetimes'],
          { ...lifetimes, accessTokenSeconds },
          'production',
        ),
      );
    }
  });

  it("accepts ChatGPT's origin for /mcp and nothing else", () => {
    expect(
      parseEnvironment(
        documentWith({
          ...connector(),
          mcpAllowedOrigins: ['https://chatgpt.com'],
        }),
      ).chatgptConnector?.mcpAllowedOrigins,
    ).toEqual(['https://chatgpt.com']);
    for (const origins of [
      ['https://evil.example.invalid'],
      ['https://chatgpt.com', 'https://chatgpt.com'],
      ['http://chatgpt.com'],
    ]) {
      expectInvalid(
        documentWith({ ...connector(), mcpAllowedOrigins: origins }),
      );
    }
  });

  it('accepts explicit lifetimes inside the caps', () => {
    const lifetimes = {
      accessTokenSeconds: 300,
      refreshIdleSeconds: 86_400,
      grantMaxSeconds: 604_800,
    };

    const parsed = parseEnvironment(withField(['lifetimes'], lifetimes));

    expect(parsed.chatgptConnector?.lifetimes).toEqual(lifetimes);
  });

  it.each([
    [['environment']],
    [['issuer']],
    [['resource']],
    [['chatgptClient']],
    [['chatgptClient', 'clientId']],
    [['chatgptClient', 'redirectUri']],
    [['chatgptClient', 'clientSecretHash']],
    [['googleClientSecret']],
  ] as const)('fails closed on a partial section (missing %j)', (path) => {
    expectInvalid(withField(path, undefined));
  });

  it('rejects unknown fields in the section', () => {
    expectInvalid(withField(['scopes'], ['family_brain']));
    expectInvalid(withField(['chatgptClient', 'clientSecret'], 'plain'));
  });

  it.each([
    'http://brain-dev.example.invalid',
    'https://brain-dev.example.invalid/',
    'https://brain-dev.example.invalid/gateway',
    'https://brain-dev.example.invalid?x=1',
    'https://brain-dev.example.invalid#top',
    'https://user@brain-dev.example.invalid',
    'https://Brain-Dev.example.invalid',
    'https://brain-dev.example.invalid:443',
    'brain-dev.example.invalid',
  ])('rejects a non-canonical issuer %s', (value) => {
    expectInvalid(
      documentWith({ ...connector(), issuer: value, resource: `${value}/mcp` }),
    );
  });

  it.each([
    'https://other.example.invalid/mcp',
    `${issuer}/mcp/`,
    `${issuer}/MCP`,
    `${issuer}/sse`,
    `${issuer}/mcp?x=1`,
    issuer,
  ])('rejects a resource other than the issuer plus /mcp: %s', (value) => {
    expectInvalid(withField(['resource'], value));
  });

  it.each([
    'https://chatgpt.com/connector_platform_oauth_redirect',
    'http://chatgpt.com/connector/oauth/synthetic-callback-0001',
    'https://chatgpt.com.attacker.example.invalid/connector/oauth/abc',
    'https://evil.example.invalid/connector/oauth/abc',
    'https://chatgpt.com/connector/oauth/abc?next=x',
    'https://chatgpt.com/connector/oauth/abc#frag',
    'https://chatgpt.com/connector/oauth/a/../b',
    'https://chatgpt.com/connector/oauth/',
    'https://chatgpt.com:443/connector/oauth/abc',
  ])(
    'rejects a redirect URI not of the callback-specific form: %s',
    (value) => {
      expectInvalid(withField(['chatgptClient', 'redirectUri'], value));
    },
  );

  it.each([
    'short',
    'has space in it here',
    'semi;colon-0000000000',
    'x'.repeat(129),
  ])('rejects an unsafe client ID %j', (value) => {
    expectInvalid(withField(['chatgptClient', 'clientId'], value));
  });

  it.each([
    { accessTokenSeconds: 14_401 },
    { accessTokenSeconds: 59 },
    { accessTokenSeconds: 300.5 },
    { refreshIdleSeconds: 1_209_601 },
    { refreshIdleSeconds: 3_599 },
    { grantMaxSeconds: 2_592_001 },
    { grantMaxSeconds: 86_399 },
    { refreshIdleSeconds: 1_209_600, grantMaxSeconds: 604_800 },
  ])('rejects lifetimes outside the caps: %j', (override) => {
    expectInvalid(
      withField(['lifetimes'], {
        accessTokenSeconds: 900,
        refreshIdleSeconds: 86_400,
        grantMaxSeconds: 2_592_000,
        ...override,
      }),
    );
  });

  it('keeps the section and its secret handles inside the environment', () => {
    const cases: [readonly string[], unknown, string][] = [
      [['environment'], 'production', 'chatgptConnector'],
      [
        ['chatgptClient', 'clientSecretHash'],
        {
          environment: 'production',
          name: 'chatgpt_client_secret_hash_development',
        },
        'chatgptConnector.chatgptClient.clientSecretHash',
      ],
      [
        ['googleClientSecret'],
        {
          environment: 'production',
          name: 'google_oauth_client_secret_development',
        },
        'chatgptConnector.googleClientSecret',
      ],
    ];
    for (const [path, value, reported] of cases) {
      let thrown: unknown;
      try {
        parseEnvironment(withField(path, value));
      } catch (error) {
        thrown = error;
      }
      expect(thrown).toBeInstanceOf(DomainError);
      expect((thrown as DomainError).code).toBe(
        'environment_boundary_violation',
      );
      expect((thrown as DomainError).details).toEqual({ paths: [reported] });
    }
  });

  it('requires exactly the connector secrets to be bound', () => {
    const document = documentWith();
    const bindings = (
      document['secrets'] as { bindings: Record<string, string> }
    ).bindings;
    for (const name of [
      'chatgpt_client_secret_hash_development',
      'google_oauth_client_secret_development',
    ]) {
      const missing = structuredClone(document);
      Reflect.deleteProperty(
        (missing['secrets'] as { bindings: Record<string, string> }).bindings,
        name,
      );
      expectInvalid(missing);
    }
    // Bindings for an absent section are extra secrets the service could read.
    expectInvalid({ ...document, chatgptConnector: undefined });
    expect(Object.keys(bindings)).toHaveLength(5);
  });

  it('refuses a connector secret handle shared with another credential', () => {
    expectInvalid(
      withField(['googleClientSecret'], {
        environment: 'development',
        name: 'notion_development',
      }),
    );
    expectInvalid(
      withField(['googleClientSecret'], {
        environment: 'development',
        name: 'chatgpt_client_secret_hash_development',
      }),
    );
  });

  it('fails startup when the connector is required but absent', () => {
    const required = { requireChatgptConnector: true };

    expect(
      parseEnvironment(documentWith(connector(), required)).chatgptConnector,
    ).toBeDefined();
    expectInvalid({
      ...syntheticConfigDocument('development'),
      ...required,
    });
    expectInvalid(
      documentWith(connector(), { requireChatgptConnector: false }),
    );
  });
});
