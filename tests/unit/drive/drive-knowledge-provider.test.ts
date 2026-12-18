import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import {
  DRIVE_MAX_CONTENT_BYTES,
  DRIVE_MAX_PDF_BYTES,
  DriveClientFailure,
  type DriveFileSnapshot,
} from '../../../src/adapters/drive/drive-client.js';
import {
  DriveKnowledgeProvider,
  driveOperationHash,
} from '../../../src/adapters/drive/drive-knowledge-provider.js';
import type { DriveGovernedRoot } from '../../../src/adapters/drive/drive-root-guard.js';
import { driveProviderVersion } from '../../../src/adapters/drive/drive-record-mapper.js';
import { DomainError } from '../../../src/domain/errors.js';
import {
  operationId,
  providerRecordId,
} from '../../../src/domain/identifiers.js';
import { WorkerPdfTextReader } from '../../../src/adapters/drive/pdf-text.js';
import { SyntheticDriveClient } from '../../support/synthetic-drive-client.js';
import { syntheticPdf } from '../../support/synthetic-pdf.js';

const root: DriveGovernedRoot = {
  rootRef: 'drive://development/family-shared',
  folderId: 'folder-family-shared',
  sharedDriveId: 'shared-drive-development',
  displayPath: 'Family Shared',
  policy: {
    scope: 'family_shared',
    sensitivity: 'family_shared',
    protectedClass: 'none',
  },
};

const privateRoot: DriveGovernedRoot = {
  rootRef: 'drive://development/private',
  folderId: 'folder-private',
  sharedDriveId: 'shared-drive-development',
  displayPath: 'Private',
  policy: {
    scope: 'parent_and_stewardship',
    sensitivity: 'parent_and_stewardship',
    protectedClass: 'protected',
  },
};

const access = {
  brainScopes: ['family_shared'] as const,
  rootRefs: [root.rootRef],
};

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function folder(
  config: DriveGovernedRoot,
  parents: readonly string[] = [],
): DriveFileSnapshot {
  return {
    id: config.folderId,
    name: config.displayPath,
    mimeType: 'application/vnd.google-apps.folder',
    parents,
    ...(config.sharedDriveId === undefined
      ? {}
      : { sharedDriveId: config.sharedDriveId }),
    createdTime: '2042-01-01T00:00:00.000Z',
    modifiedTime: '2042-01-01T00:00:00.000Z',
    version: '1',
    trashed: false,
    appProperties: {},
  };
}

function record(
  id: string,
  mimeType: string,
  overrides: Partial<DriveFileSnapshot> = {},
): DriveFileSnapshot {
  return {
    id,
    name: `Synthetic ${id}`,
    mimeType,
    parents: [root.folderId],
    ...(root.sharedDriveId === undefined
      ? {}
      : { sharedDriveId: root.sharedDriveId }),
    createdTime: '2042-01-02T03:04:05.000Z',
    modifiedTime: '2042-01-03T04:05:06.000Z',
    version: '7',
    headRevisionId: 'revision-7',
    trashed: false,
    appProperties: {},
    ...overrides,
  };
}

/** driveProviderVersion of record(): head revision and modified time. */
const VERSION_7 = 'revision-7@2042-01-03T04:05:06.000Z';

function managedProperties(
  content: string,
  kind = 'create',
): Readonly<Record<string, string>> {
  return {
    sim_g_managed: '1',
    sim_g_operation: sha256('synthetic-previous-operation'),
    sim_g_operation_kind: kind,
    sim_g_root: sha256(root.rootRef),
    sim_g_content_sha256: sha256(content),
  };
}

function provider(
  files: ConstructorParameters<typeof SyntheticDriveClient>[0],
  options: ConstructorParameters<typeof SyntheticDriveClient>[1] = {},
) {
  const client = new SyntheticDriveClient(
    [{ metadata: folder(root) }, { metadata: folder(privateRoot) }, ...files],
    options,
  );
  return {
    client,
    provider: new DriveKnowledgeProvider(client, {
      roots: [root, privateRoot],
    }),
  };
}

function createRequest(id = 'op_drive_create_001') {
  return {
    operationId: operationId(id),
    access,
    title: 'Synthetic created notes',
    content: '# Synthetic content\n',
    contentType: 'text/markdown',
    canonicalLocation: {
      provider: 'drive' as const,
      containerRef: root.rootRef,
      displayPath: root.displayPath,
    },
    policy: root.policy,
  };
}

describe('DriveKnowledgeProvider retrieval', () => {
  it('searches every authorized descendant folder with bounded pagination', async () => {
    const nested = record(
      'folder-nested',
      'application/vnd.google-apps.folder',
      {
        parents: [root.folderId],
      },
    );
    const direct = record('file-direct', 'text/plain', {
      name: 'Synthetic Garden Direct',
    });
    const nestedMatch = record('file-nested', 'text/markdown', {
      name: 'Synthetic Garden Nested',
      parents: [nested.id],
    });
    const hidden = record('file-private', 'text/plain', {
      name: 'Synthetic Garden Private',
      parents: [privateRoot.folderId],
    });
    const built = provider(
      [
        { metadata: nested },
        { metadata: direct, content: 'garden direct' },
        { metadata: nestedMatch, content: 'garden nested' },
        { metadata: hidden, content: 'garden private' },
      ],
      { pageSizeCap: 1 },
    );

    const response = await built.provider.search(
      { query: 'garden', limit: 10, access },
      new AbortController().signal,
    );

    expect(response.completeness).toEqual({
      provider: 'drive',
      state: 'complete',
    });
    expect(
      response.records.map((entry) => entry.provenance.providerRecordId),
    ).toEqual([providerRecordId(direct.id), providerRecordId(nestedMatch.id)]);
    // One query per shared drive, not one per folder (Tester's retest,
    // 2026-12-06); the private root's hit is dropped by the root guard.
    expect(built.client.searchCalls).toEqual([]);
    expect(built.client.folderListCalls).toEqual([]);
    // pageSizeCap 1: three pages of the same drive-wide query.
    expect(
      new Set(built.client.driveSearchCalls.map((call) => call.sharedDriveId)),
    ).toEqual(new Set([root.sharedDriveId]));
    expect(built.client.driveSearchCalls).toHaveLength(3);
  });

  it('finds the files directly in a folder whose name matches, not its subfolders (owner, 2026-12-14)', async () => {
    const folder = record(
      'folder-tests',
      'application/vnd.google-apps.folder',
      {
        name: 'Synthetic test files',
      },
    );
    const sub = record('folder-sub', 'application/vnd.google-apps.folder', {
      name: 'Synthetic older',
      parents: [folder.id],
    });
    const inside = record('file-inside', 'application/pdf', {
      name: 'Synthetic Scan.pdf',
      parents: [folder.id],
    });
    const deeper = record('file-deeper', 'text/plain', {
      name: 'Synthetic deeper note',
      parents: [sub.id],
    });
    const built = provider([
      { metadata: folder },
      { metadata: sub },
      { metadata: inside, content: 'unrelated words' },
      { metadata: deeper, content: 'unrelated words' },
    ]);

    const response = await built.provider.search(
      { query: 'test files', limit: 10, access },
      new AbortController().signal,
    );

    expect(
      response.records.map((entry) => entry.provenance.providerRecordId),
    ).toEqual([providerRecordId(inside.id)]);
    expect(response.records[0]?.canonicalLocation.displayPath).toBe(
      'Family Shared / Synthetic test files / Synthetic Scan.pdf',
    );
    expect(built.client.folderSearchCalls).toHaveLength(1);
  });

  it('does not list folder contents once the file matches fill the limit', async () => {
    const folder = record(
      'folder-garden',
      'application/vnd.google-apps.folder',
      {
        name: 'Synthetic garden',
      },
    );
    const match = record('file-match', 'text/plain', {
      name: 'Synthetic garden plan',
    });
    const built = provider([
      { metadata: folder },
      { metadata: match, content: 'garden' },
    ]);

    await built.provider.search(
      { query: 'garden', limit: 1, access },
      new AbortController().signal,
    );

    expect(built.client.folderSearchCalls).toEqual([]);
  });

  it('shows the folders between the root and the file in search and fetch (household finance check, 2026-12-13)', async () => {
    const outer = record('folder-outer', 'application/vnd.google-apps.folder', {
      name: 'Synthetic Records',
    });
    const inner = record('folder-inner', 'application/vnd.google-apps.folder', {
      name: 'Synthetic Receipts',
      parents: [outer.id],
    });
    const deep = record('file-deep', 'text/plain', {
      name: 'Synthetic Garden Receipt',
      parents: [inner.id],
    });
    const direct = record('file-direct', 'text/plain', {
      name: 'Synthetic Garden Direct',
    });
    const built = provider([
      { metadata: outer },
      { metadata: inner },
      { metadata: deep, content: 'garden receipt' },
      { metadata: direct, content: 'garden direct' },
    ]);

    const response = await built.provider.search(
      { query: 'garden', limit: 10, access },
      new AbortController().signal,
    );
    const paths = new Map(
      response.records.map((entry) => [
        entry.provenance.providerRecordId,
        entry.canonicalLocation,
      ]),
    );
    expect(paths.get(providerRecordId(deep.id))).toEqual({
      provider: 'drive',
      containerRef: root.rootRef,
      displayPath:
        'Family Shared / Synthetic Records / Synthetic Receipts / Synthetic Garden Receipt',
    });
    expect(paths.get(providerRecordId(direct.id))?.displayPath).toBe(
      'Family Shared / Synthetic Garden Direct',
    );

    const fetched = await built.provider.fetch(
      { providerRecordId: providerRecordId(deep.id), access },
      new AbortController().signal,
    );
    expect(fetched.canonicalLocation).toEqual(
      paths.get(providerRecordId(deep.id)),
    );
  });

  it.each([
    ['text/plain', 'Synthetic plain text', 'text/plain'],
    ['text/markdown', '# Synthetic markdown', 'text/markdown'],
    ['application/json', '{"synthetic":true}', 'application/json'],
  ])(
    'fetches bounded UTF-8 %s files',
    async (mimeType, content, expectedType) => {
      const target = record(`file-${mimeType}`, mimeType, {
        size: String(new TextEncoder().encode(content).byteLength),
      });
      const built = provider([{ metadata: target, content }]);

      await expect(
        built.provider.fetch(
          { providerRecordId: providerRecordId(target.id), access },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ content, contentType: expectedType });
      expect(built.client.downloadCalls).toEqual([target.id]);
    },
  );

  it('exports Google Docs as bounded plain text', async () => {
    const target = record('google-doc', 'application/vnd.google-apps.document');
    const built = provider([
      { metadata: target, exportedContent: 'Synthetic exported document' },
    ]);

    await expect(
      built.provider.fetch(
        { providerRecordId: providerRecordId(target.id), access },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      content: 'Synthetic exported document',
      contentType: 'text/plain',
    });
    expect(built.client.exportCalls).toEqual([target.id]);
    expect(built.client.downloadCalls).toEqual([]);
  });

  it.each(['application/pdf', 'image/png', 'application/octet-stream'])(
    'returns the details of an unreadable %s file without its body',
    async (mimeType) => {
      const target = record(`unsupported-${mimeType}`, mimeType, {
        webViewLink: 'https://drive.google.com/file/d/synthetic/view',
      });
      const built = provider([{ metadata: target, content: 'not returned' }]);

      const fetched = await built.provider.fetch(
        { providerRecordId: providerRecordId(target.id), access },
        new AbortController().signal,
      );
      expect(fetched).toMatchObject({
        title: target.name,
        content: '',
        contentType: mimeType,
        fileType: mimeType,
        readable: false,
        bodyUnavailable: {
          reason: 'file_type_not_readable',
          link: 'https://drive.google.com/file/d/synthetic/view',
        },
      });
      expect(built.client.downloadCalls).toEqual([]);
    },
  );

  it('never passes on a link that is not a Google https link', async () => {
    const target = record('unsupported-link', 'image/png', {
      webViewLink: 'http://example.invalid/synthetic',
    });
    const built = provider([{ metadata: target }]);

    const fetched = await built.provider.fetch(
      { providerRecordId: providerRecordId(target.id), access },
      new AbortController().signal,
    );
    expect(fetched.bodyUnavailable).toEqual({
      reason: 'file_type_not_readable',
    });
  });

  it('labels search hits with their file type and whether SIM-G reads them', async () => {
    const doc = record('search-doc', 'application/vnd.google-apps.document', {
      name: 'Synthetic Garden Doc',
    });
    const image = record('search-image', 'image/png', {
      name: 'Synthetic Garden Photo',
    });
    const built = provider([{ metadata: doc }, { metadata: image }]);

    const response = await built.provider.search(
      { query: 'garden', limit: 10, access },
      new AbortController().signal,
    );
    expect(
      response.records.map((entry) => [entry.fileType, entry.readable]),
    ).toEqual([
      ['application/vnd.google-apps.document', true],
      ['image/png', false],
    ]);
  });

  it('returns oversized files without a body and rejects invalid UTF-8 before returning partial data', async () => {
    const tooLarge = record('too-large', 'text/plain', {
      size: String(DRIVE_MAX_CONTENT_BYTES + 1),
    });
    const invalid = record('invalid-utf8', 'text/plain', { size: '1' });
    const built = provider([
      { metadata: tooLarge, content: 'small synthetic fixture' },
      { metadata: invalid, content: new Uint8Array([0xff]) },
    ]);

    await expect(
      built.provider.fetch(
        { providerRecordId: providerRecordId(tooLarge.id), access },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      content: '',
      readable: false,
      bodyUnavailable: { reason: 'file_too_large' },
    });
    await expect(
      built.provider.fetch(
        { providerRecordId: providerRecordId(invalid.id), access },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: 'provider_unavailable',
      details: { reason: 'drive_content_invalid_utf8' },
    });
    expect(built.client.downloadCalls).toEqual([invalid.id]);
  });
});

describe('DriveKnowledgeProvider mutations', () => {
  it('creates only routed Markdown with private bounded operation metadata', async () => {
    const built = provider([]);
    const request = createRequest();
    const result = await built.provider.create(
      request,
      new AbortController().signal,
    );

    expect(result).toMatchObject({
      outcome: 'completed',
      record: {
        provider: 'drive',
        canonicalLocation: {
          provider: 'drive',
          containerRef: root.rootRef,
        },
        integrityHash: sha256(request.content),
      },
    });
    expect(built.client.createCalls).toHaveLength(1);
    expect(built.client.createCalls[0]).toMatchObject({
      parentId: root.folderId,
      name: request.title,
      content: request.content,
      appProperties: {
        sim_g_managed: '1',
        sim_g_operation: driveOperationHash(request.operationId),
        sim_g_operation_kind: 'create',
        sim_g_root: sha256(root.rootRef),
        sim_g_content_sha256: sha256(request.content),
      },
    });
  });

  it('rejects non-Markdown create and mismatched routed policy/container', async () => {
    for (const request of [
      { ...createRequest('op_bad_type'), contentType: 'text/plain' },
      {
        ...createRequest('op_bad_root'),
        canonicalLocation: {
          provider: 'drive' as const,
          containerRef: privateRoot.rootRef,
        },
      },
      {
        ...createRequest('op_bad_policy'),
        policy: privateRoot.policy,
      },
    ]) {
      const built = provider([]);
      await expect(
        built.provider.create(request, new AbortController().signal),
      ).rejects.toMatchObject({
        code: 'invalid_request',
        details: { reason: 'invalid_routed_create' },
      });
      expect(built.client.createCalls).toEqual([]);
    }
  });

  it('revalidates the destination root immediately before create dispatch', async () => {
    const built = provider([], {
      onOperationList(count, client) {
        if (count === 1) {
          client.replaceFile({ ...folder(root), trashed: true, version: '2' });
        }
      },
    });

    await expect(
      built.provider.create(
        createRequest('op_create_root_race'),
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'provider_unavailable' });
    expect(built.client.createCalls).toEqual([]);
  });

  it.each([
    ['application/vnd.google-apps.document', true],
    ['application/json', true],
    ['text/plain', false],
    ['text/markdown', false],
  ])(
    'allows mutation only for gateway-managed text files (%s, unmanaged=%s)',
    async (mimeType, unmanaged) => {
      const content = 'Synthetic original content.';
      const target = record(
        `mutation-${mimeType}-${String(unmanaged)}`,
        mimeType,
        {
          size: String(content.length),
          appProperties: unmanaged ? {} : managedProperties(content),
        },
      );
      const built = provider([{ metadata: target, content }]);
      const run = built.provider.update(
        {
          operationId: operationId(
            `op_update_${mimeType}_${String(unmanaged)}`,
          ),
          access,
          providerRecordId: providerRecordId(target.id),
          expectedProviderVersion: VERSION_7,
          mutation: {
            mode: 'replace',
            replacement: { content: 'Synthetic replacement.' },
          },
        },
        new AbortController().signal,
      );

      if (
        !unmanaged &&
        (mimeType === 'text/plain' || mimeType === 'text/markdown')
      ) {
        await expect(run).resolves.toMatchObject({ outcome: 'completed' });
        expect(built.client.updateCalls).toHaveLength(1);
      } else {
        // A text file without markers can be adopted (reconciliation); a
        // file of another type never can, so it fails with its own reason.
        await expect(run).rejects.toMatchObject({
          code: 'provider_capability_unsupported',
          details: {
            reason:
              mimeType === 'text/plain' || mimeType === 'text/markdown'
                ? 'drive_record_not_mutable'
                : 'drive_mime_type_not_mutable',
          },
        });
        expect(built.client.updateCalls).toEqual([]);
      }
    },
  );

  it('verifies live content integrity before mutation', async () => {
    const trusted = 'Synthetic trusted body.';
    const target = record('integrity-target', 'text/markdown', {
      size: String(trusted.length),
      appProperties: managedProperties(trusted),
    });
    const built = provider([{ metadata: target, content: 'Tampered body.' }]);

    await expect(
      built.provider.append(
        {
          operationId: operationId('op_integrity_append'),
          access,
          providerRecordId: providerRecordId(target.id),
          expectedProviderVersion: VERSION_7,
          content: '\nSynthetic append.',
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: 'provider_unavailable',
      details: { reason: 'drive_integrity_mismatch' },
    });
    expect(built.client.updateCalls).toEqual([]);
  });

  it('refuses stale_version when the body differs from what the client read (SR-5)', async () => {
    const content = 'Synthetic original body.';
    const target = record('read-target', 'text/markdown', {
      size: String(content.length),
      appProperties: managedProperties(content),
    });
    const built = provider([{ metadata: target, content }]);
    await expect(
      built.provider.append(
        {
          operationId: operationId('op_read_append'),
          access,
          providerRecordId: providerRecordId(target.id),
          expectedProviderVersion: VERSION_7,
          content: '\nSynthetic append.',
          integrity: {
            contentHash: createHash('sha256')
              .update('A body read earlier.', 'utf8')
              .digest('hex'),
            fullRead: true,
          },
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: 'idempotency_conflict',
      details: { reason: 'stale_version' },
    });
    expect(built.client.updateCalls).toEqual([]);
  });

  it('rejects undefined or unknown patch fields without a metadata-only write', async () => {
    const content = 'Synthetic original body.';
    const target = record('invalid-patch-target', 'text/markdown', {
      size: String(content.length),
      appProperties: managedProperties(content),
    });

    for (const patch of [
      { title: undefined },
      { content: undefined },
      { unknown: 'Synthetic value' },
    ]) {
      const built = provider([{ metadata: target, content }]);
      await expect(
        built.provider.update(
          {
            operationId: operationId(
              `op_invalid_patch_${Object.keys(patch)[0] ?? 'empty'}`,
            ),
            access,
            providerRecordId: providerRecordId(target.id),
            expectedProviderVersion: VERSION_7,
            mutation: { mode: 'patch', patch },
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({
        code: 'invalid_request',
        details: { reason: 'invalid_routed_update' },
      });
      expect(built.client.updateCalls).toEqual([]);
    }
  });

  it('revalidates ancestry and version immediately before dispatch', async () => {
    const content = 'Synthetic original body.';
    const target = record('moving-target', 'text/markdown', {
      size: String(content.length),
      appProperties: managedProperties(content),
    });
    const built = provider([{ metadata: target, content }], {
      onGet(fileId, count, client) {
        if (fileId === target.id && count === 2) {
          client.replaceFile(
            { ...target, parents: ['unregistered-folder'], version: '8' },
            content,
          );
        }
      },
    });

    await expect(
      built.provider.update(
        {
          operationId: operationId('op_target_moved'),
          access,
          providerRecordId: providerRecordId(target.id),
          expectedProviderVersion: VERSION_7,
          mutation: {
            mode: 'patch',
            patch: { title: 'Should not be written' },
          },
        },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({ code: 'not_found' });
    expect(built.client.getCalls.filter((id) => id === target.id)).toHaveLength(
      2,
    );
    expect(built.client.updateCalls).toEqual([]);
  });

  it("derives the version from the content revision and modified time, not Drive's internal counter", () => {
    const file = record('versioned-target', 'text/markdown');
    expect(driveProviderVersion(file)).toBe(VERSION_7);
    expect(driveProviderVersion({ ...file, version: '8' })).toBe(VERSION_7);
    expect(
      driveProviderVersion({ ...file, headRevisionId: 'revision-8' }),
    ).not.toBe(VERSION_7);
    expect(
      driveProviderVersion({
        ...file,
        modifiedTime: '2042-01-03T04:05:07.000Z',
      }),
    ).not.toBe(VERSION_7);
    const { headRevisionId: _omitted, ...withoutRevision } = file;
    expect(driveProviderVersion(withoutRevision)).toBe(
      '2042-01-03T04:05:06.000Z',
    );
  });

  // Drive bumps `version` for server changes no user makes, shortly after a write.
  it.each([1, 2])(
    'ignores a version-only bump at get %i, which Drive makes after its own writes',
    async (bumpAt) => {
      const content = 'Synthetic original body.';
      const target = record(
        `settling-target-${String(bumpAt)}`,
        'text/markdown',
        {
          size: String(content.length),
          appProperties: managedProperties(content),
        },
      );
      const built = provider([{ metadata: target, content }], {
        onGet(fileId, count, client) {
          if (fileId === target.id && count === bumpAt) {
            client.replaceFile({ ...target, version: '8' }, content);
          }
        },
      });

      await expect(
        built.provider.append(
          {
            operationId: operationId(`op_version_settle_${String(bumpAt)}`),
            access,
            providerRecordId: providerRecordId(target.id),
            expectedProviderVersion: VERSION_7,
            content: '\nSynthetic append.',
          },
          new AbortController().signal,
        ),
      ).resolves.toMatchObject({ outcome: 'completed' });
      expect(built.client.updateCalls).toHaveLength(1);
    },
  );

  it.each([
    ['a new content revision', { version: '8', headRevisionId: 'revision-8' }],
    [
      'a metadata edit by someone else',
      { version: '8', modifiedTime: '2042-01-03T04:05:07.000Z' },
    ],
  ] as const)(
    'rejects %s during the final pre-write refresh',
    async (_label, change) => {
      const content = 'Synthetic original body.';
      const target = record('racing-target', 'text/markdown', {
        size: String(content.length),
        appProperties: managedProperties(content),
      });
      const built = provider([{ metadata: target, content }], {
        onGet(fileId, count, client) {
          if (fileId === target.id && count === 2) {
            client.replaceFile({ ...target, ...change }, content);
          }
        },
      });

      await expect(
        built.provider.append(
          {
            operationId: operationId('op_version_race'),
            access,
            providerRecordId: providerRecordId(target.id),
            expectedProviderVersion: VERSION_7,
            content: '\nSynthetic append.',
          },
          new AbortController().signal,
        ),
      ).rejects.toMatchObject({
        code: 'idempotency_conflict',
        details: { reason: 'provider_version_mismatch' },
      });
      expect(built.client.updateCalls).toEqual([]);
    },
  );

  it('uses recoverable trash and reconciles only the exact operation marker', async () => {
    const content = 'Synthetic trashable body.';
    const target = record('trash-target', 'text/markdown', {
      size: String(content.length),
      appProperties: managedProperties(content),
    });
    const built = provider([{ metadata: target, content }]);
    const id = operationId('op_drive_trash_001');

    const result = await built.provider.trash(
      {
        operationId: id,
        access,
        providerRecordId: providerRecordId(target.id),
        expectedProviderVersion: VERSION_7,
      },
      new AbortController().signal,
    );
    expect(result).toMatchObject({ outcome: 'completed' });
    expect(built.client.trashCalls).toHaveLength(1);
    expect(built.client.file(target.id)?.trashed).toBe(true);

    await expect(
      built.provider.reconcile(
        {
          operationId: id,
          operation: 'trash',
          access,
          providerRecordId: providerRecordId(target.id),
          reconciliationKey: `drive-op-${driveOperationHash(id)}`,
        },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ outcome: 'completed' });
    await expect(
      built.provider.reconcile(
        {
          operationId: id,
          operation: 'trash',
          access,
          providerRecordId: providerRecordId(target.id),
          reconciliationKey: 'drive-op-wrong',
        },
        new AbortController().signal,
      ),
    ).resolves.toEqual({ outcome: 'inconclusive' });
  });

  it('turns an ambiguous provider write into outcome_unknown without retrying', async () => {
    const id = operationId('op_drive_unknown_create_001');
    const built = provider([], {
      unknownOperationHashes: [driveOperationHash(id)],
    });

    await expect(
      built.provider.create(createRequest(id), new AbortController().signal),
    ).resolves.toEqual({
      outcome: 'unknown',
      reconciliationKey: `drive-op-${driveOperationHash(id)}`,
    });
    expect(built.client.createCalls).toHaveLength(1);
  });
});

describe('Drive reconciliation scan and adoption (2026-11-10 design)', () => {
  const findingId = 'rcf_' + 'd'.repeat(22);
  const body = '# Synthetic drive note\n';

  it('lists every governed root as writable', () => {
    expect(provider([]).provider.reconciliationRoots()).toEqual([
      root.rootRef,
      privateRoot.rootRef,
    ]);
  });

  it('classifies text files by their markers and never returns content', async () => {
    const { provider: drive } = provider([
      {
        metadata: record('drive-consistent', 'text/markdown', {
          appProperties: managedProperties(body),
        }),
        content: body,
      },
      { metadata: record('drive-unmanaged', 'text/markdown'), content: body },
      {
        metadata: record('drive-drifted', 'text/plain', {
          appProperties: managedProperties('# Older body\n'),
        }),
        content: body,
      },
      { metadata: record('drive-image', 'image/png'), content: 'png' },
    ]);
    const page = await drive.scanForReconciliation(
      { rootRef: root.rootRef, maxRecords: 50 },
      AbortSignal.timeout(1_000),
    );
    expect(page.complete).toBe(true);
    expect(
      page.candidates.map((candidate) => [
        candidate.providerRecordId,
        candidate.integrity,
      ]),
    ).toEqual([
      ['drive-consistent', 'consistent'],
      ['drive-drifted', 'drifted'],
      ['drive-unmanaged', 'unmanaged'],
    ]);
    expect(page.candidates[0]).toEqual({
      providerRecordId: providerRecordId('drive-consistent'),
      rootRef: root.rootRef,
      providerVersion: VERSION_7,
      editedAt: new Date('2042-01-03T04:05:06.000Z'),
      integrity: 'consistent',
      contentHash: sha256(body),
    });
    expect(JSON.stringify(page)).not.toContain('Synthetic drive note');
  });

  it('asks only for files modified since the watermark', async () => {
    const { client, provider: drive } = provider([
      { metadata: record('drive-unmanaged', 'text/markdown'), content: body },
    ]);
    const since = new Date('2042-01-04T00:00:00.000Z');
    const page = await drive.scanForReconciliation(
      { rootRef: root.rootRef, editedSince: since, maxRecords: 50 },
      AbortSignal.timeout(1_000),
    );
    expect(page.candidates).toEqual([]);
    expect(client.fileListCalls[0]).toMatchObject({
      parentId: root.folderId,
      modifiedSince: since.toISOString(),
    });
  });

  it('reports an incomplete scan past the record budget', async () => {
    const { provider: drive } = provider([
      { metadata: record('drive-a', 'text/markdown'), content: body },
      { metadata: record('drive-b', 'text/markdown'), content: body },
    ]);
    const page = await drive.scanForReconciliation(
      { rootRef: root.rootRef, maxRecords: 1 },
      AbortSignal.timeout(1_000),
    );
    expect(page).toMatchObject({ complete: false });
    expect(page.candidates).toHaveLength(1);
  });

  it('refuses an unknown root', async () => {
    await expect(
      provider([]).provider.scanForReconciliation(
        { rootRef: 'drive://development/elsewhere', maxRecords: 5 },
        AbortSignal.timeout(1_000),
      ),
    ).rejects.toMatchObject({ code: 'invalid_request' });
  });

  it('adopts by writing the markers for the current body only', async () => {
    const { client, provider: drive } = provider([
      {
        metadata: record('drive-unmanaged', 'text/markdown', {
          appProperties: { unrelated: 'kept' },
        }),
        content: body,
      },
    ]);
    const result = await drive.adoptRecord(
      {
        findingId,
        providerRecordId: providerRecordId('drive-unmanaged'),
        expectedProviderVersion: VERSION_7,
        expectedContentHash: sha256(body),
      },
      AbortSignal.timeout(1_000),
    );
    expect(result).toEqual({
      outcome: 'adopted',
      providerVersion: 'revision-8@2042-01-04T05:06:08.000Z',
      contentHash: sha256(body),
    });
    expect(client.updateCalls).toEqual([
      {
        fileId: 'drive-unmanaged',
        mimeType: 'text/markdown',
        appProperties: {
          unrelated: 'kept',
          sim_g_managed: '1',
          sim_g_operation: sha256(`adopt:${findingId}`),
          sim_g_operation_kind: 'adopt',
          sim_g_root: sha256(root.rootRef),
          sim_g_content_sha256: sha256(body),
        },
      },
    ]);
    // The adopted file is now writable through the gateway.
    await expect(
      drive.append(
        {
          operationId: operationId('op_drive_after_adopt'),
          access,
          providerRecordId: providerRecordId('drive-unmanaged'),
          expectedProviderVersion: 'revision-8@2042-01-04T05:06:08.000Z',
          content: 'Synthetic appended line.\n',
        },
        AbortSignal.timeout(1_000),
      ),
    ).resolves.toMatchObject({ outcome: 'completed' });
  });

  it('writes nothing when the file changed, or cannot carry markers', async () => {
    const { client, provider: drive } = provider([
      { metadata: record('drive-unmanaged', 'text/markdown'), content: body },
      { metadata: record('drive-image', 'image/png'), content: 'png' },
    ]);
    const adopt = (id: string, version: string, contentHash?: string) =>
      drive.adoptRecord(
        {
          findingId,
          providerRecordId: providerRecordId(id),
          expectedProviderVersion: version,
          ...(contentHash === undefined
            ? {}
            : { expectedContentHash: contentHash }),
        },
        AbortSignal.timeout(1_000),
      );
    expect(
      await adopt('drive-unmanaged', 'revision-6@2042-01-02T00:00:00.000Z'),
    ).toEqual({
      outcome: 'changed',
    });
    expect(
      await adopt('drive-unmanaged', VERSION_7, sha256('another body')),
    ).toEqual({
      outcome: 'changed',
    });
    expect(await adopt('drive-image', VERSION_7)).toEqual({
      outcome: 'not_adoptable',
    });
    expect(await adopt('drive-missing', VERSION_7)).toEqual({
      outcome: 'not_found',
    });
    expect(client.updateCalls).toEqual([]);
  });
});

describe('Drive writability inspection (fix round item 2)', () => {
  const body = '# Synthetic inspected note\n';

  it('accepts creates into its governed roots only', () => {
    const { provider: drive } = provider([]);
    expect(drive.acceptsCreate(root.rootRef)).toBe(true);
    expect(drive.acceptsCreate('drive://development/elsewhere')).toBe(false);
  });

  it('classifies text files, and calls other types not writable', async () => {
    const { provider: drive } = provider([
      {
        metadata: record('drive-managed', 'text/markdown', {
          appProperties: managedProperties(body),
        }),
        content: body,
      },
      { metadata: record('drive-seeded', 'text/markdown'), content: body },
      { metadata: record('drive-sheet', 'application/json'), content: '{}' },
    ]);
    const signal = AbortSignal.timeout(1_000);
    expect(
      await drive.inspectRecord(providerRecordId('drive-managed'), signal),
    ).toEqual({
      integrity: 'consistent',
      providerVersion: VERSION_7,
      contentHash: sha256(body),
    });
    expect(
      await drive.inspectRecord(providerRecordId('drive-seeded'), signal),
    ).toMatchObject({ integrity: 'unmanaged', providerVersion: VERSION_7 });
    expect(
      await drive.inspectRecord(providerRecordId('drive-sheet'), signal),
    ).toEqual({ integrity: 'not_writable' });
    expect(
      await drive.inspectRecord(providerRecordId('drive-missing'), signal),
    ).toEqual({ integrity: 'not_found' });
  });
});

describe('Drive finding readout (owner request 2026-11-18)', () => {
  const body = '# Synthetic described note\n';
  const signal = () => AbortSignal.timeout(1_000);

  it('describes the file by its metadata, never its body', async () => {
    const { client, provider: drive } = provider([
      {
        metadata: record('drive-managed', 'text/markdown', {
          name: 'Synthetic packing list',
          appProperties: managedProperties(body, 'update'),
          webViewLink: 'https://docs.google.com/document/d/drive-managed/edit',
          lastModifyingUserName: 'Synthetic Parent',
        }),
        content: body,
      },
    ]);
    const description = await drive.describeForReconciliation(
      providerRecordId('drive-managed'),
      signal(),
    );
    expect(description).toEqual({
      state: 'present',
      brainRecordId: `brn_drive_${sha256('drive-managed').slice(0, 32)}`,
      title: 'Synthetic packing list',
      link: 'https://docs.google.com/document/d/drive-managed/edit',
      canonicalLocation: {
        provider: 'drive',
        containerRef: root.rootRef,
        displayPath: 'Family Shared / Synthetic packing list',
      },
      createdAt: new Date('2042-01-02T03:04:05.000Z'),
      lastEditedAt: new Date('2042-01-03T04:05:06.000Z'),
      lastEditedBy: 'Synthetic Parent',
      gatewayMarker: { kind: 'update' },
    });
    expect(client.downloadCalls).toEqual([]);
  });

  it('leaves out the marker of an unmanaged file and a link outside Google', async () => {
    const { provider: drive } = provider([
      {
        metadata: record('drive-seeded', 'text/markdown', {
          webViewLink: 'http://example.invalid/drive-seeded',
        }),
        content: body,
      },
    ]);
    const description = await drive.describeForReconciliation(
      providerRecordId('drive-seeded'),
      signal(),
    );
    expect(description).toMatchObject({ state: 'present' });
    expect(description).not.toHaveProperty('gatewayMarker');
    expect(description).not.toHaveProperty('link');
    expect(description).not.toHaveProperty('lastEditedBy');
  });

  it('calls a trashed, missing or ungoverned file missing', async () => {
    const { provider: drive } = provider([
      {
        metadata: record('drive-trashed', 'text/markdown', { trashed: true }),
        content: body,
      },
      {
        metadata: record('drive-elsewhere', 'text/markdown', {
          parents: ['folder-unregistered'],
        }),
        content: body,
      },
    ]);
    for (const id of ['drive-trashed', 'drive-missing', 'drive-elsewhere']) {
      expect(
        await drive.describeForReconciliation(providerRecordId(id), signal()),
      ).toEqual({ state: 'missing' });
    }
  });
});

describe('Drive personal folders (security review SR-11 T-26, SR-24 T-37)', () => {
  const signal = () => new AbortController().signal;
  const stewardRoot: DriveGovernedRoot = {
    rootRef: 'drive.personal:steward',
    folderId: 'folder-steward',
    ...(root.sharedDriveId === undefined
      ? {}
      : { sharedDriveId: root.sharedDriveId }),
    displayPath: 'Family Shared / Steward',
    policy: {
      scope: 'personal',
      sensitivity: 'restricted',
      protectedClass: 'none',
    },
  };
  const stewardFile = record('drive-steward-note', 'text/markdown', {
    name: 'Synthetic private journal',
    parents: [stewardRoot.folderId],
  });
  function personalProvider() {
    const client = new SyntheticDriveClient([
      { metadata: folder(root) },
      // Steward's folder sits inside the Family Shared folder.
      { metadata: folder(stewardRoot, [root.folderId]) },
      { metadata: stewardFile, content: 'Synthetic private journal text' },
      {
        metadata: record('drive-family-note', 'text/markdown', {
          name: 'Synthetic private journal shared copy',
        }),
        content: 'Synthetic family text',
      },
    ]);
    return new DriveKnowledgeProvider(client, {
      roots: [root, stewardRoot],
      reconciledRootRefs: [root.rootRef],
    });
  }

  it('never reconciles a personal folder or describes its records to the operator (T-26)', async () => {
    const drive = personalProvider();
    expect(drive.reconciliationRoots()).toEqual([root.rootRef]);
    await expect(
      drive.scanForReconciliation(
        { rootRef: stewardRoot.rootRef, maxRecords: 10 },
        signal(),
      ),
    ).rejects.toBeDefined();
    const description = await drive.describeForReconciliation(
      providerRecordId('drive-steward-note'),
      signal(),
    );
    expect(description).toEqual({ state: 'missing' });
    expect(JSON.stringify(description)).not.toContain('journal');
  });

  it('never returns a file under a nested personal folder to a Family Shared search (T-37)', async () => {
    const drive = personalProvider();
    const response = await drive.search(
      {
        query: 'journal',
        limit: 10,
        access: { brainScopes: ['family_shared'], rootRefs: [root.rootRef] },
      },
      signal(),
    );
    expect(
      response.records.map((found) => found.provenance.providerRecordId),
    ).toEqual(['drive-family-note']);
  });

  it('returns the personal file only through its own root', async () => {
    const drive = personalProvider();
    const response = await drive.search(
      {
        query: 'journal',
        limit: 10,
        access: { brainScopes: ['personal'], rootRefs: [stewardRoot.rootRef] },
      },
      signal(),
    );
    expect(
      response.records.map((found) => found.canonicalLocation.containerRef),
    ).toEqual(['drive.personal:steward']);
  });
});

describe('Drive search when a shared drive refuses a drive-wide query (Tester QA, 2026-12-08)', () => {
  const otherRoot: DriveGovernedRoot = {
    rootRef: 'drive://development/other',
    folderId: 'folder-other',
    sharedDriveId: 'shared-drive-other',
    displayPath: 'Other',
    policy: {
      scope: 'family_shared',
      sensitivity: 'family_shared',
      protectedClass: 'none',
    },
  };
  const bothAccess = {
    brainScopes: ['family_shared'] as const,
    rootRefs: [root.rootRef, otherRoot.rootRef],
  };

  it('walks the folders of the refused drive and still searches the other drive', async () => {
    const refusedHit = record('file-refused-drive', 'text/plain', {
      name: 'Synthetic Lantern Notes',
    });
    const otherHit = record('file-other-drive', 'text/plain', {
      name: 'Synthetic Lantern Plan',
      parents: [otherRoot.folderId],
      sharedDriveId: 'shared-drive-other',
    });
    const client = new SyntheticDriveClient(
      [
        { metadata: folder(root) },
        { metadata: folder(otherRoot) },
        { metadata: refusedHit },
        { metadata: otherHit },
      ],
      { refusedDriveSearches: [root.sharedDriveId ?? ''] },
    );
    const drive = new DriveKnowledgeProvider(client, {
      roots: [root, otherRoot],
    });

    const response = await drive.search(
      { query: 'lantern', limit: 10, access: bothAccess },
      new AbortController().signal,
    );

    expect(response.completeness).toEqual({
      provider: 'drive',
      state: 'complete',
    });
    expect(
      new Set(
        response.records.map((entry) => entry.provenance.providerRecordId),
      ),
    ).toEqual(
      new Set([providerRecordId(refusedHit.id), providerRecordId(otherHit.id)]),
    );
    // Only the refused drive's root is walked.
    expect(client.searchCalls.map((call) => call.parentId)).toEqual([
      root.folderId,
    ]);
  });

  it("reports Google's refusal as the upstream reason when the fallback also fails", async () => {
    const client = new SyntheticDriveClient([{ metadata: folder(root) }], {
      refusedDriveSearches: [root.sharedDriveId ?? ''],
      onGet: () => {
        throw new DriveClientFailure('unavailable', 'unauthorized');
      },
    });
    const drive = new DriveKnowledgeProvider(client, { roots: [root] });

    const failure = await drive
      .search(
        { query: 'lantern', limit: 10, access },
        new AbortController().signal,
      )
      .then(
        () => undefined,
        (error: unknown) => error,
      );

    expect(failure).toBeInstanceOf(DomainError);
    expect((failure as DomainError).details).toMatchObject({
      reason: 'drive_request_failed',
      upstream: 'refused',
    });
  });
});

describe('DriveKnowledgeProvider PDF text', () => {
  const pdfText = new WorkerPdfTextReader();
  const link = 'https://drive.google.com/file/d/synthetic-pdf/view';

  function pdfProvider(bytes: Uint8Array, overrides = {}) {
    const target = record('file-pdf', 'application/pdf', {
      name: 'Synthetic policy.pdf',
      size: String(bytes.byteLength),
      sha256Checksum: createHash('sha256').update(bytes).digest('hex'),
      webViewLink: link,
      ...overrides,
    });
    const client = new SyntheticDriveClient(
      [{ metadata: folder(root) }, { metadata: target, content: bytes }],
      {},
    );
    return {
      client,
      target,
      provider: new DriveKnowledgeProvider(client, { roots: [root], pdfText }),
    };
  }

  it('reads a text PDF as markdown, one heading per page', async () => {
    const built = pdfProvider(
      syntheticPdf([['Fictional premium: 42'], ['Fictional coverage']]),
    );
    const fetched = await built.provider.fetch(
      { providerRecordId: providerRecordId(built.target.id), access },
      new AbortController().signal,
    );
    expect(fetched).toMatchObject({
      content:
        '# Page 1\n\nFictional premium: 42\n\n# Page 2\n\nFictional coverage\n',
      contentType: 'text/markdown',
      fileType: 'application/pdf',
      readable: true,
    });
    expect(fetched.bodyUnavailable).toBeUndefined();
    expect(built.client.downloadCalls).toEqual([built.target.id]);
  }, 20_000);

  it('returns a scanned PDF as details and link, saying it has no text', async () => {
    const built = pdfProvider(syntheticPdf([null]));
    await expect(
      built.provider.fetch(
        { providerRecordId: providerRecordId(built.target.id), access },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({
      content: '',
      readable: false,
      bodyUnavailable: { reason: 'no_text_layer', link },
    });
  }, 20_000);

  it('never parses bytes that do not match Drive checksum', async () => {
    const built = pdfProvider(syntheticPdf([['Fictional page']]), {
      sha256Checksum: 'a'.repeat(64),
    });
    await expect(
      built.provider.fetch(
        { providerRecordId: providerRecordId(built.target.id), access },
        new AbortController().signal,
      ),
    ).rejects.toMatchObject({
      code: 'provider_unavailable',
      details: { reason: 'drive_integrity_mismatch' },
    });
  });

  it('reads a PDF larger than the text-body limit but within the PDF limit', async () => {
    const built = pdfProvider(syntheticPdf([['Fictional page']]), {
      size: String(DRIVE_MAX_CONTENT_BYTES + 1),
    });
    await expect(
      built.provider.fetch(
        { providerRecordId: providerRecordId(built.target.id), access },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ readable: true, contentType: 'text/markdown' });
    expect(built.client.downloadCalls).toEqual([built.target.id]);
  }, 20_000);

  it('returns an oversized PDF as details without downloading it', async () => {
    const built = pdfProvider(syntheticPdf([['Fictional page']]), {
      size: String(DRIVE_MAX_PDF_BYTES + 1),
    });
    await expect(
      built.provider.fetch(
        { providerRecordId: providerRecordId(built.target.id), access },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ bodyUnavailable: { reason: 'file_too_large' } });
    expect(built.client.downloadCalls).toEqual([]);
  });

  it('marks PDFs readable in search when a reader is configured', async () => {
    const built = pdfProvider(syntheticPdf([['Fictional garden page']]), {
      name: 'Synthetic Garden.pdf',
    });
    const response = await built.provider.search(
      { query: 'garden', limit: 10, access },
      new AbortController().signal,
    );
    expect(
      response.records.map((entry) => [entry.fileType, entry.readable]),
    ).toEqual([['application/pdf', true]]);
  });

  it('marks a PDF over the PDF size cap unreadable in search', async () => {
    const built = pdfProvider(syntheticPdf([['Fictional garden page']]), {
      name: 'Synthetic Garden.pdf',
      size: String(DRIVE_MAX_PDF_BYTES + 1),
    });
    const response = await built.provider.search(
      { query: 'garden', limit: 10, access },
      new AbortController().signal,
    );
    expect(response.records.map((entry) => entry.readable)).toEqual([false]);
  });

  it('stops calling a scanned PDF readable in search after a fetch, until it changes', async () => {
    const scan = syntheticPdf([null]);
    const built = pdfProvider(scan, { name: 'Synthetic Garden scan.pdf' });
    const readableInSearch = async () =>
      (
        await built.provider.search(
          { query: 'garden', limit: 10, access },
          new AbortController().signal,
        )
      ).records.map((entry) => entry.readable);

    await expect(readableInSearch()).resolves.toEqual([true]);
    await expect(
      built.provider.fetch(
        { providerRecordId: providerRecordId(built.target.id), access },
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ bodyUnavailable: { reason: 'no_text_layer' } });
    await expect(readableInSearch()).resolves.toEqual([false]);

    const text = syntheticPdf([['Fictional garden page']]);
    built.client.replaceFile(
      {
        ...built.target,
        headRevisionId: 'synthetic-revision-2',
        modifiedTime: '2042-02-01T00:00:00.000Z',
        size: String(text.byteLength),
        sha256Checksum: createHash('sha256').update(text).digest('hex'),
      },
      text,
    );
    await expect(readableInSearch()).resolves.toEqual([true]);
  }, 20_000);
});
