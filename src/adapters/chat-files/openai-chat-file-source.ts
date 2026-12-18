import { DomainError } from '../../domain/errors.js';
import {
  FILED_FILE_MAX_BYTES,
  filedFileSha256,
  sniffFiledFileType,
  type FiledFile,
} from '../../domain/filed-files.js';
import type {
  ChatFileReference,
  ChatFileSource,
} from '../../ports/chat-file-source.js';

/**
 * Where ChatGPT serves attached files. OpenAI does not document one fixed
 * host; these are the ones seen in practice (2026): ChatGPT itself, its
 * user-content host, and its region-named Azure blob accounts. Anything else
 * is refused, so the gateway never fetches an address a caller picked.
 */
const exactHosts = new Set(['chatgpt.com', 'files.oaiusercontent.com']);
const hostPatterns: readonly RegExp[] = [
  /^[a-z0-9-]+\.oaiusercontent\.com$/u,
  /^oaisdmntprn[a-z0-9-]*\.blob\.core\.windows\.net$/u,
];

export const CHAT_FILE_FETCH_TIMEOUT_MS = 10_000;
const maxRedirects = 3;
const maxUrlLength = 8_192;

export function isChatFileHost(hostname: string): boolean {
  const host = hostname.toLowerCase();
  return exactHosts.has(host) || hostPatterns.some((p) => p.test(host));
}

function refuse(reason: string, details: Record<string, string> = {}) {
  return new DomainError('invalid_request', false, { reason, ...details });
}

function unavailable(): DomainError {
  return new DomainError('provider_unavailable', true, {
    reason: 'file_download_failed',
  });
}

function cancelled(): DOMException {
  return new DOMException('File download cancelled', 'AbortError');
}

/** Parses and checks one link; only its host may appear in a refusal. */
function checkedUrl(value: string): URL {
  let url: URL;
  try {
    if (value.length === 0 || value.length > maxUrlLength) throw new Error();
    url = new URL(value);
  } catch {
    throw refuse('file_download_url_invalid');
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.port !== ''
  ) {
    throw refuse('file_download_url_invalid');
  }
  if (!isChatFileHost(url.hostname)) {
    throw refuse('file_download_host_not_allowed', { host: url.hostname });
  }
  return url;
}

export interface OpenAiChatFileSourceOptions {
  /** Test seam; production uses the global fetch. */
  readonly fetchImplementation?: typeof fetch;
  readonly timeoutMs?: number;
}

export class OpenAiChatFileSource implements ChatFileSource {
  readonly #fetch: typeof fetch;
  readonly #timeoutMs: number;

  constructor(options: OpenAiChatFileSourceOptions = {}) {
    this.#fetch = options.fetchImplementation ?? fetch;
    this.#timeoutMs = options.timeoutMs ?? CHAT_FILE_FETCH_TIMEOUT_MS;
  }

  async fetch(
    reference: ChatFileReference,
    signal: AbortSignal,
  ): Promise<FiledFile> {
    if (signal.aborted) throw cancelled();
    let url = checkedUrl(reference.downloadUrl);
    const deadline = AbortSignal.any([
      signal,
      AbortSignal.timeout(this.#timeoutMs),
    ]);
    try {
      for (let hop = 0; ; hop += 1) {
        const response = await this.#fetch(url, {
          method: 'GET',
          redirect: 'manual',
          credentials: 'omit',
          headers: { accept: '*/*' },
          signal: deadline,
        });
        if (response.status >= 300 && response.status < 400) {
          await response.body?.cancel();
          const location = response.headers.get('location');
          if (location === null || hop >= maxRedirects) throw unavailable();
          url = checkedUrl(new URL(location, url).toString());
          continue;
        }
        if (!response.ok) {
          await response.body?.cancel();
          // An expired link is the usual cause; a fresh call gets a new one.
          throw new DomainError('provider_unavailable', true, {
            reason: 'file_download_failed',
            status: String(response.status),
          });
        }
        return await this.read(response);
      }
    } catch (error) {
      if (error instanceof DomainError) throw error;
      signal.throwIfAborted();
      throw unavailable();
    }
  }

  private async read(response: Response): Promise<FiledFile> {
    const declared = Number(response.headers.get('content-length') ?? '0');
    if (Number.isFinite(declared) && declared > FILED_FILE_MAX_BYTES) {
      await response.body?.cancel();
      throw refuse('file_too_large');
    }
    const body = response.body as ReadableStream<Uint8Array> | null;
    if (body === null) throw refuse('file_empty');
    const reader = body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!(value instanceof Uint8Array)) throw unavailable();
      total += value.byteLength;
      if (total > FILED_FILE_MAX_BYTES) {
        await reader.cancel();
        throw refuse('file_too_large');
      }
      chunks.push(value);
    }
    if (total === 0) throw refuse('file_empty');
    const bytes = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    const mimeType = sniffFiledFileType(bytes);
    if (mimeType === undefined) throw refuse('file_type_not_supported');
    return Object.freeze({ bytes, mimeType, sha256: filedFileSha256(bytes) });
  }
}
