import { describe, expect, it } from 'vitest';

import {
  WorkerPdfTextReader,
  defaultPdfTextLimits,
  pdfTextFromReply,
} from '../../../src/adapters/drive/pdf-text.js';
import { markdownOutline } from '../../../src/domain/record-views.js';
import { syntheticPdf } from '../../support/synthetic-pdf.js';

// Fictional PDFs only, built in memory by tests/support/synthetic-pdf.ts.

describe('PDF text through the reader process', () => {
  it('reads each page under its own heading, so outline and section work', async () => {
    const reader = new WorkerPdfTextReader();
    const result = await reader.read(
      syntheticPdf([
        ['Fictional insurance policy', 'Premium: 42 synthetic dollars'],
        ['Coverage (fictional): tents and stoves'],
      ]),
      new AbortController().signal,
    );

    expect(result).toEqual({
      kind: 'text',
      markdown:
        '# Page 1\n\nFictional insurance policy\nPremium: 42 synthetic dollars\n\n' +
        '# Page 2\n\nCoverage (fictional): tents and stoves\n',
    });
    if (result.kind !== 'text') return;
    expect(markdownOutline(result.markdown).map((entry) => entry.text)).toEqual(
      ['Page 1', 'Page 2'],
    );
  }, 20_000);

  it('says a PDF with no text layer has no text (a scan), and marks scanned pages', async () => {
    const reader = new WorkerPdfTextReader();
    await expect(
      reader.read(syntheticPdf([null, null]), new AbortController().signal),
    ).resolves.toEqual({ kind: 'no_text' });

    const mixed = await reader.read(
      syntheticPdf([['Fictional cover letter'], null]),
      new AbortController().signal,
    );
    expect(mixed.kind).toBe('text');
    expect(mixed.kind === 'text' ? mixed.markdown : '').toContain(
      '# Page 2\n\n_(No text on this page: it may be a scanned image',
    );
  }, 20_000);

  it('never throws for a file that is not a PDF', async () => {
    const reader = new WorkerPdfTextReader();
    await expect(
      reader.read(
        new TextEncoder().encode('not a synthetic pdf at all'),
        new AbortController().signal,
      ),
    ).resolves.toMatchObject({ kind: 'not_readable' });
  }, 20_000);

  it('gives up on a PDF that takes longer than its budget', async () => {
    const reader = new WorkerPdfTextReader({
      ...defaultPdfTextLimits,
      timeoutMs: 1,
    });
    await expect(
      reader.read(
        syntheticPdf([['Fictional slow page']]),
        new AbortController().signal,
      ),
    ).resolves.toEqual({ kind: 'not_readable', cause: 'timeout' });
  }, 20_000);

  it('stops reading at the page cap and says how much it read', async () => {
    const reader = new WorkerPdfTextReader({
      ...defaultPdfTextLimits,
      maxPages: 2,
    });
    const result = await reader.read(
      syntheticPdf([['Fictional one'], ['Fictional two'], ['Fictional three']]),
      new AbortController().signal,
    );
    expect(result.kind === 'text' ? result.markdown : '').toContain(
      '_(SIM-G read 2 of 3 pages; the rest of this PDF was not read.)_',
    );
    expect(result.kind === 'text' ? result.markdown : '').not.toContain(
      'Fictional three',
    );
  }, 20_000);

  it('honours the caller abort', async () => {
    const reader = new WorkerPdfTextReader();
    const controller = new AbortController();
    controller.abort();
    await expect(
      reader.read(syntheticPdf([['Fictional page']]), controller.signal),
    ).rejects.toThrow();
  });
});

describe('PDF text formatting', () => {
  it('escapes lines a markdown outline would read as headings or fences', () => {
    const result = pdfTextFromReply({
      kind: 'text',
      pages: ['# Fictional fake heading\n```\nFictional body'],
      pageCount: 1,
      truncated: false,
    });
    expect(result).toEqual({
      kind: 'text',
      markdown:
        '# Page 1\n\n\\# Fictional fake heading\n\\```\nFictional body\n',
    });
    if (result.kind !== 'text') return;
    expect(markdownOutline(result.markdown)).toHaveLength(1);
  });

  it('treats password-protected and invalid files as not readable', () => {
    expect(pdfTextFromReply({ kind: 'password_protected' })).toEqual({
      kind: 'not_readable',
      cause: 'password_protected',
    });
    expect(pdfTextFromReply({ kind: 'invalid', cause: 'open:Error' })).toEqual({
      kind: 'not_readable',
      cause: 'open:Error',
    });
  });
});
