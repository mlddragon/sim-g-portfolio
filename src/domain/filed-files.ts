import { createHash } from 'node:crypto';

/**
 * Original files filed into Drive from a chat (owner, 2026-12-13): scans,
 * statements, screenshots and iPhone photos. The type is decided from the
 * file's own first bytes, never from a name or a client-declared type.
 */
export const filedFileMimeTypes = [
  'application/pdf',
  'image/png',
  'image/jpeg',
  'image/heic',
  'image/heif',
] as const;

export type FiledFileMimeType = (typeof filedFileMimeTypes)[number];

/** The same cap SIM-G reads PDFs at (PR 207). */
export const FILED_FILE_MAX_BYTES = 20 * 1024 * 1024;

/** A Drive description is a short note, not a second body. */
export const FILED_FILE_MAX_NOTE_LENGTH = 2_000;

/** At most this many folder names below the area's Drive folder. */
export const FILED_FILE_MAX_FOLDER_DEPTH = 6;
export const FILED_FILE_MAX_FOLDER_NAME_LENGTH = 255;

export interface FiledFile {
  readonly bytes: Uint8Array;
  readonly mimeType: FiledFileMimeType;
  /** SHA-256 (hex) of `bytes`. */
  readonly sha256: string;
}

const extensions: Readonly<Record<FiledFileMimeType, string>> = {
  'application/pdf': '.pdf',
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/heic': '.heic',
  'image/heif': '.heif',
};

const acceptedExtensions: Readonly<
  Record<FiledFileMimeType, readonly string[]>
> = {
  'application/pdf': ['.pdf'],
  'image/png': ['.png'],
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/heic': ['.heic'],
  'image/heif': ['.heif', '.heic'],
};

// ISO base media "ftyp" major brands. HEIC proper (HEVC coded images and
// sequences) and the generic HEIF image brands.
const heicBrands = new Set(['heic', 'heix', 'hevc', 'hevx', 'heim', 'heis']);
const heifBrands = new Set(['mif1', 'msf1']);

const pngSignature = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
/** PDF readers accept a header anywhere in the first 1,024 bytes. */
const pdfHeaderWindow = 1_024;

function ascii(bytes: Uint8Array, start: number, end: number): string {
  return String.fromCharCode(...bytes.subarray(start, end));
}

function startsWith(bytes: Uint8Array, signature: readonly number[]): boolean {
  return (
    bytes.byteLength >= signature.length &&
    signature.every((value, index) => bytes[index] === value)
  );
}

/** The file's type from its own bytes, or undefined when it is not accepted. */
export function sniffFiledFileType(
  bytes: Uint8Array,
): FiledFileMimeType | undefined {
  if (startsWith(bytes, pngSignature)) return 'image/png';
  if (startsWith(bytes, [0xff, 0xd8, 0xff])) return 'image/jpeg';
  if (bytes.byteLength >= 12 && ascii(bytes, 4, 8) === 'ftyp') {
    const brand = ascii(bytes, 8, 12);
    if (heicBrands.has(brand)) return 'image/heic';
    if (heifBrands.has(brand)) return 'image/heif';
    return undefined;
  }
  const window = ascii(bytes, 0, Math.min(bytes.byteLength, pdfHeaderWindow));
  return window.includes('%PDF-') ? 'application/pdf' : undefined;
}

export function filedFileSha256(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function isFiledFileMimeType(
  value: unknown,
): value is FiledFileMimeType {
  return filedFileMimeTypes.some((type) => type === value);
}

/**
 * The Drive name for a filed file: the title, with the type's extension
 * added unless the title already ends in one that fits the type.
 */
export function filedFileName(
  title: string,
  mimeType: FiledFileMimeType,
): string {
  const lower = title.toLowerCase();
  return acceptedExtensions[mimeType].some((extension) =>
    lower.endsWith(extension),
  )
    ? title
    : `${title}${extensions[mimeType]}`;
}

/** Whether a name holds a control character (C0 or DEL). */
export function hasControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0) ?? 0;
    if (codePoint <= 31 || codePoint === 127) return true;
  }
  return false;
}
