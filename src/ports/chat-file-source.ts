import type { FiledFile } from '../domain/filed-files.js';

/**
 * A file the person attached in ChatGPT, as ChatGPT passes it to a tool
 * declared with `_meta["openai/fileParams"]` (OpenAI Apps SDK reference,
 * File APIs): a temporary bearer download link and ChatGPT's file ID. The
 * link is a credential: it is fetched once, server side, and never stored,
 * logged or returned.
 */
export interface ChatFileReference {
  readonly downloadUrl: string;
  readonly fileId: string;
}

/**
 * Fetches an attached file's bytes and checks them (owner, 2026-12-13):
 * only from ChatGPT's own file hosts, at most 20 MiB, and only a PDF, PNG,
 * JPEG or HEIC/HEIF by the file's first bytes. Refusals are DomainErrors
 * with a fixed reason; the link never appears in one.
 */
export interface ChatFileSource {
  fetch(reference: ChatFileReference, signal: AbortSignal): Promise<FiledFile>;
}
