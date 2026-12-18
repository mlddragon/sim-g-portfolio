/**
 * Runs as a child process with its own heap cap (see pdf-text.ts):
 * reads the text layer of one PDF with Mozilla's pdf.js and posts back the
 * text of each page. It never renders, runs PDF scripts, loads fonts into
 * the process or fetches anything: the bytes arrive in the message.
 */
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';

import type { PdfWorkerReply, PdfWorkerRequest } from './pdf-text-protocol.js';

// pdf.js prints rendering-polyfill warnings when it loads; text extraction
// never renders, so they are noise in the gateway's logs.
const silent = (): void => undefined;
console.log = silent;
console.warn = silent;
console.info = silent;

const send = process.send?.bind(process);
if (send === undefined) throw new Error('pdf_text_reader_without_parent');

const packageRoot = dirname(
  createRequire(import.meta.url).resolve('pdfjs-dist/package.json'),
);

interface TextItem {
  readonly str?: unknown;
  readonly hasEOL?: unknown;
}

/** An error's class name, bounded; never its message (it may quote text). */
function errorName(error: unknown): string {
  const name =
    typeof error === 'object' && error !== null && 'name' in error
      ? String(error.name)
      : typeof error;
  return name.replace(/[^A-Za-z0-9_]/gu, '').slice(0, 64) || 'unknown';
}

function pageText(items: readonly TextItem[]): string {
  let text = '';
  for (const item of items) {
    if (typeof item.str === 'string') text += item.str;
    if (item.hasEOL === true) text += '\n';
  }
  return text;
}

async function extract(request: PdfWorkerRequest): Promise<PdfWorkerReply> {
  const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
  const loading = pdfjs.getDocument({
    data: request.bytes,
    // No XFA forms, fonts, WebAssembly decoders or fetching: text only.
    // pdf.js 6 has no eval path at all (the 2024 font-eval hole is gone).
    enableXfa: false,
    useWasm: false,
    useWorkerFetch: false,
    disableFontFace: true,
    useSystemFonts: false,
    disableAutoFetch: true,
    disableStream: true,
    stopAtErrors: false,
    verbosity: 0,
    cMapUrl: join(packageRoot, 'cmaps') + '/',
    cMapPacked: true,
    standardFontDataUrl: join(packageRoot, 'standard_fonts') + '/',
  });
  let document;
  try {
    document = await loading.promise;
  } catch (error) {
    const name = errorName(error);
    return name === 'PasswordException'
      ? { kind: 'password_protected' }
      : { kind: 'invalid', cause: `open:${name}` };
  }
  try {
    const pageCount = document.numPages;
    const pages: string[] = [];
    let chars = 0;
    let truncated = false;
    for (let number = 1; number <= pageCount; number += 1) {
      if (number > request.maxPages || chars >= request.maxChars) {
        truncated = true;
        break;
      }
      const page = await document.getPage(number);
      const content = await page.getTextContent();
      const text = pageText(content.items as readonly TextItem[]).slice(
        0,
        request.maxChars - chars,
      );
      chars += text.length;
      pages.push(text);
      page.cleanup();
    }
    return { kind: 'text', pages, pageCount, truncated };
  } catch (error) {
    return { kind: 'invalid', cause: `read:${errorName(error)}` };
  } finally {
    await loading.destroy();
  }
}

process.once('message', (request: PdfWorkerRequest) => {
  extract(request).then(
    (reply) => {
      send(reply);
    },
    (error: unknown) => {
      send({
        kind: 'invalid',
        cause: `worker:${errorName(error)}`,
      } satisfies PdfWorkerReply);
    },
  );
});
