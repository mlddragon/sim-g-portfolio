/**
 * Per-operation request body limits, shared by the HTTP routes and the MCP
 * tools so the two transports can never drift apart.
 */
export const operationBodyLimits = {
  search_brain: 16 * 1024,
  fetch_record: 4 * 1024,
  list_approvals: 1024,
  resolve_approval: 8 * 1024,
  // 1 MiB of content plus title, metadata and JSON escaping headroom.
  persist_knowledge: 2 * 1024 * 1024,
  update_record: 2 * 1024 * 1024,
  append_to_record: 2 * 1024 * 1024,
  delete_record: 8 * 1024,
  // A link to the attached file, a note and metadata; never the bytes.
  file_document: 32 * 1024,
} as const;

export type OperationName = keyof typeof operationBodyLimits;

/** The largest operation body; the MCP route's own transport limit. */
export const largestOperationBodyBytes = Math.max(
  ...Object.values(operationBodyLimits),
);
