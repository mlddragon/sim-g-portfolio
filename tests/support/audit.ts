import type {
  AuditEvent,
  BrainAuditEvent,
} from '../../src/ports/audit-sink.js';

/** Narrows an outbox event to a Brain event; tests here expect only those. */
export function brain(event: AuditEvent): BrainAuditEvent {
  if (!('operation' in event) || !('outcome' in event)) {
    throw new Error(`expected a Brain audit event, got ${event.eventType}`);
  }
  return event;
}
