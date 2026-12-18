import { createHash } from 'node:crypto';

import { DomainError } from '../../domain/errors.js';
import {
  FILED_FILE_MAX_BYTES,
  FILED_FILE_MAX_FOLDER_DEPTH,
  FILED_FILE_MAX_FOLDER_NAME_LENGTH,
  FILED_FILE_MAX_NOTE_LENGTH,
  filedFileName,
  filedFileSha256,
  isFiledFileMimeType,
  sniffFiledFileType,
  type FiledFile,
} from '../../domain/filed-files.js';
import {
  providerRecordId,
  type OperationId,
  type ProviderRecordId,
} from '../../domain/identifiers.js';
import type { UpdateMutation } from '../../domain/operations.js';
import type {
  BodyUnavailableReason,
  BrainRecord,
  BrainRecordSummary,
  RecordPolicyMetadata,
} from '../../domain/records.js';
import type {
  AdoptionRequest,
  AdoptionResult,
  MutableKnowledgeProvider,
  GatewayMarkerKind,
  RecordInspection,
  ReconciliationRecordDescription,
  WritabilityInspector,
  ProviderFetchRequest,
  ReconcilingKnowledgeProvider,
  ReconciliationCandidate,
  ReconciliationScanPage,
  ReconciliationScanRequest,
  ProviderMutationResult,
  ProviderSearchRequest,
  ProviderSearchResponse,
  ProviderUpstreamFailure,
  ReconciliationRequest,
  ReconciliationResult,
  RoutedAppend,
  RoutedCreate,
  RoutedTrash,
  RoutedUpdate,
  TargetIntegrity,
} from '../../ports/knowledge-provider.js';
import {
  DRIVE_FOLDER_MIME_TYPE,
  DRIVE_GOOGLE_DOC_MIME_TYPE,
  DRIVE_MAX_CONTENT_BYTES,
  DRIVE_MAX_PDF_BYTES,
  DriveClientFailure,
  type DriveClient,
  type DriveFilePage,
  type DriveFileSnapshot,
} from './drive-client.js';
import {
  DRIVE_PDF_MIME_TYPE,
  DRIVE_READABLE_MIME_TYPES,
  driveProviderVersion,
  mapDriveRecord,
  mapDriveSummary,
  mapDriveUnreadableRecord,
} from './drive-record-mapper.js';
import type { PdfTextReader } from './pdf-text.js';
import {
  DriveRootGuard,
  type DriveAccessScope,
  type DriveGovernedRoot,
  type DriveSuspendedRoots,
} from './drive-root-guard.js';

export type { DriveGovernedRoot } from './drive-root-guard.js';

export interface DriveKnowledgeProviderOptions {
  readonly roots: readonly DriveGovernedRoot[];
  /** Roots the scheduled nesting check took out of service (SR-4). */
  readonly suspended?: DriveSuspendedRoots;
  /**
   * The roots the reconciliation scan covers; all roots when omitted. The
   * runtime passes only the roots that accept writes (SR-11).
   */
  readonly reconciledRootRefs?: readonly string[];
  /**
   * Reads the text layer of PDFs on fetch (owner, 2026-12-08). Without it,
   * PDFs fetch as details only, like any other unreadable type.
   */
  readonly pdfText?: PdfTextReader;
}

const maxSearchLimit = 100;
const pageSize = 100;
/**
 * A search by folder name lists the files directly in at most this many
 * matching folders per shared drive (owner, 2026-12-14).
 */
const maxMatchedFolders = 3;
const maxTraversalFolders = 1_024;
const maxListRequests = 4_096;
const maxListedFiles = 10_000;
const mutableMimeTypes = new Set(['text/plain', 'text/markdown']);

interface TraversalState {
  folders: number;
  requests: number;
  files: number;
}

interface FolderWork {
  readonly folderId: string;
  readonly root: DriveGovernedRoot;
}

interface ManagedTarget {
  readonly file: DriveFileSnapshot;
  readonly root: DriveGovernedRoot;
  readonly content: string;
}

type MutationKind = ReconciliationRequest['operation'];

function hash(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

export function driveOperationHash(operation: OperationId): string {
  return hash(operation);
}

function reconciliationKey(operation: OperationId): string {
  return `drive-op-${driveOperationHash(operation)}`;
}

function invalidSearch(): DomainError {
  return new DomainError('invalid_request', false, {
    reason: 'invalid_provider_search_request',
  });
}

function invalidCreate(): DomainError {
  return new DomainError('invalid_request', false, {
    reason: 'invalid_routed_create',
  });
}

function invalidUpdate(): DomainError {
  return new DomainError('invalid_request', false, {
    reason: 'invalid_routed_update',
  });
}

function invalidAppend(): DomainError {
  return new DomainError('invalid_request', false, {
    reason: 'invalid_routed_append',
  });
}

function notFound(): DomainError {
  return new DomainError('not_found', false, { reason: 'record_not_found' });
}

function unavailable(
  reason = 'drive_request_failed',
  upstream?: ProviderUpstreamFailure,
): DomainError {
  return new DomainError('provider_unavailable', true, {
    reason,
    ...(upstream === undefined ? {} : { upstream }),
  });
}

function unsupported(reason: string): DomainError {
  return new DomainError('provider_capability_unsupported', false, { reason });
}

/** A read refusal that still lets fetch return the file's details. */
function bodyUnavailableReason(
  error: unknown,
): BodyUnavailableReason | undefined {
  if (
    !(error instanceof DomainError) ||
    error.code !== 'provider_capability_unsupported'
  ) {
    return undefined;
  }
  const reason = error.details['reason'];
  if (reason === 'drive_mime_type_not_readable')
    return 'file_type_not_readable';
  if (reason === 'drive_content_too_large') return 'file_too_large';
  return undefined;
}

function versionConflict(): DomainError {
  return new DomainError('idempotency_conflict', false, {
    reason: 'provider_version_mismatch',
  });
}

function repeatedOperation(): DomainError {
  return new DomainError('idempotency_conflict', false, {
    reason: 'provider_operation_repeated',
  });
}

function cancellation(): DOMException {
  return new DOMException('Provider operation cancelled', 'AbortError');
}

function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

function assertActive(signal: AbortSignal): void {
  if (signal.aborted) throw cancellation();
}

function validMetadata(value: unknown, maxLength: number): value is string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > maxLength ||
    value.trim() !== value
  ) {
    return false;
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 31 || codePoint === 127)) {
      return false;
    }
  }
  return true;
}

function validContent(value: unknown, allowEmpty = true): value is string {
  if (
    typeof value !== 'string' ||
    (!allowEmpty && value.length === 0) ||
    value.length > DRIVE_MAX_CONTENT_BYTES
  ) {
    return false;
  }
  return !value.includes('\0');
}

function withinContentLimit(value: string): boolean {
  return new TextEncoder().encode(value).byteLength <= DRIVE_MAX_CONTENT_BYTES;
}

function validFiledFile(file: FiledFile): boolean {
  return (
    isFiledFileMimeType(file.mimeType) &&
    file.bytes instanceof Uint8Array &&
    file.bytes.byteLength > 0 &&
    file.bytes.byteLength <= FILED_FILE_MAX_BYTES &&
    sniffFiledFileType(file.bytes) === file.mimeType &&
    filedFileSha256(file.bytes) === file.sha256
  );
}

function validFiledNote(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= FILED_FILE_MAX_NOTE_LENGTH &&
    !value.includes('\0')
  );
}

function validFolderPath(value: readonly string[] | undefined): boolean {
  return (
    value === undefined ||
    (Array.isArray(value) &&
      value.length <= FILED_FILE_MAX_FOLDER_DEPTH &&
      value.every((name) =>
        validMetadata(name, FILED_FILE_MAX_FOLDER_NAME_LENGTH),
      ))
  );
}

function isFolderNotFound(error: unknown): boolean {
  return (
    error instanceof DomainError &&
    error.details['reason'] === 'placement_folder_not_found'
  );
}

function samePolicy(
  left: RecordPolicyMetadata,
  right: RecordPolicyMetadata,
): boolean {
  return (
    left.scope === right.scope &&
    left.sensitivity === right.sensitivity &&
    left.protectedClass === right.protectedClass
  );
}

function rootHash(root: DriveGovernedRoot): string {
  return hash(root.rootRef);
}

function operationProperties(
  current: Readonly<Record<string, string>>,
  operation: OperationId,
  kind: MutationKind,
  root: DriveGovernedRoot,
  contentHash: string,
): Readonly<Record<string, string>> {
  return Object.freeze({
    ...current,
    sim_g_managed: '1',
    sim_g_operation: driveOperationHash(operation),
    sim_g_operation_kind: kind,
    sim_g_root: rootHash(root),
    sim_g_content_sha256: contentHash,
  });
}

function markerMatches(
  file: DriveFileSnapshot,
  operation: OperationId,
  kind: MutationKind,
  root: DriveGovernedRoot,
): boolean {
  return (
    file.appProperties['sim_g_managed'] === '1' &&
    file.appProperties['sim_g_operation'] === driveOperationHash(operation) &&
    file.appProperties['sim_g_operation_kind'] === kind &&
    file.appProperties['sim_g_root'] === rootHash(root) &&
    /^[a-f0-9]{64}$/u.test(file.appProperties['sim_g_content_sha256'] ?? '')
  );
}

const googleLinkHosts = new Set(['docs.google.com', 'drive.google.com']);

function safeGoogleLink(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && googleLinkHosts.has(url.hostname)
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function markerKind(value: string | undefined): GatewayMarkerKind {
  return value === 'create' ||
    value === 'update' ||
    value === 'append' ||
    value === 'trash' ||
    value === 'adopt'
    ? value
    : 'other';
}

function mutableTarget(
  file: DriveFileSnapshot,
  root: DriveGovernedRoot,
): boolean {
  return (
    mutableMimeTypes.has(file.mimeType) &&
    file.appProperties['sim_g_managed'] === '1' &&
    file.appProperties['sim_g_root'] === rootHash(root) &&
    /^[a-f0-9]{64}$/u.test(file.appProperties['sim_g_content_sha256'] ?? '')
  );
}

function contentSizeTooLarge(
  file: DriveFileSnapshot,
  maxBytes: number = DRIVE_MAX_CONTENT_BYTES,
): boolean {
  if (file.size === undefined) return false;
  try {
    return BigInt(file.size) > BigInt(maxBytes);
  } catch {
    throw new DriveClientFailure('unavailable');
  }
}

function reference(file: DriveFileSnapshot, root: DriveGovernedRoot) {
  const summary = mapDriveSummary(file, root);
  return {
    provider: 'drive' as const,
    providerRecordId: summary.provenance.providerRecordId,
    providerVersion: driveProviderVersion(file),
    canonicalLocation: summary.canonicalLocation,
    ...(summary.provenance.integrityHash === undefined
      ? {}
      : { integrityHash: summary.provenance.integrityHash }),
  };
}

/** At most this many scanned PDFs are remembered (oldest dropped first). */
const PDFS_WITHOUT_TEXT_LIMIT = 5_000;

/**
 * The root as a result shows it: its display path followed by the folders
 * between it and the file. Only the display path changes; the root reference
 * and policy stay the configured root's.
 */
function withFolders(
  root: DriveGovernedRoot,
  folders: readonly string[],
): DriveGovernedRoot {
  const shown = folders.filter((name) => name.trim().length > 0);
  return shown.length === 0
    ? root
    : { ...root, displayPath: [root.displayPath, ...shown].join(' / ') };
}

export class DriveKnowledgeProvider
  implements
    MutableKnowledgeProvider,
    ReconcilingKnowledgeProvider,
    WritabilityInspector
{
  readonly provider = 'drive' as const;
  readonly #client: DriveClient;
  readonly #guard: DriveRootGuard;
  readonly #pdfText: PdfTextReader | undefined;
  /**
   * PDFs a fetch found without readable text (a scan, or one the reader
   * could not open), keyed by file ID with the file version that was read,
   * so search stops calling them readable until the file changes (owner,
   * 2026-12-09). Holds IDs and version tokens only, never file content; in
   * memory, bounded, and lost on restart.
   */
  readonly #pdfsWithoutText = new Map<string, string>();
  readonly #roots: readonly DriveGovernedRoot[];
  readonly #reconciledRoots: readonly DriveGovernedRoot[];

  constructor(client: DriveClient, options: DriveKnowledgeProviderOptions) {
    this.#client = client;
    this.#guard = new DriveRootGuard(
      client,
      options.roots,
      options.suspended === undefined ? {} : { suspended: options.suspended },
    );
    this.#roots = Object.freeze([...options.roots]);
    this.#pdfText = options.pdfText;
    const reconciled = options.reconciledRootRefs;
    this.#reconciledRoots = Object.freeze(
      reconciled === undefined
        ? [...this.#roots]
        : this.#roots.filter((root) => reconciled.includes(root.rootRef)),
    );
  }

  // --- Reconciliation (docs/engineering/2026-11-10-reconciliation-design.md).
  // Text files only: the gateway never edits other types. Bodies are read to
  // hash them and never returned.

  reconciliationRoots(): readonly string[] {
    return this.#reconciledRoots.map((root) => root.rootRef);
  }

  async scanForReconciliation(
    request: ReconciliationScanRequest,
    signal: AbortSignal,
  ): Promise<ReconciliationScanPage> {
    assertActive(signal);
    const root = this.#reconciledRoots.find(
      (candidate) => candidate.rootRef === request.rootRef,
    );
    if (
      root === undefined ||
      !Number.isInteger(request.maxRecords) ||
      request.maxRecords < 1 ||
      request.maxRecords > 1_000
    ) {
      throw new DomainError('invalid_request', false, {
        reason: 'reconciliation_root_not_writable',
      });
    }
    try {
      const access = this.#guard.snapshotAccess({
        brainScopes: [root.policy.scope],
        rootRefs: [root.rootRef],
      });
      const candidates: ReconciliationCandidate[] = [];
      let complete = true;
      await this.walkFolders(access, signal, async (work, state) => {
        await this.pages(
          (pageToken) =>
            this.#client.listChildFiles(
              {
                parentId: work.folderId,
                ...(work.root.sharedDriveId === undefined
                  ? {}
                  : { sharedDriveId: work.root.sharedDriveId }),
                pageSize,
                ...(pageToken === undefined ? {} : { pageToken }),
                ...(request.editedSince === undefined
                  ? {}
                  : { modifiedSince: request.editedSince.toISOString() }),
              },
              signal,
            ),
          state,
          async (file) => {
            if (!mutableMimeTypes.has(file.mimeType) || file.trashed) {
              return true;
            }
            if (candidates.length >= request.maxRecords) {
              complete = false;
              return false;
            }
            let bodyHash: string;
            try {
              bodyHash = (await this.readBody(file, signal)).contentHash;
            } catch (error) {
              if (isAbortError(error)) throw error;
              complete = false;
              return true;
            }
            const storedHash = file.appProperties['sim_g_content_sha256'];
            const managed = mutableTarget(file, work.root);
            candidates.push({
              providerRecordId: providerRecordId(file.id),
              rootRef: work.root.rootRef,
              providerVersion: driveProviderVersion(file),
              editedAt: new Date(file.modifiedTime),
              integrity: !managed
                ? 'unmanaged'
                : storedHash === bodyHash
                  ? 'consistent'
                  : 'drifted',
              contentHash: bodyHash,
            });
            return true;
          },
        );
        return complete;
      });
      return { candidates: Object.freeze(candidates), complete };
    } catch (error) {
      throw this.safeReadError(error);
    }
  }

  acceptsCreate(containerRef: string): boolean {
    return this.#roots.some((root) => root.rootRef === containerRef);
  }

  async inspectRecord(
    fileId: ProviderRecordId,
    signal: AbortSignal,
  ): Promise<RecordInspection> {
    assertActive(signal);
    try {
      let file: DriveFileSnapshot;
      try {
        file = await this.#client.getFile(fileId, signal);
      } catch (error) {
        if (error instanceof DriveClientFailure && error.kind === 'not_found') {
          return { integrity: 'not_found' };
        }
        throw error;
      }
      if (file.trashed) return { integrity: 'not_found' };
      const root = await this.#guard.resolveAuthorizedRoot(
        file,
        this.allRootsAccess(),
        signal,
      );
      if (root === undefined) return { integrity: 'not_found' };
      if (!mutableMimeTypes.has(file.mimeType)) {
        return { integrity: 'not_writable' };
      }
      const { contentHash } = await this.readBody(file, signal);
      return {
        integrity: !mutableTarget(file, root)
          ? 'unmanaged'
          : file.appProperties['sim_g_content_sha256'] === contentHash
            ? 'consistent'
            : 'drifted',
        providerVersion: driveProviderVersion(file),
        contentHash,
      };
    } catch (error) {
      throw this.safeReadError(error);
    }
  }

  /**
   * Reconciliation's access: only the reconciled roots, so the operator's
   * readout and adoption never reach a record of a read area or a personal
   * section (security review SR-11).
   */
  private allRootsAccess(): DriveAccessScope {
    return this.#guard.snapshotAccess({
      brainScopes: [
        ...new Set(this.#reconciledRoots.map((root) => root.policy.scope)),
      ],
      rootRefs: this.#reconciledRoots.map((root) => root.rootRef),
    });
  }

  async describeForReconciliation(
    fileId: ProviderRecordId,
    signal: AbortSignal,
  ): Promise<ReconciliationRecordDescription> {
    assertActive(signal);
    try {
      let file: DriveFileSnapshot;
      try {
        file = await this.#client.getFile(fileId, signal);
      } catch (error) {
        if (error instanceof DriveClientFailure && error.kind === 'not_found') {
          return { state: 'missing' };
        }
        throw error;
      }
      if (file.trashed) return { state: 'missing' };
      const root = await this.#guard.resolveAuthorizedRoot(
        file,
        this.allRootsAccess(),
        signal,
      );
      if (root === undefined) return { state: 'missing' };
      const summary = mapDriveSummary(file, root);
      const link = safeGoogleLink(file.webViewLink);
      const kind = mutableTarget(file, root)
        ? markerKind(file.appProperties['sim_g_operation_kind'])
        : undefined;
      return {
        state: 'present',
        brainRecordId: summary.brainRecordId,
        title: summary.title,
        ...(link === undefined ? {} : { link }),
        canonicalLocation: summary.canonicalLocation,
        createdAt: summary.provenance.createdAt,
        lastEditedAt: summary.provenance.updatedAt,
        ...(file.lastModifyingUserName === undefined
          ? {}
          : { lastEditedBy: file.lastModifyingUserName }),
        ...(kind === undefined ? {} : { gatewayMarker: { kind } }),
      };
    } catch (error) {
      throw this.safeReadError(error);
    }
  }

  async adoptRecord(
    request: AdoptionRequest,
    signal: AbortSignal,
  ): Promise<AdoptionResult> {
    assertActive(signal);
    if (!/^rcf_[A-Za-z0-9_-]{22}$/u.test(request.findingId)) {
      throw new DomainError('invalid_request', false, {
        reason: 'invalid_finding_id',
      });
    }
    try {
      let file: DriveFileSnapshot;
      try {
        file = await this.#client.getFile(request.providerRecordId, signal);
      } catch (error) {
        if (error instanceof DriveClientFailure && error.kind === 'not_found') {
          return { outcome: 'not_found' };
        }
        throw error;
      }
      if (file.trashed) return { outcome: 'not_found' };
      const root = await this.#guard.resolveAuthorizedRoot(
        file,
        this.allRootsAccess(),
        signal,
      );
      if (root === undefined) return { outcome: 'not_found' };
      if (!mutableMimeTypes.has(file.mimeType)) {
        return { outcome: 'not_adoptable' };
      }
      if (driveProviderVersion(file) !== request.expectedProviderVersion) {
        return { outcome: 'changed' };
      }
      const { contentHash } = await this.readBody(file, signal);
      if (
        request.expectedContentHash !== undefined &&
        request.expectedContentHash !== contentHash
      ) {
        return { outcome: 'changed' };
      }
      const properties = Object.freeze({
        ...file.appProperties,
        sim_g_managed: '1',
        sim_g_operation: hash(`adopt:${request.findingId}`),
        sim_g_operation_kind: 'adopt',
        sim_g_root: rootHash(root),
        sim_g_content_sha256: contentHash,
      });
      const updated = await this.#client.updateTextFile(
        {
          fileId: file.id,
          mimeType: file.mimeType as 'text/plain' | 'text/markdown',
          appProperties: properties,
        },
        signal,
      );
      if (
        updated.id !== file.id ||
        updated.appProperties['sim_g_content_sha256'] !== contentHash ||
        updated.appProperties['sim_g_root'] !== rootHash(root)
      ) {
        throw unavailable('drive_adoption_unverified');
      }
      return {
        outcome: 'adopted',
        providerVersion: driveProviderVersion(updated),
        contentHash,
      };
    } catch (error) {
      throw this.safeMutationError(error);
    }
  }

  async search(
    request: ProviderSearchRequest,
    signal: AbortSignal,
  ): Promise<ProviderSearchResponse> {
    try {
      assertActive(signal);
      if (
        !validMetadata(request.query, 512) ||
        !Number.isInteger(request.limit) ||
        request.limit < 1 ||
        request.limit > maxSearchLimit
      ) {
        throw invalidSearch();
      }
      const access = this.#guard.snapshotAccess(request.access);
      const records: BrainRecordSummary[] = [];
      const seen = new Set<string>();
      const roots = this.#guard.authorizedRoots(access);
      const parents = new Map<string, Promise<DriveFileSnapshot>>();

      // Roots on a shared drive: one query per drive, then the root guard on
      // each hit (Tester's retest, 2026-12-06: the folder walk timed out on
      // the family's real drives). A hit outside every granted root is
      // dropped exactly as before.
      const sharedDrives = [
        ...new Set(
          roots.flatMap((root) =>
            root.sharedDriveId === undefined ? [] : [root.sharedDriveId],
          ),
        ),
      ];
      const state: TraversalState = { folders: 0, requests: 0, files: 0 };
      // A drive Drive will not search as a whole (the identity may reach its
      // folders without being a member of the drive: Tester's QA, 2026-12-08,
      // every Drive search failed in one round trip) falls back to the folder
      // walk for its roots, so one drive never hides the others.
      const walkDrives = new Set<string>();
      let firstDriveFailure: unknown;
      for (const sharedDriveId of sharedDrives) {
        if (records.length >= request.limit) break;
        const before = records.length;
        try {
          await this.searchOneDrive(
            sharedDriveId,
            request.query,
            request.limit,
            state,
            access,
            signal,
            parents,
            seen,
            records,
          );
        } catch (error) {
          if (isAbortError(error) || error instanceof DomainError) throw error;
          firstDriveFailure ??= error;
          records.length = before;
          walkDrives.add(sharedDriveId);
        }
      }
      // Search by folder name (owner, 2026-12-14; Tester's prod check: a
      // folder phrase found nothing): files directly in a matching folder,
      // each passing the root guard like any hit. Best effort: a refusal here
      // never hides the file matches already found.
      for (const sharedDriveId of sharedDrives) {
        if (records.length >= request.limit) break;
        if (walkDrives.has(sharedDriveId)) continue;
        try {
          await this.searchFolderContents(
            sharedDriveId,
            request.query,
            request.limit,
            state,
            access,
            signal,
            parents,
            seen,
            records,
          );
        } catch (error) {
          if (isAbortError(error)) throw error;
        }
      }
      if (
        records.length >= request.limit ||
        roots.every(
          (root) =>
            root.sharedDriveId !== undefined &&
            !walkDrives.has(root.sharedDriveId),
        )
      ) {
        return {
          records,
          completeness: { provider: 'drive', state: 'complete' },
        };
      }

      // Roots in My Drive, and roots on a drive that could not be searched
      // whole, keep the bounded folder walk.
      const walked = (root: DriveGovernedRoot) =>
        root.sharedDriveId === undefined || walkDrives.has(root.sharedDriveId);
      try {
        await this.walkFolders(
          access,
          signal,
          async (work, walkState) => {
            await this.pages(
              (pageToken) =>
                this.#client.searchChildFiles(
                  {
                    parentId: work.folderId,
                    ...(work.root.sharedDriveId === undefined
                      ? {}
                      : { sharedDriveId: work.root.sharedDriveId }),
                    query: request.query,
                    pageSize,
                    ...(pageToken === undefined ? {} : { pageToken }),
                  },
                  signal,
                ),
              walkState,
              async (file) => {
                const folders: string[] = [];
                const root = await this.#guard.resolveAuthorizedRoot(
                  file,
                  access,
                  signal,
                  { folders },
                );
                if (root === undefined || seen.has(file.id)) return true;
                seen.add(file.id);
                records.push(
                  mapDriveSummary(
                    file,
                    withFolders(root, folders),
                    this.pdfMayBeReadable(file),
                  ),
                );
                return records.length < request.limit;
              },
            );
            return records.length < request.limit;
          },
          walked,
        );
      } catch (error) {
        // A drive that refused the query is a search failure, never a
        // missing record.
        if (firstDriveFailure instanceof DriveClientFailure) {
          throw unavailable('drive_request_failed', firstDriveFailure.upstream);
        }
        throw firstDriveFailure ?? error;
      }

      return {
        records,
        completeness: { provider: 'drive', state: 'complete' },
      };
    } catch (error) {
      throw this.safeReadError(error);
    }
  }

  private async searchFolderContents(
    sharedDriveId: string,
    query: string,
    limit: number,
    state: TraversalState,
    access: DriveAccessScope,
    signal: AbortSignal,
    parents: Map<string, Promise<DriveFileSnapshot>>,
    seen: Set<string>,
    records: BrainRecordSummary[],
  ): Promise<void> {
    state.requests += 1;
    const folders = await this.#client.searchSharedDriveFolders(
      { sharedDriveId, query, pageSize: maxMatchedFolders },
      signal,
    );
    for (const folder of folders.files.slice(0, maxMatchedFolders)) {
      if (records.length >= limit) return;
      await this.pages(
        (pageToken) =>
          this.#client.listChildFiles(
            {
              parentId: folder.id,
              sharedDriveId,
              pageSize: Math.min(pageSize, limit),
              ...(pageToken === undefined ? {} : { pageToken }),
            },
            signal,
          ),
        state,
        async (file) => {
          const folderNames: string[] = [];
          const root = await this.#guard.resolveAuthorizedRoot(
            file,
            access,
            signal,
            { parents, folders: folderNames },
          );
          if (root === undefined || seen.has(file.id)) return true;
          seen.add(file.id);
          records.push(
            mapDriveSummary(
              file,
              withFolders(root, folderNames),
              this.pdfMayBeReadable(file),
            ),
          );
          return records.length < limit;
        },
      );
    }
  }

  private async searchOneDrive(
    sharedDriveId: string,
    query: string,
    limit: number,
    state: TraversalState,
    access: DriveAccessScope,
    signal: AbortSignal,
    parents: Map<string, Promise<DriveFileSnapshot>>,
    seen: Set<string>,
    records: BrainRecordSummary[],
  ): Promise<void> {
    await this.pages(
      (pageToken) =>
        this.#client.searchSharedDrive(
          {
            sharedDriveId,
            query,
            pageSize,
            ...(pageToken === undefined ? {} : { pageToken }),
          },
          signal,
        ),
      state,
      async (file) => {
        const folders: string[] = [];
        const root = await this.#guard.resolveAuthorizedRoot(
          file,
          access,
          signal,
          { parents, folders },
        );
        if (root === undefined || seen.has(file.id)) return true;
        seen.add(file.id);
        records.push(
          mapDriveSummary(
            file,
            withFolders(root, folders),
            this.pdfMayBeReadable(file),
          ),
        );
        return records.length < limit;
      },
    );
  }

  async fetch(
    request: ProviderFetchRequest,
    signal: AbortSignal,
  ): Promise<BrainRecord> {
    try {
      assertActive(signal);
      const access = this.#guard.snapshotAccess(request.access);
      const file = await this.#client.getFile(request.providerRecordId, signal);
      const folders: string[] = [];
      const authorized = await this.#guard.resolveAuthorizedRoot(
        file,
        access,
        signal,
        { folders },
      );
      if (authorized === undefined) throw notFound();
      const root = withFolders(authorized, folders);
      if (
        file.mimeType === DRIVE_PDF_MIME_TYPE &&
        this.#pdfText !== undefined
      ) {
        return await this.readPdf(file, root, this.#pdfText, signal);
      }
      let content: string;
      try {
        content = await this.readContent(file, signal);
      } catch (error) {
        const reason = bodyUnavailableReason(error);
        if (reason === undefined) throw error;
        // The details stay readable; only the body is out of reach.
        return mapDriveUnreadableRecord(
          file,
          root,
          reason,
          safeGoogleLink(file.webViewLink),
        );
      }
      return mapDriveRecord(file, root, content);
    } catch (error) {
      throw this.safeReadError(error);
    }
  }

  async create(
    request: RoutedCreate,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    assertActive(signal);
    try {
      const access = this.#guard.snapshotAccess(request.access);
      const root = this.#guard.rootForCreate(
        request.canonicalLocation.containerRef,
        access,
      );
      if (request.file !== undefined) {
        return await this.createFiledFile(
          request,
          request.file,
          root,
          access,
          signal,
        );
      }
      if (
        root === undefined ||
        request.folderPath !== undefined ||
        request.canonicalLocation.provider !== 'drive' ||
        request.contentType !== 'text/markdown' ||
        !validMetadata(request.title, 1_024) ||
        !validContent(request.content) ||
        !withinContentLimit(request.content) ||
        !samePolicy(request.policy, root.policy)
      ) {
        throw invalidCreate();
      }
      await this.validateRoot(root, access, signal);
      if (
        (await this.findOperationFiles(request.operationId, access, signal))
          .length > 0
      ) {
        throw repeatedOperation();
      }

      const contentHash = hash(request.content);
      const marker = operationProperties(
        {},
        request.operationId,
        'create',
        root,
        contentHash,
      );
      await this.validateRoot(root, access, signal);
      let created: DriveFileSnapshot;
      try {
        created = await this.#client.createMarkdown(
          {
            parentId: root.folderId,
            name: request.title,
            content: request.content,
            appProperties: marker,
          },
          signal,
        );
      } catch (error) {
        return this.mutationFailure(error, request.operationId);
      }

      return await this.verifyMutation(
        created.id,
        request.operationId,
        'create',
        access,
        signal,
        { contentHash, title: request.title },
      );
    } catch (error) {
      throw this.safeMutationError(error);
    }
  }

  /**
   * Stores an original file as is (owner, 2026-12-13): a PDF, PNG, JPEG or
   * HEIC/HEIF, at most 20 MiB, in the root's folder or an existing folder
   * below it. The file carries the same operation markers as a text create;
   * its integrity is Drive's own SHA-256 of the stored bytes.
   */
  private async createFiledFile(
    request: RoutedCreate,
    file: FiledFile,
    root: DriveGovernedRoot | undefined,
    access: DriveAccessScope,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    if (
      root === undefined ||
      request.canonicalLocation.provider !== 'drive' ||
      request.contentType !== file.mimeType ||
      !validFiledFile(file) ||
      !validMetadata(request.title, 1_024) ||
      !validFiledNote(request.content) ||
      !validFolderPath(request.folderPath) ||
      request.parentRecordId !== undefined ||
      !samePolicy(request.policy, root.policy)
    ) {
      throw invalidCreate();
    }
    const name = filedFileName(request.title, file.mimeType);
    if (!validMetadata(name, 1_024)) throw invalidCreate();
    const placed = await this.filedFileFolder(
      root,
      request.folderPath ?? [],
      request.policy,
      access,
      signal,
    );
    root = placed.root;
    const folder = placed.folder;
    if (
      (await this.findOperationFiles(request.operationId, access, signal))
        .length > 0
    ) {
      throw repeatedOperation();
    }
    const marker = operationProperties(
      {},
      request.operationId,
      'create',
      root,
      file.sha256,
    );
    // The folder could have moved during the scan: check it again last.
    await this.validateRoot(root, access, signal);
    await this.assertFolderInRoot(folder, root, access, signal);
    let created: DriveFileSnapshot;
    try {
      created = await this.#client.createFile(
        {
          parentId: folder,
          name,
          mimeType: file.mimeType,
          bytes: file.bytes,
          ...(request.content.length === 0
            ? {}
            : { description: request.content }),
          appProperties: marker,
        },
        signal,
      );
    } catch (error) {
      return this.mutationFailure(error, request.operationId);
    }
    return await this.verifyMutation(
      created.id,
      request.operationId,
      'create',
      access,
      signal,
      { contentHash: file.sha256, title: name },
    );
  }

  /**
   * Where a filed original goes. The area's routed root first; when the
   * folder path is not there, the area's keyed roots with the same policy
   * (Tester's prod check, 2026-12-14: Parent & Stewardship's Drive folders
   * live under a keyed root, not the routed launch folder, so every
   * folderPath failed placement_folder_not_found). Exactly one root may hold
   * the path; two is ambiguous.
   */
  private async filedFileFolder(
    routed: DriveGovernedRoot,
    path: readonly string[],
    policy: RecordPolicyMetadata,
    access: DriveAccessScope,
    signal: AbortSignal,
  ): Promise<{ readonly root: DriveGovernedRoot; readonly folder: string }> {
    await this.validateRoot(routed, access, signal);
    try {
      return {
        root: routed,
        folder: await this.resolveFolderPath(routed, path, access, signal),
      };
    } catch (error) {
      if (!isFolderNotFound(error) || path.length === 0) throw error;
    }
    const keyed = this.#guard
      .authorizedRoots(access)
      .filter(
        (candidate) =>
          candidate.rootRef.startsWith(`${routed.rootRef}/`) &&
          samePolicy(candidate.policy, policy),
      );
    const found: { root: DriveGovernedRoot; folder: string }[] = [];
    for (const candidate of keyed) {
      try {
        await this.validateRoot(candidate, access, signal);
        found.push({
          root: candidate,
          folder: await this.resolveFolderPath(candidate, path, access, signal),
        });
      } catch (error) {
        if (!isFolderNotFound(error)) throw error;
      }
      if (found.length > 1) {
        throw new DomainError('invalid_request', false, {
          reason: 'placement_folder_ambiguous',
        });
      }
    }
    const [only] = found;
    if (only === undefined) {
      throw new DomainError('not_found', false, {
        reason: 'placement_folder_not_found',
      });
    }
    return only;
  }

  /**
   * Each name must match exactly one folder, not in the trash, directly in
   * the folder before it. Folders are never created.
   */
  private async resolveFolderPath(
    root: DriveGovernedRoot,
    path: readonly string[],
    access: DriveAccessScope,
    signal: AbortSignal,
  ): Promise<string> {
    let current = root.folderId;
    for (const name of path) {
      const matches: string[] = [];
      const state: TraversalState = { folders: 0, requests: 0, files: 0 };
      await this.pages(
        (pageToken) =>
          this.#client.listChildFolders(
            {
              parentId: current,
              ...(root.sharedDriveId === undefined
                ? {}
                : { sharedDriveId: root.sharedDriveId }),
              pageSize,
              ...(pageToken === undefined ? {} : { pageToken }),
            },
            signal,
          ),
        state,
        (folder) => {
          if (
            folder.name === name &&
            folder.mimeType === DRIVE_FOLDER_MIME_TYPE &&
            !folder.trashed &&
            folder.parents.includes(current)
          ) {
            matches.push(folder.id);
          }
          return Promise.resolve(matches.length < 2);
        },
      );
      const [only] = matches;
      if (only === undefined) {
        throw new DomainError('not_found', false, {
          reason: 'placement_folder_not_found',
        });
      }
      if (matches.length > 1) {
        throw new DomainError('invalid_request', false, {
          reason: 'placement_folder_ambiguous',
        });
      }
      current = only;
    }
    await this.assertFolderInRoot(current, root, access, signal);
    return current;
  }

  /** A folder inside another registered root belongs to that root's area. */
  private async assertFolderInRoot(
    folderId: string,
    root: DriveGovernedRoot,
    access: DriveAccessScope,
    signal: AbortSignal,
  ): Promise<void> {
    if (folderId === root.folderId) return;
    const folder = await this.#client.getFile(folderId, signal);
    const owner = await this.#guard.resolveAuthorizedRoot(
      folder,
      access,
      signal,
    );
    if (
      folder.mimeType !== DRIVE_FOLDER_MIME_TYPE ||
      owner === undefined ||
      owner.rootRef !== root.rootRef
    ) {
      throw new DomainError('unauthorized', false, {
        reason: 'placement_folder_outside_area',
      });
    }
  }

  async update(
    request: RoutedUpdate,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    assertActive(signal);
    try {
      const access = this.#guard.snapshotAccess(request.access);
      const target = await this.loadManagedTarget(
        request.providerRecordId,
        request.operationId,
        request.expectedProviderVersion,
        access,
        signal,
        request.integrity,
      );
      const changes = this.applyUpdate(target, request.mutation);
      await this.refreshTarget(target, access, signal);
      const contentHash = hash(changes.content);
      const marker = operationProperties(
        target.file.appProperties,
        request.operationId,
        'update',
        target.root,
        contentHash,
      );
      try {
        await this.#client.updateTextFile(
          {
            fileId: target.file.id,
            ...(changes.title === target.file.name
              ? {}
              : { name: changes.title }),
            ...(changes.content === target.content
              ? {}
              : { content: changes.content }),
            mimeType: target.file.mimeType as 'text/plain' | 'text/markdown',
            appProperties: marker,
          },
          signal,
        );
      } catch (error) {
        return this.mutationFailure(error, request.operationId);
      }
      return await this.verifyMutation(
        target.file.id,
        request.operationId,
        'update',
        access,
        signal,
        { contentHash, title: changes.title },
      );
    } catch (error) {
      throw this.safeMutationError(error);
    }
  }

  async append(
    request: RoutedAppend,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    assertActive(signal);
    try {
      if (!validContent(request.content, false)) {
        throw invalidAppend();
      }
      const access = this.#guard.snapshotAccess(request.access);
      const target = await this.loadManagedTarget(
        request.providerRecordId,
        request.operationId,
        request.expectedProviderVersion,
        access,
        signal,
        request.integrity,
      );
      const content = `${target.content}${request.content}`;
      if (!withinContentLimit(content))
        throw unsupported('drive_content_too_large');
      await this.refreshTarget(target, access, signal);
      const contentHash = hash(content);
      const marker = operationProperties(
        target.file.appProperties,
        request.operationId,
        'append',
        target.root,
        contentHash,
      );
      try {
        await this.#client.updateTextFile(
          {
            fileId: target.file.id,
            content,
            mimeType: target.file.mimeType as 'text/plain' | 'text/markdown',
            appProperties: marker,
          },
          signal,
        );
      } catch (error) {
        return this.mutationFailure(error, request.operationId);
      }
      return await this.verifyMutation(
        target.file.id,
        request.operationId,
        'append',
        access,
        signal,
        { contentHash, title: target.file.name },
      );
    } catch (error) {
      throw this.safeMutationError(error);
    }
  }

  async trash(
    request: RoutedTrash,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    assertActive(signal);
    try {
      const access = this.#guard.snapshotAccess(request.access);
      const target = await this.loadManagedTarget(
        request.providerRecordId,
        request.operationId,
        request.expectedProviderVersion,
        access,
        signal,
        request.integrity,
      );
      await this.refreshTarget(target, access, signal);
      const contentHash = hash(target.content);
      const marker = operationProperties(
        target.file.appProperties,
        request.operationId,
        'trash',
        target.root,
        contentHash,
      );
      try {
        await this.#client.trashFile(
          {
            fileId: target.file.id,
            appProperties: marker,
          },
          signal,
        );
      } catch (error) {
        return this.mutationFailure(error, request.operationId);
      }
      return await this.verifyMutation(
        target.file.id,
        request.operationId,
        'trash',
        access,
        signal,
        { contentHash, title: target.file.name },
      );
    } catch (error) {
      throw this.safeMutationError(error);
    }
  }

  async reconcile(
    request: ReconciliationRequest,
    signal: AbortSignal,
  ): Promise<ReconciliationResult> {
    assertActive(signal);
    let access: DriveAccessScope;
    try {
      access = this.#guard.snapshotAccess(request.access);
    } catch (error) {
      throw this.safeMutationError(error);
    }
    const expectedKey = reconciliationKey(request.operationId);
    if (
      request.reconciliationKey !== undefined &&
      request.reconciliationKey !== expectedKey
    ) {
      return { outcome: 'inconclusive' };
    }

    try {
      if (request.providerRecordId !== undefined) {
        const file = await this.#client.getFile(
          request.providerRecordId,
          signal,
        );
        const root = await this.#guard.resolveAuthorizedRoot(
          file,
          access,
          signal,
          { allowTrashed: request.operation === 'trash' },
        );
        if (root === undefined) return { outcome: 'not_found' };
        return await this.reconciledResult(file, root, request, signal);
      }

      if (request.operation !== 'create') return { outcome: 'inconclusive' };
      const matches = await this.findOperationFiles(
        request.operationId,
        access,
        signal,
      );
      if (matches.length === 0) return { outcome: 'not_found' };
      if (matches.length !== 1) return { outcome: 'inconclusive' };
      const match = matches[0];
      if (match === undefined) return { outcome: 'inconclusive' };
      return await this.reconciledResult(
        match.file,
        match.root,
        request,
        signal,
      );
    } catch (error) {
      if (isAbortError(error)) throw cancellation();
      if (error instanceof DomainError && error.code === 'unauthorized') {
        throw error;
      }
      if (error instanceof DriveClientFailure && error.kind === 'not_found') {
        return { outcome: 'not_found' };
      }
      return { outcome: 'inconclusive' };
    }
  }

  private async reconciledResult(
    file: DriveFileSnapshot,
    root: DriveGovernedRoot,
    request: ReconciliationRequest,
    signal: AbortSignal,
  ): Promise<ReconciliationResult> {
    if (
      !markerMatches(file, request.operationId, request.operation, root) ||
      (request.operation === 'trash' ? !file.trashed : file.trashed)
    ) {
      return { outcome: 'not_found' };
    }
    if (request.operation !== 'trash') {
      if (isFiledFileMimeType(file.mimeType)) {
        if (
          !(await this.bodyMatches(
            file,
            file.appProperties['sim_g_content_sha256'] ?? '',
            signal,
          ))
        ) {
          return { outcome: 'inconclusive' };
        }
      } else {
        await this.readContent(file, signal);
      }
    }
    return { outcome: 'completed', record: reference(file, root) };
  }

  /**
   * Whether the stored body hashes to `expected`: text by its own content;
   * a filed original by Drive's SHA-256, or by its bytes when Drive has not
   * reported one yet.
   */
  private async bodyMatches(
    file: DriveFileSnapshot,
    expected: string,
    signal: AbortSignal,
  ): Promise<boolean> {
    if (!isFiledFileMimeType(file.mimeType)) {
      return hash(await this.readContent(file, signal)) === expected;
    }
    if (file.sha256Checksum !== undefined) {
      return file.sha256Checksum.toLowerCase() === expected;
    }
    const bytes = await this.#client.downloadFile(
      file.id,
      FILED_FILE_MAX_BYTES,
      signal,
    );
    return filedFileSha256(bytes) === expected;
  }

  private async loadManagedTarget(
    providerRecordId: string,
    operation: OperationId,
    expectedVersion: string | undefined,
    access: DriveAccessScope,
    signal: AbortSignal,
    integrity?: TargetIntegrity,
  ): Promise<ManagedTarget> {
    const file = await this.#client.getFile(providerRecordId, signal);
    const root = await this.#guard.resolveAuthorizedRoot(file, access, signal);
    if (root === undefined) throw notFound();
    if (
      file.appProperties['sim_g_operation'] === driveOperationHash(operation)
    ) {
      throw repeatedOperation();
    }
    if (
      expectedVersion !== undefined &&
      expectedVersion !== driveProviderVersion(file)
    ) {
      throw versionConflict();
    }
    if (!mutableMimeTypes.has(file.mimeType)) {
      throw unsupported('drive_mime_type_not_mutable');
    }
    // A text file without the gateway's markers: adoptable (reconciliation).
    if (!mutableTarget(file, root)) {
      throw unsupported('drive_record_not_mutable');
    }
    const content = await this.readContent(file, signal);
    // The body the client read must still be the body here (SR-5).
    if (
      integrity?.contentHash !== undefined &&
      integrity.contentHash !== hash(content)
    ) {
      throw new DomainError('idempotency_conflict', false, {
        reason: 'stale_version',
      });
    }
    return { file, root, content };
  }

  private async refreshTarget(
    target: ManagedTarget,
    access: DriveAccessScope,
    signal: AbortSignal,
  ): Promise<void> {
    const refreshed = await this.#client.getFile(target.file.id, signal);
    const root = await this.#guard.resolveAuthorizedRoot(
      refreshed,
      access,
      signal,
    );
    if (root === undefined || root.rootRef !== target.root.rootRef) {
      throw notFound();
    }
    if (
      driveProviderVersion(refreshed) !== driveProviderVersion(target.file) ||
      refreshed.appProperties['sim_g_content_sha256'] !==
        target.file.appProperties['sim_g_content_sha256'] ||
      !mutableTarget(refreshed, root)
    ) {
      throw versionConflict();
    }
  }

  private applyUpdate(
    target: ManagedTarget,
    mutation: UpdateMutation,
  ): { readonly title: string; readonly content: string } {
    let title = target.file.name;
    let content = target.content;
    if (mutation.mode === 'replace') {
      if (
        !validContent(mutation.replacement.content) ||
        !withinContentLimit(mutation.replacement.content) ||
        (mutation.replacement.title !== undefined &&
          !validMetadata(mutation.replacement.title, 1_024))
      ) {
        throw invalidUpdate();
      }
      title = mutation.replacement.title ?? title;
      content = mutation.replacement.content;
    } else {
      const keys = Object.keys(mutation.patch);
      const hasTitle = Object.hasOwn(mutation.patch, 'title');
      const hasContent = Object.hasOwn(mutation.patch, 'content');
      const titleValue = mutation.patch['title'];
      const contentValue = mutation.patch['content'];
      if (
        keys.length === 0 ||
        keys.some((key) => key !== 'title' && key !== 'content') ||
        (!hasTitle && !hasContent) ||
        (hasTitle && !validMetadata(titleValue, 1_024)) ||
        (hasContent &&
          (!validContent(contentValue) || !withinContentLimit(contentValue)))
      ) {
        throw invalidUpdate();
      }
      if (typeof titleValue === 'string') {
        title = titleValue;
      }
      if (typeof contentValue === 'string') {
        content = contentValue;
      }
    }
    return { title, content };
  }

  private async readContent(
    file: DriveFileSnapshot,
    signal: AbortSignal,
  ): Promise<string> {
    const { content, contentHash } = await this.readBody(file, signal);
    const managedHash = file.appProperties['sim_g_content_sha256'];
    if (managedHash !== undefined && managedHash !== contentHash) {
      throw unavailable('drive_integrity_mismatch');
    }
    return content;
  }

  /** False once a fetch found this version of the PDF without text. */
  private pdfMayBeReadable(file: DriveFileSnapshot): boolean {
    return (
      this.#pdfText !== undefined &&
      this.#pdfsWithoutText.get(file.id) !== driveProviderVersion(file)
    );
  }

  private rememberPdfWithoutText(file: DriveFileSnapshot): void {
    this.#pdfsWithoutText.delete(file.id);
    this.#pdfsWithoutText.set(file.id, driveProviderVersion(file));
    if (this.#pdfsWithoutText.size > PDFS_WITHOUT_TEXT_LIMIT) {
      const oldest = this.#pdfsWithoutText.keys().next().value;
      if (oldest !== undefined) this.#pdfsWithoutText.delete(oldest);
    }
  }

  /**
   * A PDF's text layer as markdown, one `# Page N` heading per page. The
   * downloaded bytes are checked against Drive's checksum before parsing;
   * a scan, or a PDF the reader cannot open, returns its details only.
   */
  private async readPdf(
    file: DriveFileSnapshot,
    root: DriveGovernedRoot,
    reader: PdfTextReader,
    signal: AbortSignal,
  ): Promise<BrainRecord> {
    const link = safeGoogleLink(file.webViewLink);
    const detailsOnly = (reason: BodyUnavailableReason) =>
      mapDriveUnreadableRecord(file, root, reason, link);
    if (contentSizeTooLarge(file, DRIVE_MAX_PDF_BYTES)) {
      return detailsOnly('file_too_large');
    }
    let bytes: Uint8Array;
    try {
      bytes = await this.#client.downloadFile(
        file.id,
        DRIVE_MAX_PDF_BYTES,
        signal,
      );
    } catch (error) {
      if (error instanceof DriveClientFailure && error.kind === 'too_large') {
        return detailsOnly('file_too_large');
      }
      throw error;
    }
    if (
      file.sha256Checksum !== undefined &&
      /^[a-f0-9]{64}$/u.test(file.sha256Checksum) &&
      file.sha256Checksum !== createHash('sha256').update(bytes).digest('hex')
    ) {
      throw unavailable('drive_integrity_mismatch');
    }
    assertActive(signal);
    const text = await reader.read(bytes, signal);
    if (text.kind !== 'text') {
      this.rememberPdfWithoutText(file);
      return detailsOnly(
        text.kind === 'no_text' ? 'no_text_layer' : 'pdf_not_readable',
      );
    }
    this.#pdfsWithoutText.delete(file.id);
    return {
      ...mapDriveRecord(file, root, text.markdown, 'text/markdown'),
      readable: true,
    };
  }

  /** The decoded body and its hash, checked only against Drive's checksum. */
  private async readBody(
    file: DriveFileSnapshot,
    signal: AbortSignal,
  ): Promise<{ readonly content: string; readonly contentHash: string }> {
    if (contentSizeTooLarge(file)) throw unsupported('drive_content_too_large');
    let bytes: Uint8Array;
    try {
      if (file.mimeType === DRIVE_GOOGLE_DOC_MIME_TYPE) {
        bytes = await this.#client.exportGoogleDocument(
          file.id,
          DRIVE_MAX_CONTENT_BYTES,
          signal,
        );
      } else if (DRIVE_READABLE_MIME_TYPES.has(file.mimeType)) {
        bytes = await this.#client.downloadFile(
          file.id,
          DRIVE_MAX_CONTENT_BYTES,
          signal,
        );
      } else {
        throw unsupported('drive_mime_type_not_readable');
      }
    } catch (error) {
      if (error instanceof DriveClientFailure && error.kind === 'too_large') {
        throw unsupported('drive_content_too_large');
      }
      throw error;
    }
    let content: string;
    try {
      content = new TextDecoder('utf-8', {
        fatal: true,
        ignoreBOM: true,
      }).decode(bytes);
    } catch {
      throw unavailable('drive_content_invalid_utf8');
    }
    const contentHash = hash(content);
    if (
      file.sha256Checksum !== undefined &&
      /^[a-f0-9]{64}$/u.test(file.sha256Checksum) &&
      file.sha256Checksum !== contentHash
    ) {
      throw unavailable('drive_integrity_mismatch');
    }
    return { content, contentHash };
  }

  private async validateRoot(
    root: DriveGovernedRoot,
    access: DriveAccessScope,
    signal: AbortSignal,
  ): Promise<void> {
    const folder = await this.#client.getFile(root.folderId, signal);
    const resolved = await this.#guard.resolveAuthorizedRoot(
      folder,
      access,
      signal,
    );
    if (
      folder.mimeType !== DRIVE_FOLDER_MIME_TYPE ||
      folder.trashed ||
      resolved?.rootRef !== root.rootRef
    ) {
      throw new DriveClientFailure('unavailable');
    }
  }

  private async walkFolders(
    access: DriveAccessScope,
    signal: AbortSignal,
    visit: (work: FolderWork, state: TraversalState) => Promise<boolean>,
    include: (root: DriveGovernedRoot) => boolean = () => true,
  ): Promise<void> {
    const roots = this.#guard.authorizedRoots(access).filter(include);
    const queue: FolderWork[] = [];
    for (const root of roots) {
      await this.validateRoot(root, access, signal);
      queue.push({ folderId: root.folderId, root });
    }
    const visited = new Set<string>();
    const state: TraversalState = { folders: 0, requests: 0, files: 0 };

    while (queue.length > 0) {
      assertActive(signal);
      const work = queue.shift();
      if (work === undefined) break;
      if (visited.has(work.folderId)) continue;
      visited.add(work.folderId);
      state.folders += 1;
      if (state.folders > maxTraversalFolders) {
        throw new DriveClientFailure('unavailable');
      }
      if (!(await visit(work, state))) return;

      const children: FolderWork[] = [];
      await this.pages(
        (pageToken) =>
          this.#client.listChildFolders(
            {
              parentId: work.folderId,
              ...(work.root.sharedDriveId === undefined
                ? {}
                : { sharedDriveId: work.root.sharedDriveId }),
              pageSize,
              ...(pageToken === undefined ? {} : { pageToken }),
            },
            signal,
          ),
        state,
        async (folder) => {
          const root = await this.#guard.resolveAuthorizedRoot(
            folder,
            access,
            signal,
          );
          if (root !== undefined) {
            children.push({ folderId: folder.id, root });
          }
          return true;
        },
      );
      queue.push(...children);
    }
  }

  private async pages(
    fetchPage: (pageToken: string | undefined) => Promise<DriveFilePage>,
    state: TraversalState,
    visit: (file: DriveFileSnapshot) => Promise<boolean>,
  ): Promise<void> {
    const tokens = new Set<string>();
    let token: string | undefined;
    do {
      state.requests += 1;
      if (state.requests > maxListRequests) {
        throw new DriveClientFailure('unavailable');
      }
      const page = await fetchPage(token);
      for (const file of page.files) {
        state.files += 1;
        if (state.files > maxListedFiles) {
          throw new DriveClientFailure('unavailable');
        }
        if (!(await visit(file))) return;
      }
      token = page.nextPageToken;
      if (token !== undefined) {
        if (tokens.has(token)) throw new DriveClientFailure('unavailable');
        tokens.add(token);
      }
    } while (token !== undefined);
  }

  private async findOperationFiles(
    operation: OperationId,
    access: DriveAccessScope,
    signal: AbortSignal,
  ): Promise<readonly { file: DriveFileSnapshot; root: DriveGovernedRoot }[]> {
    const matches: Array<{
      file: DriveFileSnapshot;
      root: DriveGovernedRoot;
    }> = [];
    const seen = new Set<string>();
    await this.walkFolders(access, signal, async (work, state) => {
      await this.pages(
        (pageToken) =>
          this.#client.findChildFilesByOperation(
            {
              parentId: work.folderId,
              ...(work.root.sharedDriveId === undefined
                ? {}
                : { sharedDriveId: work.root.sharedDriveId }),
              operationHash: driveOperationHash(operation),
              pageSize,
              ...(pageToken === undefined ? {} : { pageToken }),
            },
            signal,
          ),
        state,
        async (file) => {
          if (seen.has(file.id)) return true;
          const root = await this.#guard.resolveAuthorizedRoot(
            file,
            access,
            signal,
          );
          if (root !== undefined) {
            seen.add(file.id);
            matches.push({ file, root });
          }
          return matches.length < 2;
        },
      );
      return matches.length < 2;
    });
    return Object.freeze(matches);
  }

  private async verifyMutation(
    fileId: string,
    operation: OperationId,
    kind: MutationKind,
    access: DriveAccessScope,
    signal: AbortSignal,
    expected: { readonly contentHash: string; readonly title: string },
  ): Promise<ProviderMutationResult> {
    try {
      const file = await this.#client.getFile(fileId, signal);
      const folders: string[] = [];
      const root = await this.#guard.resolveAuthorizedRoot(
        file,
        access,
        signal,
        { allowTrashed: kind === 'trash', folders },
      );
      if (
        root === undefined ||
        file.name !== expected.title ||
        !markerMatches(file, operation, kind, root) ||
        file.appProperties['sim_g_content_sha256'] !== expected.contentHash ||
        (kind === 'trash' ? !file.trashed : file.trashed)
      ) {
        return {
          outcome: 'unknown',
          reconciliationKey: reconciliationKey(operation),
        };
      }
      if (kind !== 'trash') {
        if (!(await this.bodyMatches(file, expected.contentHash, signal))) {
          return {
            outcome: 'unknown',
            reconciliationKey: reconciliationKey(operation),
          };
        }
      }
      // The receipt shows the folders under the root, as search and fetch
      // do (Tester's dev QA, 2026-12-15: a filed file's path left out its
      // subfolder).
      return {
        outcome: 'completed',
        record: reference(file, withFolders(root, folders)),
      };
    } catch {
      return {
        outcome: 'unknown',
        reconciliationKey: reconciliationKey(operation),
      };
    }
  }

  private mutationFailure(
    error: unknown,
    operation: OperationId,
  ): ProviderMutationResult {
    if (
      isAbortError(error) ||
      (error instanceof DriveClientFailure && error.kind === 'outcome_unknown')
    ) {
      return {
        outcome: 'unknown',
        reconciliationKey: reconciliationKey(operation),
      };
    }
    throw error;
  }

  private safeReadError(error: unknown): unknown {
    if (error instanceof DomainError) return error;
    if (isAbortError(error)) return cancellation();
    if (error instanceof DriveClientFailure) {
      if (error.kind === 'not_found') return notFound();
      if (error.kind === 'too_large') {
        return unsupported('drive_content_too_large');
      }
      return unavailable('drive_request_failed', error.upstream);
    }
    return unavailable();
  }

  private safeMutationError(error: unknown): unknown {
    if (error instanceof DomainError) return error;
    if (isAbortError(error)) return cancellation();
    if (error instanceof DriveClientFailure) {
      if (error.kind === 'not_found') return notFound();
      if (error.kind === 'version_conflict') return versionConflict();
      if (error.kind === 'too_large') {
        return unsupported('drive_content_too_large');
      }
    }
    return unavailable();
  }
}
