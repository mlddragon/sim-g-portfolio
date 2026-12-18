import type { BrainRecordId } from './identifiers.js';

/**
 * Outline and section fetch (Brain adoption amendment 3.5 and 4.5): a model
 * reads a long record's outline, then one section, instead of the whole body.
 */
export const fetchViews = ['full', 'outline', 'section'] as const;
export type FetchView = (typeof fetchViews)[number];

/**
 * Opaque to clients: sealed by the gateway (`FetchReferenceCodec` in
 * `application/fetch-references.ts`, security review SR-5) over the provider
 * version, a hash of what was read, the view, completeness, the principal,
 * the record and an expiry. Writes open it to compare with a fresh read
 * (adopt on first write, amendment 4.3).
 */
export type VersionToken = string & { readonly __brand: 'VersionToken' };

/** The preamble before a record's first heading. */
export const introHeadingRef = 'intro';

/** A provider's heading, before the gateway binds it to a version. */
export interface OutlineEntry {
  readonly headingRef: string;
  /** Empty for the introduction. */
  readonly text: string;
  /** 1 to 3; 0 for the introduction before the first heading. */
  readonly level: 0 | 1 | 2 | 3;
  /** Characters the section's visible text is known to hold. */
  readonly approxChars: number;
  /** True when the section holds nested blocks the outline did not read. */
  readonly hasNestedContent?: boolean;
}

/** What the model gets for one heading. */
export interface OutlineHeading {
  readonly sectionId: string;
  readonly text: string;
  readonly level: 0 | 1 | 2 | 3;
  readonly approxChars: number;
  readonly hasNestedContent: boolean;
}

export interface OutlineChildRecord {
  readonly brainRecordId: BrainRecordId;
  readonly title: string;
}

const markdownHeadingPattern = /^(#{1,3})[ \t]+(.+?)(?:[ \t]+#+)?[ \t]*$/u;
const fencePattern = /^[ \t]{0,3}(`{3,}|~{3,})/u;

interface MarkdownHeadingLine {
  readonly line: number;
  readonly level: 1 | 2 | 3;
  readonly text: string;
}

function markdownHeadings(lines: readonly string[]): MarkdownHeadingLine[] {
  const headings: MarkdownHeadingLine[] = [];
  let fence: string | undefined;
  lines.forEach((line, index) => {
    const fenceMatch = fencePattern.exec(line);
    if (fenceMatch?.[1] !== undefined) {
      const marker = fenceMatch[1];
      if (fence === undefined) fence = marker;
      else if (marker[0] === fence[0] && marker.length >= fence.length) {
        fence = undefined;
      }
      return;
    }
    if (fence !== undefined) return;
    const match = markdownHeadingPattern.exec(line);
    if (match?.[1] === undefined || match[2] === undefined) return;
    headings.push({
      line: index,
      level: match[1].length as 1 | 2 | 3,
      text: match[2].trim(),
    });
  });
  return headings;
}

function sectionLines(
  lines: readonly string[],
  headings: readonly MarkdownHeadingLine[],
  headingRef: string,
): readonly string[] | undefined {
  if (headingRef === introHeadingRef) {
    const end = headings[0]?.line ?? lines.length;
    return lines.slice(0, end);
  }
  const match = /^h([1-9][0-9]{0,5})$/u.exec(headingRef);
  if (match?.[1] === undefined) return undefined;
  const index = Number(match[1]) - 1;
  const heading = headings[index];
  if (heading === undefined) return undefined;
  const next = headings
    .slice(index + 1)
    .find((candidate) => candidate.level <= heading.level);
  return lines.slice(heading.line, next?.line ?? lines.length);
}

/** Headings `#` to `###` outside code fences, plus a non-empty preamble. */
export function markdownOutline(content: string): OutlineEntry[] {
  const lines = content.split('\n');
  const headings = markdownHeadings(lines);
  const entries: OutlineEntry[] = [];
  const intro = markdownSection(content, introHeadingRef);
  if (intro !== undefined && intro.length > 0) {
    entries.push({
      headingRef: introHeadingRef,
      text: '',
      level: 0,
      approxChars: intro.length,
    });
  }
  headings.forEach((heading, index) => {
    const headingRef = `h${String(index + 1)}`;
    entries.push({
      headingRef,
      text: heading.text,
      level: heading.level,
      approxChars: markdownSection(content, headingRef)?.length ?? 0,
    });
  });
  return entries;
}

/** The section's text, trimmed, or undefined when the heading is unknown. */
export function markdownSection(
  content: string,
  headingRef: string,
): string | undefined {
  const lines = content.split('\n');
  const selected = sectionLines(lines, markdownHeadings(lines), headingRef);
  return selected?.join('\n').trim();
}

export interface ViewSlice {
  readonly text: string;
  /** Present when more text follows; the offset to continue from. */
  readonly nextOffset?: number;
}

/**
 * At most `limit` UTF-16 units of `text` from `offset`, cut at the last line
 * break inside the limit when there is one, never inside a surrogate pair.
 */
export function sliceForView(
  text: string,
  offset: number,
  limit: number,
): ViewSlice {
  const rest = text.slice(offset);
  if (rest.length <= limit) return { text: rest };
  let cut = limit;
  const lineBreak = rest.lastIndexOf('\n', limit);
  if (lineBreak > 0) {
    cut = lineBreak;
  } else {
    const code = rest.charCodeAt(cut - 1);
    if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
  }
  const nextStart = rest[cut] === '\n' ? cut + 1 : cut;
  return { text: rest.slice(0, cut), nextOffset: offset + nextStart };
}
