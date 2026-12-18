import { describe, expect, it } from 'vitest';

import { confirmationCompleter } from '../../../src/application/confirmation-completer.js';
import { approvalRequestId } from '../../../src/domain/identifiers.js';
import type { BrainPrincipal } from '../../../src/domain/principal.js';
import {
  brainReadContext,
  brainReadPrincipal,
} from '../../support/brain-read-fixtures.js';

const operator = brainReadPrincipal().principal;
const confirmation = {
  id: 'bcf_synthetic_confirm_000001',
  issuer: 'https://brain-dev.example.invalid',
  clientId: 'synthetic-chatgpt-client',
};

function setup(
  options: {
    principal?: BrainPrincipal | null;
    consumed?: boolean;
    adoptOutcome?: 'adopted' | 'superseded';
  } = {},
) {
  const calls: string[] = [];
  const resolutions: { by: string; issuer: string; subject: string }[] = [];
  const completer = confirmationCompleter({
    principals: {
      getPrincipalById: () =>
        Promise.resolve(
          options.principal === undefined ? operator : options.principal,
        ),
    },
    confirmations: {
      consumeApproval: () => {
        calls.push('consumeApproval');
        return Promise.resolve(options.consumed ?? true);
      },
      consumeReconciliation: () => {
        calls.push('consumeReconciliation');
        return Promise.resolve(options.consumed ?? true);
      },
    },
    operations: {
      resolveApproval: (authenticated, _context, request) => {
        calls.push(`resolve:${request.resolution}`);
        resolutions.push({
          by: authenticated.principal.id,
          issuer: authenticated.identity.issuer,
          subject: authenticated.identity.externalSubject,
        });
        return Promise.resolve({ approvalStatus: 'approved' } as never);
      },
    },
    reconciliation: {
      decide: (_principal, request) => {
        calls.push(`decide:${request.decision}`);
        return Promise.resolve(
          options.adoptOutcome === 'superseded'
            ? { outcome: 'superseded' as const }
            : ({ outcome: 'adopted' } as never),
        );
      },
    },
  });
  return { completer, calls, resolutions };
}

describe('confirmationCompleter (owner decision 2026-12-10)', () => {
  it('consumes the confirmation, then approves as the person who confirmed', async () => {
    const { completer, calls, resolutions } = setup();
    await expect(
      completer.complete(
        { kind: 'approval', approvalRequestId: approvalRequestId('apr_s1') },
        operator.id,
        confirmation,
        brainReadContext('complete_approval'),
      ),
    ).resolves.toBe(true);
    expect(calls).toEqual(['consumeApproval', 'resolve:approve']);
    expect(resolutions).toEqual([
      {
        by: operator.id,
        issuer: confirmation.issuer,
        subject: `confirmation:${confirmation.id}`,
      },
    ]);
  });

  it('does nothing when no confirmed confirmation is left to consume', async () => {
    const { completer, calls } = setup({ consumed: false });
    await expect(
      completer.complete(
        { kind: 'approval', approvalRequestId: approvalRequestId('apr_s1') },
        operator.id,
        confirmation,
        brainReadContext('nothing_to_consume'),
      ),
    ).resolves.toBe(false);
    expect(calls).toEqual(['consumeApproval']);
  });

  it('does nothing for a disabled or missing principal', async () => {
    for (const principal of [
      null,
      { ...operator, status: 'disabled' as const },
    ]) {
      const { completer, calls } = setup({ principal });
      await expect(
        completer.complete(
          { kind: 'reconciliation', findingId: 'rcf_synthetic' },
          operator.id,
          confirmation,
          brainReadContext('inactive'),
        ),
      ).resolves.toBe(false);
      expect(calls).toEqual([]);
    }
  });

  it('adopts a finding, and reports a superseded one as not finished', async () => {
    const adopted = setup();
    await expect(
      adopted.completer.complete(
        { kind: 'reconciliation', findingId: 'rcf_synthetic' },
        operator.id,
        confirmation,
        brainReadContext('adopt'),
      ),
    ).resolves.toBe(true);
    expect(adopted.calls).toEqual(['consumeReconciliation', 'decide:adopt']);

    const superseded = setup({ adoptOutcome: 'superseded' });
    await expect(
      superseded.completer.complete(
        { kind: 'reconciliation', findingId: 'rcf_synthetic' },
        operator.id,
        confirmation,
        brainReadContext('superseded'),
      ),
    ).resolves.toBe(false);
  });
});
