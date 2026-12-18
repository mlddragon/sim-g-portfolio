import { createHash } from 'node:crypto';

import { requestId, type RequestId } from './identifiers.js';

/**
 * The request ID a mutation carries in its request context, audit events and
 * logs: derived by the gateway, never the client's own idempotency key.
 *
 * A client chooses its key freely (any printable ASCII up to 512 characters),
 * and in production first use (2026-11-18) one derived it from the note's
 * title, so the raw key can carry record content into long-lived logs (PRD
 * §16, no sensitive content in logs). The raw key stays the idempotency key in
 * PostgreSQL; this digest is stable across retries of one principal's request,
 * so it remains the audit's stable request/correlation ID.
 */
export function mutationRequestId(
  principal: string,
  operation: string,
  clientRequestId: string,
): RequestId {
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        'mutation_request',
        principal,
        operation,
        clientRequestId,
      ]),
    )
    .digest('hex');
  return requestId(`req_${digest}`);
}
