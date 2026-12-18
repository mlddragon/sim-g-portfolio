import { describe, expect, it } from 'vitest';

import {
  ParentRequestPurgeLoop,
  parentRequestRetentionDays,
} from '../../../src/runtime/parent-request-purge.js';

const now = new Date('2042-12-31T00:00:00.000Z');

function manualScheduler() {
  const queued: (() => void)[] = [];
  return {
    queued,
    scheduler: {
      schedule: (run: () => void) => {
        queued.push(run);
        return queued.length;
      },
      cancel: () => undefined,
    },
  };
}

describe('parent request text purge (security review SR-13)', () => {
  it('reads the retention period, 30 days by default', () => {
    expect(parentRequestRetentionDays(undefined)).toBe(30);
    expect(parentRequestRetentionDays('7')).toBe(7);
    expect(parentRequestRetentionDays('365')).toBe(365);
    for (const invalid of ['0', '366', '-1', '1.5', ' 7', '07', 'thirty', '']) {
      expect(() => parentRequestRetentionDays(invalid)).toThrow(
        'invalid_parent_request_retention_days',
      );
    }
  });

  it('purges text resolved before the retention period, then repeats', async () => {
    const cutoffs: Date[] = [];
    const lines: string[] = [];
    const { queued, scheduler } = manualScheduler();
    const loop = new ParentRequestPurgeLoop(
      {
        purgeResolvedParentRequestText: (resolvedBefore) => {
          cutoffs.push(resolvedBefore);
          return Promise.resolve(2);
        },
      },
      {
        retentionDays: 30,
        clock: { now: () => now },
        log: (line) => lines.push(line),
        scheduler,
      },
    );

    loop.start();
    queued.shift()?.();
    await loop.close();

    expect(cutoffs).toEqual([new Date('2042-12-01T00:00:00.000Z')]);
    // Counts only: no identifiers or text in the log.
    expect(lines).toEqual([
      '{"severity":"INFO","msg":"parent_requests_purged","purged":2}\n',
    ]);
  });

  it('logs a failure without detail and keeps going', async () => {
    const lines: string[] = [];
    const { queued, scheduler } = manualScheduler();
    const loop = new ParentRequestPurgeLoop(
      {
        purgeResolvedParentRequestText: () =>
          Promise.reject(new Error('synthetic outage with private detail')),
      },
      {
        retentionDays: 30,
        clock: { now: () => now },
        log: (line) => lines.push(line),
        scheduler,
      },
    );

    loop.start();
    queued.shift()?.();
    await new Promise((resolve) => setImmediate(resolve));
    expect(queued).toHaveLength(1);
    await loop.close();
    expect(lines).toEqual([
      '{"severity":"WARNING","msg":"parent_request_purge_failed"}\n',
    ]);
  });

  it('refuses an invalid retention period', () => {
    expect(
      () =>
        new ParentRequestPurgeLoop(
          { purgeResolvedParentRequestText: () => Promise.resolve(0) },
          { retentionDays: 0, clock: { now: () => now }, log: () => undefined },
        ),
    ).toThrow('invalid_parent_request_purge_options');
  });
});
