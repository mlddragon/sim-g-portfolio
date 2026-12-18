import { createHash } from 'node:crypto';

import { brainRecordId, providerRecordId } from '../../domain/identifiers.js';
import type {
  BodyUnavailableReason,
  BrainRecord,
  BrainRecordSummary,
  CanonicalLocation,
  RecordPolicyMetadata,
  RecordProvenance,
} from '../../domain/records.js';
import {
  DRIVE_GOOGLE_DOC_MIME_TYPE,
  DRIVE_MAX_CONTENT_BYTES,
  DRIVE_MAX_PDF_BYTES,
  DriveClientFailure,
  type DriveFileSnapshot,
} from './drive-client.js';
import type { DriveGovernedRoot } from './drive-root-guard.js';

/** Non-Google file types whose bytes SIM-G reads as UTF-8 text. */
export const DRIVE_READABLE_MIME_TYPES: ReadonlySet<string> = new Set([
  'text/plain',
  'text/markdown',
  'application/json',
]);

export const DRIVE_PDF_MIME_TYPE = 'application/pdf';

/**
 * Whether SIM-G expects to read this file's text, judged from its metadata
 * alone: a Google Doc, a text type, or a PDF when a PDF reader is configured,
 * and within the size cap (5 MiB, or 20 MiB for a PDF). Search cannot see
 * inside the file, so a scanned or damaged PDF is only found out when it is
 * fetched; the fetch result is final (Tester's QA, 2026-12-09).
 */
export function driveReadable(
  file: DriveFileSnapshot,
  pdfReadable = false,
): boolean {
  const pdf = pdfReadable && file.mimeType === DRIVE_PDF_MIME_TYPE;
  if (
    !pdf &&
    file.mimeType !== DRIVE_GOOGLE_DOC_MIME_TYPE &&
    !DRIVE_READABLE_MIME_TYPES.has(file.mimeType)
  ) {
    return false;
  }
  return !overSize(file, pdf ? DRIVE_MAX_PDF_BYTES : DRIVE_MAX_CONTENT_BYTES);
}

function overSize(file: DriveFileSnapshot, maxBytes: number): boolean {
  if (file.size === undefined || !/^[0-9]{1,20}$/u.test(file.size)) {
    return false;
  }
  return BigInt(file.size) > BigInt(maxBytes);
}

function timestamp(value: string): Date {
  const parsed = new Date(value);
  if (!Number.isFinite(parsed.getTime())) {
    throw new DriveClientFailure('unavailable');
  }
  return parsed;
}

function integrityHash(file: DriveFileSnapshot): string | undefined {
  const managed = file.appProperties['sim_g_content_sha256'];
  if (managed !== undefined && /^[a-f0-9]{64}$/u.test(managed)) return managed;
  if (
    file.sha256Checksum !== undefined &&
    /^[a-f0-9]{64}$/u.test(file.sha256Checksum)
  ) {
    return file.sha256Checksum;
  }
  return undefined;
}

/**
 * The concurrency token: the head content revision and the last modification
 * by anyone. Drive's `version` also counts server changes no user makes and
 * moves shortly after the gateway's own writes, so it would refuse the next
 * legitimate operation.
 */
export function driveProviderVersion(file: DriveFileSnapshot): string {
  return file.headRevisionId === undefined
    ? file.modifiedTime
    : `${file.headRevisionId}@${file.modifiedTime}`;
}

function location(
  file: DriveFileSnapshot,
  root: DriveGovernedRoot,
): CanonicalLocation {
  return {
    provider: 'drive',
    containerRef: root.rootRef,
    displayPath: `${root.displayPath} / ${file.name}`,
  };
}

function provenance(file: DriveFileSnapshot): RecordProvenance {
  const hash = integrityHash(file);
  return {
    provider: 'drive',
    providerRecordId: providerRecordId(file.id),
    providerVersion: driveProviderVersion(file),
    createdAt: timestamp(file.createdTime),
    updatedAt: timestamp(file.modifiedTime),
    ...(hash === undefined ? {} : { integrityHash: hash }),
  };
}

function policy(root: DriveGovernedRoot): RecordPolicyMetadata {
  return {
    scope: root.policy.scope,
    sensitivity: root.policy.sensitivity,
    protectedClass: root.policy.protectedClass,
  };
}

export function mapDriveSummary(
  file: DriveFileSnapshot,
  root: DriveGovernedRoot,
  pdfReadable = false,
): BrainRecordSummary {
  const stableId = createHash('sha256')
    .update(file.id)
    .digest('hex')
    .slice(0, 32);
  const excerpt = (file.description ?? file.name).slice(0, 160);
  return {
    brainRecordId: brainRecordId(`brn_drive_${stableId}`),
    title: file.name,
    excerpt,
    canonicalLocation: location(file, root),
    provenance: provenance(file),
    policy: policy(root),
    fileType: file.mimeType,
    readable: driveReadable(file, pdfReadable),
  };
}

export function mapDriveRecord(
  file: DriveFileSnapshot,
  root: DriveGovernedRoot,
  content: string,
  contentType = file.mimeType === DRIVE_GOOGLE_DOC_MIME_TYPE
    ? 'text/plain'
    : file.mimeType,
): BrainRecord {
  return {
    ...mapDriveSummary(file, root),
    content,
    contentType,
  };
}

/**
 * A file whose details SIM-G returns without its body: a type it cannot read,
 * or one over the size cap. `link` is the file's own Google link, already
 * checked to be https on a Google host; the gateway decides who sees it.
 */
export function mapDriveUnreadableRecord(
  file: DriveFileSnapshot,
  root: DriveGovernedRoot,
  reason: BodyUnavailableReason,
  link: string | undefined,
): BrainRecord {
  return {
    ...mapDriveSummary(file, root),
    readable: false,
    content: '',
    contentType: file.mimeType,
    bodyUnavailable: { reason, ...(link === undefined ? {} : { link }) },
  };
}
