import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { MutationService } from '../../../src/application/mutation-service.js';
import type { RegisteredKnowledgeSurface } from '../../../src/domain/authorization/authorization-engine.js';
import { AuthorizationEngine } from '../../../src/domain/authorization/authorization-engine.js';
import { DestructiveClassifier } from '../../../src/domain/authorization/destructive-classifier.js';
import { filedFileSha256 } from '../../../src/domain/filed-files.js';
import { operationId, requestId } from '../../../src/domain/identifiers.js';
import { mutationRequestId } from '../../../src/domain/mutation-correlation.js';
import type { PersistKnowledgeRequest } from '../../../src/domain/operations.js';
import { loadExecutablePolicy } from '../../../src/domain/policy/policy-loader.js';
import type { AuthenticatedPrincipal } from '../../../src/domain/principal.js';
import { CanonicalRouter } from '../../../src/domain/routing/canonical-router.js';
import type {
  MutableKnowledgeProvider,
  RoutedCreate,
} from '../../../src/ports/knowledge-provider.js';
import { DomainError } from '../../../src/domain/errors.js';
import { brainReadPrincipal } from '../../support/brain-read-fixtures.js';
import { FakeMutableKnowledgeProvider } from '../../support/fake-knowledge-providers.js';
import {
  filed,
  syntheticFiledPdf,
  syntheticPngBytes,
} from '../../support/synthetic-filed-files.js';
import { SyntheticMutationStore } from '../../support/synthetic-mutation-store.js';

const now = new Date('2042-09-10T11:12:13.000Z');
const policy = loadExecutablePolicy(
  readFileSync(
    new URL('../../../config/policy/family-brain-v1.yaml', import.meta.url),
    'utf8',
  ),
);
const surfaces: readonly RegisteredKnowledgeSurface[] = [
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
    provider: 'drive',
    containerKey: 'drive.parent_and_stewardship',
    scope: 'parent_and_stewardship',
  },
  { provider: 'drive', containerKey: 'drive.protected', scope: 'legal' },
];

function setup(landIn?: string) {
  const store = new SyntheticMutationStore();
  const creates: RoutedCreate[] = [];
  const providers: MutableKnowledgeProvider[] = (
    ['notion', 'drive'] as const
  ).map((provider) => {
    const base = new FakeMutableKnowledgeProvider(provider, [], {
      configuredAccess: {
        brainScopes: ['family_shared', 'parent_and_stewardship', 'legal'],
        rootRefs: Object.values(policy.routing.containers[provider]),
      },
      now: () => now,
    });
    return {
      provider: base.provider,
      search: base.search.bind(base),
      fetch: base.fetch.bind(base),
      create: async (request, signal) => {
        creates.push(request);
        const result = await base.create(request, signal);
        // Where the provider says the file landed (a keyed root, for one).
        return landIn === undefined || result.outcome !== 'completed'
          ? result
          : {
              ...result,
              record: {
                ...result.record,
                canonicalLocation: {
                  ...result.record.canonicalLocation,
                  containerRef: landIn,
                },
              },
            };
      },
      update: base.update.bind(base),
      append: base.append.bind(base),
      trash: base.trash.bind(base),
      reconcile: base.reconcile.bind(base),
    };
  });
  const clock = { now: () => now };
  const service = new MutationService(
    new AuthorizationEngine(policy, clock),
    new DestructiveClassifier(),
    new CanonicalRouter(policy),
    store,
    providers,
    surfaces,
    clock,
  );
  return { store, creates, service };
}

function request(
  authenticated: AuthenticatedPrincipal,
  overrides: Partial<PersistKnowledgeRequest> = {},
  key = 'file',
): PersistKnowledgeRequest {
  return {
    operationId: operationId(`op_${authenticated.principal.key}_${key}`),
    requestId: requestId(`req_${authenticated.principal.key}_${key}`),
    principalId: authenticated.principal.id,
    clientId: 'synthetic-client',
    title: 'Synthetic card statement',
    content: '',
    semanticMetadata: {
      subject: 'synthetic statements',
      recordType: 'source_document',
      durability: 'lasting',
      sensitivity: 'parent_and_stewardship',
    },
    file: syntheticFiledPdf(),
    folderPath: ['Synthetic Records', 'Statements'],
    ...overrides,
  };
}

function context(authenticated: AuthenticatedPrincipal, key = 'file') {
  return {
    requestId: mutationRequestId(
      authenticated.principal.id,
      'persist_knowledge',
      `req_${authenticated.principal.key}_${key}`,
    ),
    receivedAt: now,
    clientId: 'synthetic-client',
  };
}

const signal = () => new AbortController().signal;

describe('MutationService filing an original (owner, 2026-12-13)', () => {
  it('routes the file to the area Drive folder with its type, bytes and folders', async () => {
    const { service, creates, store } = setup();
    const operator = brainReadPrincipal();
    const sent = request(operator);

    const response = await service.persistKnowledge(
      operator,
      context(operator),
      sent,
      signal(),
    );

    expect(response).toMatchObject({
      state: 'completed',
      audience: 'parent_and_stewardship',
    });
    expect(creates).toHaveLength(1);
    expect(creates[0]).toMatchObject({
      contentType: 'application/pdf',
      content: '',
      folderPath: ['Synthetic Records', 'Statements'],
      canonicalLocation: {
        provider: 'drive',
        containerRef: 'drive.parent_and_stewardship',
      },
      file: { mimeType: 'application/pdf', sha256: sent.file?.sha256 },
    });
    // Bytes never reach state or audit.
    const operation = await store.getOperation(sent.operationId);
    expect(operation?.mutationPayload).toBeUndefined();
    expect(JSON.stringify(store.audits)).not.toContain('Synthetic statement');
  });

  it("accepts a file the provider filed under the area's keyed Drive root (Tester prod check, 2026-12-14)", async () => {
    const { service } = setup(
      'drive.parent_and_stewardship/parent-stewardship',
    );
    const operator = brainReadPrincipal();

    await expect(
      service.persistKnowledge(
        operator,
        context(operator),
        request(operator),
        signal(),
      ),
    ).resolves.toMatchObject({
      state: 'completed',
      audience: 'parent_and_stewardship',
    });
  });

  it("never accepts a file that landed in another area's root", async () => {
    const { service } = setup('drive.family_shared/shared-documents');
    const operator = brainReadPrincipal();

    await expect(
      service.persistKnowledge(
        operator,
        context(operator),
        request(operator),
        signal(),
      ),
    ).resolves.toMatchObject({ state: 'outcome_unknown' });
  });

  it('replays a retry of the same file and refuses the same key with another file', async () => {
    const { service, creates } = setup();
    const operator = brainReadPrincipal();

    await service.persistKnowledge(
      operator,
      context(operator),
      request(operator),
      signal(),
    );
    await expect(
      service.persistKnowledge(
        operator,
        context(operator),
        request(operator),
        signal(),
      ),
    ).resolves.toMatchObject({ state: 'completed' });
    await expect(
      service.persistKnowledge(
        operator,
        context(operator),
        request(operator, { file: filed(syntheticPngBytes, 'image/png') }),
        signal(),
      ),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
    await expect(
      service.persistKnowledge(
        operator,
        context(operator),
        request(operator, { folderPath: ['Synthetic Records'] }),
        signal(),
      ),
    ).rejects.toMatchObject({ code: 'idempotency_conflict' });
    expect(creates).toHaveLength(1);
  });

  it('refuses a file routed to Notion', async () => {
    const { service, creates, store } = setup();
    const operator = brainReadPrincipal();

    await expect(
      service.persistKnowledge(
        operator,
        context(operator),
        request(operator, {
          semanticMetadata: {
            recordType: 'knowledge',
            durability: 'lasting',
            sensitivity: 'family_shared',
          },
        }),
        signal(),
      ),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      details: { reason: 'file_needs_drive_record_type' },
    });
    expect(creates).toEqual([]);
    expect(store.audits).toEqual([]);
  });

  it.each([
    [
      'a type the bytes do not match',
      { file: { ...syntheticFiledPdf(), mimeType: 'image/png' as const } },
    ],
    [
      'a wrong checksum',
      { file: { ...syntheticFiledPdf(), sha256: 'a'.repeat(64) } },
    ],
    [
      'an unaccepted type',
      {
        file: {
          bytes: new TextEncoder().encode('Synthetic'),
          mimeType: 'application/pdf' as const,
          sha256: filedFileSha256(new TextEncoder().encode('Synthetic')),
        },
      },
    ],
    ['folders without a file', { file: undefined }],
    ['an empty folder path', { folderPath: [] }],
    ['a folder name with a control character', { folderPath: ['A\tB'] }],
    ['a note over 2,000 characters', { content: 'x'.repeat(2_001) }],
    [
      'a page placement',
      { placement: { brainRecordId: 'brn_notion_synthetic' as never } },
    ],
    [
      'a parent request',
      {
        semanticMetadata: {
          recordType: 'parent_request',
          durability: 'temporary',
          sensitivity: 'family_shared' as const,
        },
      },
    ],
  ])('refuses %s before opening state', async (_label, overrides) => {
    const { service, creates, store } = setup();
    const operator = brainReadPrincipal();
    const sent: Record<string, unknown> = {
      ...request(operator),
      ...overrides,
    };
    if ('file' in overrides && sent['file'] === undefined) delete sent['file'];

    const outcome = service.persistKnowledge(
      operator,
      context(operator),
      sent as unknown as PersistKnowledgeRequest,
      signal(),
    );
    await expect(outcome).rejects.toBeInstanceOf(DomainError);
    await expect(outcome).rejects.toMatchObject({ code: 'invalid_request' });
    expect(creates).toEqual([]);
    expect(store.audits).toEqual([]);
  });

  it('keeps Participant out of parent-only areas for files too', async () => {
    const { service, creates } = setup();
    const participant = brainReadPrincipal('family_participant');

    const response = await service.persistKnowledge(
      participant,
      context(participant),
      request(participant),
      signal(),
    );

    expect(response.state).toBe('failed');
    expect(creates).toEqual([]);
  });

  it('asks for a browser confirmation before filing a legal record', async () => {
    const { service, creates } = setup();
    const operator = brainReadPrincipal();

    const response = await service.persistKnowledge(
      operator,
      context(operator),
      request(operator, {
        semanticMetadata: {
          recordType: 'legal_record',
          durability: 'lasting',
          sensitivity: 'protected',
        },
      }),
      signal(),
    );

    // No elevation workflow is wired here: it fails closed, never writes.
    expect(response).toMatchObject({ state: 'failed' });
    expect(creates).toEqual([]);
  });
});
