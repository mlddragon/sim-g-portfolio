import { z } from 'zod';

import { brainRecordId } from '../../domain/identifiers.js';
import type {
  FetchRecordRequest,
  FetchRecordResponse,
  FetchRecordView,
} from '../../domain/operations.js';
import { fetchViews, type OutlineHeading } from '../../domain/record-views.js';
import { opaqueIdentifier } from './identifiers.js';
import { recordBody } from './records.js';

export const fetchRecordBody = z.strictObject({
  brainRecordId: opaqueIdentifier,
  view: z.enum(fetchViews).optional(),
  sectionId: opaqueIdentifier.optional(),
  cursor: opaqueIdentifier.optional(),
});

function view(
  body: z.infer<typeof fetchRecordBody>,
): FetchRecordView | undefined | null {
  if (body.cursor !== undefined) {
    return body.view === undefined && body.sectionId === undefined
      ? { kind: 'continue', cursor: body.cursor }
      : null;
  }
  if (body.view === 'section') {
    return body.sectionId === undefined
      ? null
      : { kind: 'section', sectionId: body.sectionId };
  }
  if (body.sectionId !== undefined) return null;
  return body.view === undefined ? undefined : { kind: body.view };
}

/**
 * Strict: the stable Brain ID plus an optional view; no provider IDs, hints,
 * versions or identity. `sectionId` only with the section view; `cursor`
 * (a continuation) alone.
 */
export function parseFetchRecordBody(
  body: unknown,
): FetchRecordRequest | undefined {
  const parsed = fetchRecordBody.safeParse(body);
  if (!parsed.success) return undefined;
  const requested = view(parsed.data);
  if (requested === null) return undefined;
  return {
    brainRecordId: brainRecordId(parsed.data.brainRecordId),
    ...(requested === undefined ? {} : { view: requested }),
  };
}

function headingBody(heading: OutlineHeading): Record<string, unknown> {
  return {
    sectionId: heading.sectionId,
    text: heading.text,
    level: heading.level,
    approxChars: heading.approxChars,
    hasNestedContent: heading.hasNestedContent,
  };
}

/**
 * Explicit field-by-field projection so nothing unlisted reaches the wire.
 * `requestId` matches the gateway's logs, as search_brain's does.
 */
export function fetchRecordResponseBody(
  response: FetchRecordResponse,
  requestId?: string,
): Record<string, unknown> {
  return {
    ...(requestId === undefined ? {} : { requestId }),
    record: recordBody(response.record),
    view: response.view,
    ...(response.version === undefined ? {} : { version: response.version }),
    truncated: response.truncated,
    ...(response.continuation === undefined
      ? {}
      : { continuation: response.continuation }),
    ...(response.outline === undefined
      ? {}
      : { outline: { headings: response.outline.headings.map(headingBody) } }),
    ...(response.section === undefined
      ? {}
      : { section: headingBody(response.section) }),
    ...(response.childRecords === undefined
      ? {}
      : {
          childRecords: response.childRecords.map((child) => ({
            brainRecordId: child.brainRecordId,
            title: child.title,
          })),
        }),
  };
}
