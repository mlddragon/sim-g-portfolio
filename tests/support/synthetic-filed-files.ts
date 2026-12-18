import { filedFileSha256 } from '../../src/domain/filed-files.js';
import type { FiledFile } from '../../src/domain/filed-files.js';
import { syntheticPdf } from './synthetic-pdf.js';

/** First bytes of each accepted type, padded; fictional content only. */
export const syntheticPngBytes = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]);
export const syntheticJpegBytes = new Uint8Array([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46,
]);

export function syntheticHeifBytes(brand: string): Uint8Array {
  return new Uint8Array([
    0x00,
    0x00,
    0x00,
    0x18,
    ...new TextEncoder().encode(`ftyp${brand}`),
    0x00,
    0x00,
    0x00,
    0x00,
  ]);
}

export function syntheticFiledPdf(): FiledFile {
  const bytes = syntheticPdf([['Synthetic statement for tests']]);
  return { bytes, mimeType: 'application/pdf', sha256: filedFileSha256(bytes) };
}

export function filed(
  bytes: Uint8Array,
  mimeType: FiledFile['mimeType'],
): FiledFile {
  return { bytes, mimeType, sha256: filedFileSha256(bytes) };
}
