import type { PrincipalId } from '../domain/identifiers.js';
import type { AuthenticatedPrincipal } from '../domain/principal.js';
import type { RequestContext } from '../domain/request-context.js';
import type { OperationalStateStore } from '../ports/operational-state-store.js';
import type { AuditedBrainOperations } from './audited-brain-operations.js';
import type {
  BrowserConfirmationService,
  CompletableTarget,
  ConfirmationCompleter,
} from './browser-confirmation-service.js';
import type { ReconciliationService } from './reconciliation-service.js';

/** A Confirm press waits at most this long for the provider before giving up. */
const completionTimeoutMs = 20_000;

export interface ConfirmationCompleterDependencies {
  readonly principals: Pick<OperationalStateStore, 'getPrincipalById'>;
  readonly confirmations: Pick<
    BrowserConfirmationService,
    'consumeApproval' | 'consumeReconciliation'
  >;
  readonly operations: Pick<AuditedBrainOperations, 'resolveApproval'>;
  readonly reconciliation?: Pick<ReconciliationService, 'decide'>;
}

/**
 * Confirm finishes approvals and adoptions on the spot (owner decision
 * 2026-12-10). It runs exactly what the model's retry ran: consume this
 * person's confirmation, then resolve as them. Elevated changes are not
 * here: their content only ever travels in the model's own call.
 */
export function confirmationCompleter(
  dependencies: ConfirmationCompleterDependencies,
): ConfirmationCompleter {
  return {
    async complete(
      target: CompletableTarget,
      principalId: PrincipalId,
      confirmation: {
        readonly id: string;
        readonly issuer: string;
        readonly clientId: string;
      },
      context: RequestContext,
    ): Promise<boolean> {
      const principal =
        await dependencies.principals.getPrincipalById(principalId);
      if (principal?.status !== 'active') return false;
      // The person proved themselves with Google on this confirmation; the
      // audit names the confirmation as the credential.
      const authenticated: AuthenticatedPrincipal = {
        principal,
        identity: {
          issuer: confirmation.issuer,
          externalSubject: `confirmation:${confirmation.id}`,
          clientId: confirmation.clientId,
          principalId: principal.id,
          authenticatedAt: context.receivedAt,
        },
      };
      const signal = AbortSignal.timeout(completionTimeoutMs);
      if (target.kind === 'approval') {
        const consumed = await dependencies.confirmations.consumeApproval(
          principal,
          target.approvalRequestId,
          context.receivedAt,
        );
        if (!consumed) return false;
        const resolved = await dependencies.operations.resolveApproval(
          authenticated,
          context,
          {
            approvalRequestId: target.approvalRequestId,
            resolution: 'approve',
          },
          signal,
        );
        return resolved.approvalStatus === 'approved';
      }
      if (dependencies.reconciliation === undefined) return false;
      const consumed = await dependencies.confirmations.consumeReconciliation(
        principal,
        target.findingId,
        context.receivedAt,
      );
      if (!consumed) return false;
      const outcome = await dependencies.reconciliation.decide(
        principal,
        {
          findingId: target.findingId,
          decision: 'adopt',
          requestId: context.requestId,
          clientId: confirmation.clientId,
        },
        signal,
      );
      return outcome.outcome === 'adopted';
    },
  };
}
