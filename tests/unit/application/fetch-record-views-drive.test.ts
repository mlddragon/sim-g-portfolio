import { describe, expect, it } from 'vitest';

import type { DriveFileSnapshot } from '../../../src/adapters/drive/drive-client.js';
import { DriveKnowledgeProvider } from '../../../src/adapters/drive/drive-knowledge-provider.js';
import type { DriveGovernedRoot } from '../../../src/adapters/drive/drive-root-guard.js';
import { fetchRecordResponseBody } from '../../../src/api/schemas/fetch-record.js';
import { FetchRecordService } from '../../../src/application/fetch-record-service.js';
import {
  brainRecordId,
  providerRecordId,
} from '../../../src/domain/identifiers.js';
import { FetchReferenceCodec } from '../../../src/application/fetch-references.js';
import type { KnowledgeProviderName } from '../../../src/domain/records.js';
import type { FetchableKnowledgeProvider } from '../../../src/ports/knowledge-provider.js';
import {
  SyntheticBrainReadStore,
  brainReadAuthorization,
  brainReadContext,
  brainReadNow,
  brainReadPrincipal,
  brainReadProvider,
  brainReadRoots,
  brainReadSurfaces,
} from '../../support/brain-read-fixtures.js';
import { SyntheticDriveClient } from '../../support/synthetic-drive-client.js';

// Fictional fixture: a markdown file in a synthetic Family Shared folder,
// read through the real Drive adapter; views are computed after download.
const root: DriveGovernedRoot = {
  rootRef: brainReadRoots.drive,
  folderId: 'folder-family-shared',
  sharedDriveId: 'shared-drive-development',
  displayPath: 'Family Shared',
  policy: {
    scope: 'family_shared',
    sensitivity: 'family_shared',
    protectedClass: 'none',
  },
};

const content = [
  '# Packing list',
  'Fictional tent.',
  '## Kitchen box',
  'Fictional stove.',
  '# Route',
  'Fictional trail.',
].join('\n');

function file(modifiedTime: string): DriveFileSnapshot {
  return {
    id: 'file-packing',
    name: 'Synthetic packing list',
    mimeType: 'text/markdown',
    parents: [root.folderId],
    sharedDriveId: 'shared-drive-development',
    createdTime: '2042-01-02T03:04:05.000Z',
    modifiedTime,
    version: '7',
    headRevisionId: 'revision-7',
    trashed: false,
    appProperties: {},
    size: String(new TextEncoder().encode(content).byteLength),
  };
}

const folder: DriveFileSnapshot = {
  id: root.folderId,
  name: root.displayPath,
  mimeType: 'application/vnd.google-apps.folder',
  parents: [],
  sharedDriveId: 'shared-drive-development',
  createdTime: '2042-01-01T00:00:00.000Z',
  modifiedTime: '2042-01-01T00:00:00.000Z',
  version: '1',
  trashed: false,
  appProperties: {},
};

const fileBrainId = brainRecordId('brn_drive_packing');
const codec = FetchReferenceCodec.fromSecret(
  'synthetic-reference-key-0123456789-abcdefghijklmnop',
);

function service(store: SyntheticBrainReadStore, modifiedTime: string) {
  const client = new SyntheticDriveClient([
    { metadata: folder },
    { metadata: file(modifiedTime), content },
  ]);
  const drive = new DriveKnowledgeProvider(client, { roots: [root] });
  const providers = (['notion', 'drive', 'github'] as const).map(
    (name: KnowledgeProviderName): FetchableKnowledgeProvider =>
      name === 'drive'
        ? drive
        : brainReadProvider(name, () =>
            Promise.reject(new Error('unexpected synthetic search')),
          ),
  );
  return {
    client,
    service: new FetchRecordService(
      brainReadAuthorization,
      store,
      providers,
      brainReadSurfaces,
      { references: codec },
    ),
  };
}

async function aliasedStore(): Promise<SyntheticBrainReadStore> {
  const store = new SyntheticBrainReadStore();
  await store.ensureBrainRecordAlias({
    brainRecordId: fileBrainId,
    provider: 'drive',
    providerRecordId: providerRecordId('file-packing'),
    canonicalLocation: {
      provider: 'drive',
      containerRef: root.rootRef,
      displayPath: 'Family Shared / Synthetic packing list',
    },
    createdAt: brainReadNow,
    updatedAt: brainReadNow,
  });
  return store;
}

describe('Drive markdown outline and section through the real adapter', () => {
  it('outlines the downloaded file, returns one section, and refuses it once the file changes', async () => {
    const store = await aliasedStore();
    const first = service(store, '2042-01-03T04:05:06.000Z');
    const fetch = (
      target: FetchRecordService,
      view: Parameters<FetchRecordService['fetchRecord']>[2]['view'],
    ) =>
      target.fetchRecord(
        brainReadPrincipal('family_participant'),
        brainReadContext('drive_views'),
        { brainRecordId: fileBrainId, ...(view === undefined ? {} : { view }) },
        new AbortController().signal,
      );

    const outline = await fetch(first.service, { kind: 'outline' });
    expect(outline.outline?.headings.map((heading) => heading.text)).toEqual([
      'Packing list',
      'Kitchen box',
      'Route',
    ]);
    expect(outline.record.content).toBe('');
    expect(
      codec.openVersion(
        outline.version ?? '',
        {
          principalId: brainReadPrincipal('family_participant').principal.id,
          brainRecordId: fileBrainId,
        },
        brainReadNow,
      ),
    ).toMatchObject({
      outcome: 'valid',
      claims: {
        provider: 'drive',
        providerVersion: 'revision-7@2042-01-03T04:05:06.000Z',
        view: 'outline',
      },
    });

    const kitchen = outline.outline?.headings[1]?.sectionId ?? '';
    const section = await fetch(first.service, {
      kind: 'section',
      sectionId: kitchen,
    });
    expect(section.record.content).toBe('## Kitchen box\nFictional stove.');
    expect(first.client.downloadCalls).toEqual([
      'file-packing',
      'file-packing',
    ]);

    const changed = service(store, '2042-01-04T00:00:00.000Z');
    await expect(
      fetch(changed.service, { kind: 'section', sectionId: kitchen }),
    ).rejects.toMatchObject({
      code: 'stale_version',
      details: { reason: 'record_changed', refetch: 'outline' },
    });
  });
});

describe('Drive files SIM-G cannot read', () => {
  const imageBrainId = brainRecordId('brn_drive_image');
  const link = 'https://drive.google.com/file/d/synthetic-image/view';

  async function read(protectedClass: 'none' | 'legal_hold') {
    const governed: DriveGovernedRoot = {
      ...root,
      policy: { ...root.policy, protectedClass },
    };
    const image: DriveFileSnapshot = {
      ...file('2042-01-03T04:05:06.000Z'),
      id: 'file-image',
      name: 'Synthetic receipt photo',
      mimeType: 'image/jpeg',
      size: '2048',
      webViewLink: link,
    };
    const client = new SyntheticDriveClient([
      { metadata: folder },
      { metadata: image, content: 'not returned' },
    ]);
    const drive = new DriveKnowledgeProvider(client, { roots: [governed] });
    const providers = (['notion', 'drive', 'github'] as const).map(
      (name: KnowledgeProviderName): FetchableKnowledgeProvider =>
        name === 'drive'
          ? drive
          : brainReadProvider(name, () =>
              Promise.reject(new Error('unexpected synthetic search')),
            ),
    );
    const store = new SyntheticBrainReadStore();
    await store.ensureBrainRecordAlias({
      brainRecordId: imageBrainId,
      provider: 'drive',
      providerRecordId: providerRecordId('file-image'),
      canonicalLocation: {
        provider: 'drive',
        containerRef: root.rootRef,
        displayPath: 'Family Shared / Synthetic receipt photo',
      },
      createdAt: brainReadNow,
      updatedAt: brainReadNow,
    });
    const service = new FetchRecordService(
      brainReadAuthorization,
      store,
      providers,
      brainReadSurfaces,
      { references: codec },
    );
    const response = await service.fetchRecord(
      brainReadPrincipal(),
      brainReadContext('drive_unreadable'),
      { brainRecordId: imageBrainId },
      new AbortController().signal,
    );
    return { response, client };
  }

  it('returns the details and the link for a person to open, with no body', async () => {
    const { response, client } = await read('none');
    expect(client.downloadCalls).toEqual([]);
    expect(response.record).toMatchObject({
      title: 'Synthetic receipt photo',
      content: '',
      fileType: 'image/jpeg',
      readable: false,
      bodyUnavailable: { reason: 'file_type_not_readable', link },
    });
    expect(response.truncated).toBe(false);
    const body = fetchRecordResponseBody(response);
    expect(body['record']).toMatchObject({
      content: '',
      fileType: 'image/jpeg',
      readable: false,
      contentUnavailable: { reason: 'file_type_not_readable', link },
    });
    expect(
      (body['record'] as { contentUnavailable: { note: string } })
        .contentUnavailable.note,
    ).toContain('Do not guess what it says.');
  });

  it('never gives a link to a protected-class file', async () => {
    const { response } = await read('legal_hold');
    expect(response.record.bodyUnavailable).toEqual({
      reason: 'file_type_not_readable',
    });
    expect(
      fetchRecordResponseBody(response)['record'] as Record<string, unknown>,
    ).toMatchObject({
      contentUnavailable: { reason: 'file_type_not_readable' },
    });
    expect(JSON.stringify(fetchRecordResponseBody(response))).not.toContain(
      link,
    );
  });
});
