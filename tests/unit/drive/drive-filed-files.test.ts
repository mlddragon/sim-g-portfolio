import { createHash } from 'node:crypto';

import { describe, expect, it } from 'vitest';

import type { DriveFileSnapshot } from '../../../src/adapters/drive/drive-client.js';
import {
  DriveKnowledgeProvider,
  driveOperationHash,
} from '../../../src/adapters/drive/drive-knowledge-provider.js';
import type { DriveGovernedRoot } from '../../../src/adapters/drive/drive-root-guard.js';
import type { FiledFile } from '../../../src/domain/filed-files.js';
import {
  operationId,
  providerRecordId,
} from '../../../src/domain/identifiers.js';
import type { RoutedCreate } from '../../../src/ports/knowledge-provider.js';
import {
  filed,
  syntheticFiledPdf,
  syntheticHeifBytes,
  syntheticPngBytes,
} from '../../support/synthetic-filed-files.js';
import { SyntheticDriveClient } from '../../support/synthetic-drive-client.js';

const folderMime = 'application/vnd.google-apps.folder';

const root: DriveGovernedRoot = {
  rootRef: 'drive://development/parent-stewardship',
  folderId: 'folder-parent-stewardship',
  sharedDriveId: 'shared-drive-development',
  displayPath: 'Parent Stewardship',
  policy: {
    scope: 'parent_and_stewardship',
    sensitivity: 'parent_and_stewardship',
    protectedClass: 'none',
  },
};

/** A registered root of another area nested inside `root`. */
const nestedRoot: DriveGovernedRoot = {
  rootRef: 'drive://development/nested-legal',
  folderId: 'folder-nested-legal',
  sharedDriveId: 'shared-drive-development',
  displayPath: 'Parent Stewardship/Legal',
  policy: {
    scope: 'legal',
    sensitivity: 'protected',
    protectedClass: 'legal_hold',
  },
};

const access = {
  brainScopes: ['parent_and_stewardship', 'legal'] as const,
  rootRefs: [root.rootRef, nestedRoot.rootRef],
};

function sha256(value: Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function folder(
  id: string,
  name: string,
  parents: readonly string[],
  overrides: Partial<DriveFileSnapshot> = {},
): DriveFileSnapshot {
  return {
    id,
    name,
    mimeType: folderMime,
    parents,
    sharedDriveId: 'shared-drive-development',
    createdTime: '2042-01-01T00:00:00.000Z',
    modifiedTime: '2042-01-01T00:00:00.000Z',
    version: '1',
    trashed: false,
    appProperties: {},
    ...overrides,
  };
}

const records = folder('folder-records', 'Synthetic Records', [root.folderId]);
const statements = folder('folder-statements', 'Statements', [records.id]);

function built(
  extra: readonly DriveFileSnapshot[] = [],
  options: ConstructorParameters<typeof SyntheticDriveClient>[1] = {},
) {
  const client = new SyntheticDriveClient(
    [
      folder(root.folderId, root.displayPath, []),
      folder(nestedRoot.folderId, 'Legal', [root.folderId]),
      records,
      statements,
      ...extra,
    ].map((metadata) => ({ metadata })),
    options,
  );
  return {
    client,
    provider: new DriveKnowledgeProvider(client, {
      roots: [root, nestedRoot],
    }),
  };
}

function fileRequest(
  file: FiledFile = syntheticFiledPdf(),
  overrides: Partial<RoutedCreate> = {},
  id = 'op_drive_file_001',
): RoutedCreate {
  return {
    operationId: operationId(id),
    access,
    title: 'Synthetic card statement',
    content: 'Synthetic note for tests',
    contentType: file.mimeType,
    canonicalLocation: { provider: 'drive', containerRef: root.rootRef },
    policy: root.policy,
    file,
    ...overrides,
  };
}

const signal = () => new AbortController().signal;

describe('DriveKnowledgeProvider filed originals (owner, 2026-12-13)', () => {
  it('stores the bytes as is in the root folder with markers and a note', async () => {
    const { client, provider } = built();
    const file = syntheticFiledPdf();
    const request = fileRequest(file);

    const result = await provider.create(request, signal());

    expect(result).toMatchObject({
      outcome: 'completed',
      record: {
        provider: 'drive',
        canonicalLocation: { provider: 'drive', containerRef: root.rootRef },
        integrityHash: sha256(file.bytes),
      },
    });
    expect(client.createCalls).toEqual([]);
    expect(client.fileCreateCalls).toHaveLength(1);
    const call = client.fileCreateCalls[0];
    expect(call).toMatchObject({
      parentId: root.folderId,
      name: 'Synthetic card statement.pdf',
      mimeType: 'application/pdf',
      description: 'Synthetic note for tests',
      appProperties: {
        sim_g_managed: '1',
        sim_g_operation: driveOperationHash(request.operationId),
        sim_g_operation_kind: 'create',
        sim_g_root: createHash('sha256').update(root.rootRef).digest('hex'),
        sim_g_content_sha256: sha256(file.bytes),
      },
    });
    expect(Buffer.from(call?.bytes ?? []).equals(Buffer.from(file.bytes))).toBe(
      true,
    );
  });

  it('leaves the note out when none is given and accepts iPhone HEIC', async () => {
    const { client, provider } = built();
    const file = filed(syntheticHeifBytes('heic'), 'image/heic');

    await expect(
      provider.create(
        fileRequest(file, { title: 'IMG_0001', content: '' }),
        signal(),
      ),
    ).resolves.toMatchObject({ outcome: 'completed' });
    expect(client.fileCreateCalls[0]).toMatchObject({
      name: 'IMG_0001.heic',
      mimeType: 'image/heic',
    });
    expect(client.fileCreateCalls[0]).not.toHaveProperty('description');
  });

  it('files into an existing folder below the root by exact names', async () => {
    const { client, provider } = built([
      folder('folder-statements-old', 'Statements', [records.id], {
        trashed: true,
      }),
      folder('folder-lookalike', 'statements', [records.id]),
    ]);

    const result = await provider.create(
      fileRequest(undefined, {
        folderPath: ['Synthetic Records', 'Statements'],
      }),
      signal(),
    );
    expect(result.outcome).toBe('completed');
    // Tester's dev QA, 2026-12-15: the receipt's path left out the folders.
    expect(
      result.outcome === 'completed'
        ? result.record.canonicalLocation.displayPath
        : undefined,
    ).toMatch(/^Parent Stewardship \/ Synthetic Records \/ Statements \/ /u);
    expect(client.fileCreateCalls[0]?.parentId).toBe(statements.id);
  });

  it('never creates a missing folder', async () => {
    const { client, provider } = built();

    await expect(
      provider.create(
        fileRequest(undefined, { folderPath: ['Synthetic Records', 'Taxes'] }),
        signal(),
      ),
    ).rejects.toMatchObject({
      code: 'not_found',
      details: { reason: 'placement_folder_not_found' },
    });
    expect(client.fileCreateCalls).toEqual([]);
  });

  it("files under the area's keyed root when the path is not under the routed launch folder (Tester prod check, 2026-12-14)", async () => {
    const launch: DriveGovernedRoot = {
      ...root,
      rootRef: 'drive.parent_and_stewardship',
      folderId: 'folder-launch',
      displayPath: 'Brain / Parent and Stewardship',
    };
    const keyed: DriveGovernedRoot = {
      ...root,
      rootRef: 'drive.parent_and_stewardship/parent-stewardship',
    };
    const client = new SyntheticDriveClient(
      [
        folder(launch.folderId, 'Parent and Stewardship', []),
        folder(keyed.folderId, keyed.displayPath, []),
        records,
        statements,
      ].map((metadata) => ({ metadata })),
    );
    const provider = new DriveKnowledgeProvider(client, {
      roots: [launch, keyed],
    });

    const result = await provider.create(
      fileRequest(undefined, {
        access: {
          brainScopes: ['parent_and_stewardship'],
          rootRefs: [launch.rootRef, keyed.rootRef],
        },
        canonicalLocation: { provider: 'drive', containerRef: launch.rootRef },
        folderPath: ['Synthetic Records', 'Statements'],
      }),
      signal(),
    );

    expect(result).toMatchObject({
      outcome: 'completed',
      record: {
        canonicalLocation: { provider: 'drive', containerRef: keyed.rootRef },
      },
    });
    expect(client.fileCreateCalls[0]?.parentId).toBe(statements.id);
  });

  it('refuses a name that matches two folders', async () => {
    const { client, provider } = built([
      folder('folder-records-copy', 'Synthetic Records', [root.folderId]),
    ]);

    await expect(
      provider.create(
        fileRequest(undefined, { folderPath: ['Synthetic Records'] }),
        signal(),
      ),
    ).rejects.toMatchObject({
      code: 'invalid_request',
      details: { reason: 'placement_folder_ambiguous' },
    });
    expect(client.fileCreateCalls).toEqual([]);
  });

  it('refuses a folder that belongs to another registered area', async () => {
    const { client, provider } = built();

    await expect(
      provider.create(
        fileRequest(undefined, { folderPath: ['Legal'] }),
        signal(),
      ),
    ).rejects.toMatchObject({
      code: 'unauthorized',
      details: { reason: 'placement_folder_outside_area' },
    });
    expect(client.fileCreateCalls).toEqual([]);
  });

  it('refuses a folder moved out of the area during the write', async () => {
    const { client, provider } = built([], {
      onOperationList(count, drive) {
        if (count === 1) {
          drive.replaceFile({
            ...statements,
            parents: [nestedRoot.folderId],
            version: '2',
          });
        }
      },
    });

    await expect(
      provider.create(
        fileRequest(undefined, {
          folderPath: ['Synthetic Records', 'Statements'],
        }),
        signal(),
      ),
    ).rejects.toMatchObject({
      details: { reason: 'placement_folder_outside_area' },
    });
    expect(client.fileCreateCalls).toEqual([]);
  });

  it.each([
    [
      'bytes of another type',
      fileRequest({ ...syntheticFiledPdf(), mimeType: 'image/png' }),
    ],
    [
      'a checksum that does not match',
      fileRequest({ ...syntheticFiledPdf(), sha256: 'a'.repeat(64) }),
    ],
    [
      'an unaccepted type',
      fileRequest(
        filed(new TextEncoder().encode('Synthetic text'), 'application/pdf'),
      ),
    ],
    ['an empty file', fileRequest(filed(new Uint8Array(), 'application/pdf'))],
    [
      'a content type other than the file type',
      fileRequest(undefined, { contentType: 'text/markdown' }),
    ],
    [
      'a note that is too long',
      fileRequest(undefined, { content: 'x'.repeat(2_001) }),
    ],
    [
      'a folder path that is too deep',
      fileRequest(undefined, { folderPath: Array(7).fill('Synthetic') }),
    ],
    [
      'a folder name with control characters',
      fileRequest(undefined, { folderPath: ['Synthetic\nRecords'] }),
    ],
    [
      'a page placement',
      fileRequest(undefined, { parentRecordId: providerRecordId('page-1') }),
    ],
    ['another policy', fileRequest(undefined, { policy: nestedRoot.policy })],
  ])('refuses %s', async (_label, request) => {
    const { client, provider } = built();

    await expect(provider.create(request, signal())).rejects.toMatchObject({
      code: 'invalid_request',
      details: { reason: 'invalid_routed_create' },
    });
    expect(client.fileCreateCalls).toEqual([]);
  });

  it('refuses files over 20 MiB', async () => {
    const { client, provider } = built();
    const bytes = new Uint8Array(20 * 1024 * 1024 + 1);
    bytes.set(syntheticPngBytes);

    await expect(
      provider.create(fileRequest(filed(bytes, 'image/png')), signal()),
    ).rejects.toMatchObject({ details: { reason: 'invalid_routed_create' } });
    expect(client.fileCreateCalls).toEqual([]);
  });

  it('refuses a folder path on a text create', async () => {
    const { client, provider } = built();
    const { file: _file, ...text } = fileRequest(undefined, {
      folderPath: ['Synthetic Records'],
    });

    await expect(
      provider.create(
        { ...text, content: '# Synthetic', contentType: 'text/markdown' },
        signal(),
      ),
    ).rejects.toMatchObject({ details: { reason: 'invalid_routed_create' } });
    expect(client.createCalls).toEqual([]);
  });

  it('checks the stored bytes when Drive has no checksum yet', async () => {
    const { client, provider } = built([], { omitUploadChecksum: true });
    const created = await provider.create(fileRequest(), signal());

    expect(created.outcome).toBe('completed');
    expect(client.downloadCalls).toEqual(['created-drive-file-1']);
  });

  it('finds a filed original again after a lost answer', async () => {
    const request = fileRequest(undefined, {}, 'op_drive_file_lost');
    const { provider } = built([], {
      unknownOperationHashes: [driveOperationHash(request.operationId)],
    });

    await expect(provider.create(request, signal())).resolves.toMatchObject({
      outcome: 'unknown',
    });
    await expect(
      provider.reconcile(
        {
          operationId: request.operationId,
          operation: 'create',
          access,
        },
        signal(),
      ),
    ).resolves.toMatchObject({
      outcome: 'completed',
      record: { integrityHash: request.file?.sha256 },
    });
  });

  it('does not mark a reconciled original complete when its bytes differ', async () => {
    const request = fileRequest(undefined, {}, 'op_drive_file_drift');
    const { client, provider } = built([], {
      unknownOperationHashes: [driveOperationHash(request.operationId)],
    });
    await provider.create(request, signal());
    const stored = client.file('created-drive-file-1');
    if (stored === undefined) throw new Error('missing synthetic file');
    client.replaceFile({ ...stored, sha256Checksum: 'b'.repeat(64) });

    await expect(
      provider.reconcile(
        { operationId: request.operationId, operation: 'create', access },
        signal(),
      ),
    ).resolves.toEqual({ outcome: 'inconclusive' });
  });

  it('refuses to repeat an operation that already stored a file', async () => {
    const { client, provider } = built();
    await provider.create(fileRequest(), signal());

    await expect(
      provider.create(fileRequest(), signal()),
    ).rejects.toMatchObject({
      code: 'idempotency_conflict',
      details: { reason: 'provider_operation_repeated' },
    });
    expect(client.fileCreateCalls).toHaveLength(1);
  });
});
