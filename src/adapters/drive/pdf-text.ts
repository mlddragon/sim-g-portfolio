import { fork } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import type { PdfWorkerReply, PdfWorkerRequest } from './pdf-text-protocol.js';

/**
 * What SIM-G could read from a PDF (owner, 2026-12-08: read and summarize
 * text-based PDFs now; scanned PDFs need OCR, which is not built).
 */
export type PdfText =
  /** Markdown with one `# Page N` heading per page, for outline/section. */
  | { readonly kind: 'text'; readonly markdown: string }
  /** No text layer at all: a scan or a photo saved as PDF. */
  | { readonly kind: 'no_text' }
  /**
   * Password-protected, malformed, too slow or too large to read. `cause`
   * is a bounded diagnostic (an error class name or a limit), never text.
   */
  | { readonly kind: 'not_readable'; readonly cause: string };

/** Reads the text layer of one PDF; never throws for a bad file. */
export interface PdfTextReader {
  read(bytes: Uint8Array, signal: AbortSignal): Promise<PdfText>;
}

export interface PdfTextLimits {
  /** Pages read; later pages are named as not read. */
  readonly maxPages: number;
  /** Characters of text kept across all pages. */
  readonly maxChars: number;
  /** Wall-clock budget for one PDF, inside the fetch deadline. */
  readonly timeoutMs: number;
  /** The reader process's V8 heap cap (the VM is an e2-micro). */
  readonly maxMemoryMb: number;
}

export const defaultPdfTextLimits: PdfTextLimits = Object.freeze({
  maxPages: 300,
  maxChars: 1_000_000,
  timeoutMs: 6_000,
  maxMemoryMb: 160,
});

/** A page with fewer visible characters than this reads as having no text. */
const minimumPageChars = 3;

/**
 * Lines that the gateway's markdown outline would read as a heading or a
 * code fence are escaped, so a PDF's own text never fakes a page boundary.
 */
function escapeLine(line: string): string {
  return /^[ \t]{0,3}(?:#|`{3}|~{3})/u.test(line) ? `\\${line}` : line;
}

function visibleChars(text: string): number {
  return text.replace(/\s+/gu, '').length;
}

/** Formats a worker reply as the record body, or says why there is none. */
export function pdfTextFromReply(reply: PdfWorkerReply): PdfText {
  if (reply.kind === 'password_protected') {
    return { kind: 'not_readable', cause: 'password_protected' };
  }
  if (reply.kind === 'invalid') {
    return { kind: 'not_readable', cause: reply.cause ?? 'invalid' };
  }
  if (reply.pages.every((page) => visibleChars(page) < minimumPageChars)) {
    return reply.truncated
      ? { kind: 'not_readable', cause: 'no_text_within_limits' }
      : { kind: 'no_text' };
  }
  const sections = reply.pages.map((page, index) => {
    const heading = `# Page ${String(index + 1)}`;
    if (visibleChars(page) < minimumPageChars) {
      return (
        `${heading}\n\n` +
        '_(No text on this page: it may be a scanned image, which SIM-G ' +
        'cannot read yet.)_'
      );
    }
    const body = page
      .replace(/\r\n?/gu, '\n')
      .split('\n')
      .map((line) => escapeLine(line.trimEnd()))
      .join('\n')
      .replace(/\n{3,}/gu, '\n\n')
      .trim();
    return `${heading}\n\n${body}`;
  });
  if (reply.truncated) {
    sections.push(
      `_(SIM-G read ${String(reply.pages.length)} of ` +
        `${String(reply.pageCount)} pages; the rest of this PDF was not ` +
        'read.)_',
    );
  }
  return { kind: 'text', markdown: `${sections.join('\n\n')}\n` };
}

function workerEntry(): {
  readonly url: URL;
  readonly execArgv: string[];
  readonly extraHeapMb: number;
} {
  // Compiled, the reader is the sibling .js file and needs well under 40 MB
  // for a small PDF. Under the TypeScript test runner this module is .ts:
  // the reader loads through tsx, which transpiles pdf.js itself (about
  // 200 MB of heap), so only that path gets extra headroom.
  const fromSource = import.meta.url.endsWith('.ts');
  return {
    url: new URL(
      fromSource ? './pdf-text-worker.ts' : './pdf-text-worker.js',
      import.meta.url,
    ),
    execArgv: fromSource ? ['--import', 'tsx'] : [],
    extraHeapMb: fromSource ? 384 : 0,
  };
}

/**
 * Parses each PDF in a fresh child process with its own heap cap and a
 * deadline, one at a time: pdf.js parses untrusted files, and on a 1 GB VM a
 * runaway parse must end in its own process, never stall or crash the
 * gateway. The child gets no environment (no credentials), no stdio and only
 * the bytes; it answers once over IPC and is killed either way.
 */
export class WorkerPdfTextReader implements PdfTextReader {
  readonly #limits: PdfTextLimits;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(limits: PdfTextLimits = defaultPdfTextLimits) {
    this.#limits = limits;
  }

  read(bytes: Uint8Array, signal: AbortSignal): Promise<PdfText> {
    const run = this.#queue.then(() => this.readNow(bytes, signal));
    this.#queue = run.catch(() => undefined);
    return run;
  }

  private readNow(bytes: Uint8Array, signal: AbortSignal): Promise<PdfText> {
    if (signal.aborted) return Promise.reject(abortReason(signal));
    const entry = workerEntry();
    return new Promise<PdfText>((resolve, reject) => {
      const child = fork(fileURLToPath(entry.url), [], {
        execArgv: [
          ...entry.execArgv,
          `--max-old-space-size=${String(this.#limits.maxMemoryMb + entry.extraHeapMb)}`,
        ],
        env: { NODE_ENV: process.env['NODE_ENV'] ?? 'production' },
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      });
      let settled = false;
      const finish = (outcome: () => void) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        child.kill('SIGKILL');
        outcome();
      };
      const onAbort = () => {
        finish(() => {
          reject(abortReason(signal));
        });
      };
      const timer = setTimeout(() => {
        finish(() => {
          resolve({ kind: 'not_readable', cause: 'timeout' });
        });
      }, this.#limits.timeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
      child.once('message', (reply: PdfWorkerReply) => {
        finish(() => {
          resolve(pdfTextFromReply(reply));
        });
      });
      // A spawn failure, out of memory, a crash, or an exit without a reply.
      child.once('error', (error: unknown) => {
        const code =
          typeof error === 'object' && error !== null && 'code' in error
            ? String(error.code)
            : 'error';
        finish(() => {
          resolve({
            kind: 'not_readable',
            cause: `reader_failed:${code.replace(/[^A-Za-z0-9_]/gu, '').slice(0, 64)}`,
          });
        });
      });
      child.once('exit', (code: number | null, killed: string | null) => {
        finish(() => {
          resolve({
            kind: 'not_readable',
            cause: `reader_exited:${killed ?? String(code)}`,
          });
        });
      });
      const request: PdfWorkerRequest = {
        bytes: new Uint8Array(bytes),
        maxPages: this.#limits.maxPages,
        maxChars: this.#limits.maxChars,
      };
      child.send(request);
    });
  }
}

function abortReason(signal: AbortSignal): Error {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('Aborted', 'AbortError');
}
