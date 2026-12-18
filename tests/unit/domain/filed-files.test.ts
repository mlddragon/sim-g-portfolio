import { describe, expect, it } from 'vitest';

import {
  filedFileName,
  sniffFiledFileType,
} from '../../../src/domain/filed-files.js';
import {
  syntheticHeifBytes,
  syntheticJpegBytes,
  syntheticPngBytes,
} from '../../support/synthetic-filed-files.js';
import { syntheticPdf } from '../../support/synthetic-pdf.js';

describe('filed file types (owner, 2026-12-13)', () => {
  it('decides the type from the first bytes only', () => {
    expect(sniffFiledFileType(syntheticPdf([['Synthetic']]))).toBe(
      'application/pdf',
    );
    expect(sniffFiledFileType(syntheticPngBytes)).toBe('image/png');
    expect(sniffFiledFileType(syntheticJpegBytes)).toBe('image/jpeg');
    expect(sniffFiledFileType(syntheticHeifBytes('heic'))).toBe('image/heic');
    expect(sniffFiledFileType(syntheticHeifBytes('heix'))).toBe('image/heic');
    expect(sniffFiledFileType(syntheticHeifBytes('mif1'))).toBe('image/heif');
  });

  it('accepts a PDF header after a little leading junk, as readers do', () => {
    const bytes = new TextEncoder().encode(`${' '.repeat(40)}%PDF-1.4\n`);
    expect(sniffFiledFileType(bytes)).toBe('application/pdf');
    const late = new TextEncoder().encode(`${' '.repeat(1_100)}%PDF-1.4\n`);
    expect(sniffFiledFileType(late)).toBeUndefined();
  });

  it('refuses anything else, whatever it claims to be', () => {
    for (const bytes of [
      new Uint8Array(),
      new TextEncoder().encode('Synthetic plain text'),
      new TextEncoder().encode('<html>synthetic</html>'),
      new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]), // GIF
      syntheticHeifBytes('mp42'), // an MP4 video
      new Uint8Array([0x50, 0x4b, 0x03, 0x04]), // ZIP / Office
    ]) {
      expect(sniffFiledFileType(bytes)).toBeUndefined();
    }
  });

  it('names the Drive file with the type extension unless it already fits', () => {
    expect(filedFileName('Synthetic statement', 'application/pdf')).toBe(
      'Synthetic statement.pdf',
    );
    expect(filedFileName('Synthetic statement.PDF', 'application/pdf')).toBe(
      'Synthetic statement.PDF',
    );
    expect(filedFileName('Synthetic photo.jpeg', 'image/jpeg')).toBe(
      'Synthetic photo.jpeg',
    );
    expect(filedFileName('Synthetic photo.png', 'image/jpeg')).toBe(
      'Synthetic photo.png.jpg',
    );
    expect(filedFileName('IMG_0001', 'image/heic')).toBe('IMG_0001.heic');
  });
});
