import type { AuditEvent } from '../../ports/audit-sink.js';
import type {
  OAuthAuditEvent,
  OAuthAuditRecorder,
} from '../../ports/oauth-audit.js';

/**
 * Records ChatGPT connector events on the existing audit outbox (14b
 * design, section 6), delivered to the audit log like every Brain event.
 * A failed enqueue rejects, so the step that caused it fails closed.
 */
export class OutboxOAuthAuditRecorder implements OAuthAuditRecorder {
  constructor(
    private readonly store: {
      enqueueAuditEvent(event: AuditEvent): Promise<unknown>;
    },
  ) {}

  async record(event: OAuthAuditEvent): Promise<void> {
    await this.store.enqueueAuditEvent({
      eventType: event.eventType,
      requestId: event.requestId,
      clientId: event.clientId,
      timestamp: event.timestamp,
      ...(event.principalId === undefined
        ? {}
        : { principalId: event.principalId }),
      ...(event.grantId === undefined ? {} : { grantId: event.grantId }),
      ...(event.replacedGrantIds === undefined
        ? {}
        : { replacedGrantIds: event.replacedGrantIds }),
      ...(event.confirmationId === undefined
        ? {}
        : { confirmationId: event.confirmationId }),
      ...(event.reasonCode === undefined
        ? {}
        : { reasonCode: event.reasonCode }),
    });
  }
}
