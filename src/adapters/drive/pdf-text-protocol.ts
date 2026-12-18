/** Messages between the PDF reader and its child process. */
export interface PdfWorkerRequest {
  readonly bytes: Uint8Array;
  readonly maxPages: number;
  readonly maxChars: number;
}

export type PdfWorkerReply =
  | {
      readonly kind: 'text';
      /** The text layer of each page read, in order. */
      readonly pages: readonly string[];
      readonly pageCount: number;
      /** True when the page or character cap stopped the read early. */
      readonly truncated: boolean;
    }
  | { readonly kind: 'password_protected' }
  /** `cause`: the error's class name only, never its message. */
  | { readonly kind: 'invalid'; readonly cause?: string };
