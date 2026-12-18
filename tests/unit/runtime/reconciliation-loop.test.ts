import { describe, expect, it } from 'vitest';

import type { ScanMode } from '../../../src/application/reconciliation-service.js';
import { DomainError } from '../../../src/domain/errors.js';
import { ReconciliationLoop } from '../../../src/runtime/reconciliation-loop.js';

class ManualScheduler {
  readonly pending: { run: () => void; ms: number }[] = [];
  schedule(run: () => void, ms: number): unknown {
    const entry = { run, ms };
    this.pending.push(entry);
    return entry;
  }
  cancel(handle: unknown): void {
    const index = this.pending.indexOf(handle as (typeof this.pending)[number]);
    if (index >= 0) this.pending.splice(index, 1);
  }
  async fire(): Promise<void> {
    const next = this.pending.shift();
    next?.run();
    for (let i = 0; i < 10; i += 1) await Promise.resolve();
  }
}

function setup(failures: Error[] = []) {
  const scheduler = new ManualScheduler();
  const scans: ScanMode[] = [];
  const lines: string[] = [];
  const loop = new ReconciliationLoop(
    {
      runScan: (mode) => {
        scans.push(mode);
        const failure = failures.shift();
        return failure === undefined
          ? Promise.resolve({
              roots: 1,
              complete: true,
              opened: { unmanaged: 0, drifted: 0, unknown_operation: 0 },
            })
          : Promise.reject(failure);
      },
    },
    {
      initialDelayMs: 120_000,
      intervalMs: 6 * 60 * 60_000,
      log: (line) => lines.push(line),
      scheduler,
    },
  );
  return { scheduler, scans, lines, loop };
}

describe('ReconciliationLoop (2026-11-10 design)', () => {
  it('scans two minutes after start, then every interval', async () => {
    const { scheduler, scans, loop } = setup();
    loop.start();
    expect(scheduler.pending.map((entry) => entry.ms)).toEqual([120_000]);
    await scheduler.fire();
    expect(scans).toEqual(['incremental']);
    expect(scheduler.pending.map((entry) => entry.ms)).toEqual([
      6 * 60 * 60_000,
    ]);
    await scheduler.fire();
    expect(scans).toEqual(['incremental', 'incremental']);
  });

  it('logs a failed scan by its fixed reason and tries again next interval', async () => {
    const { scheduler, lines, loop } = setup([
      new DomainError('provider_unavailable', true, {
        reason: 'reconciliation_state_unavailable',
      }),
    ]);
    loop.start();
    await scheduler.fire();
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      {
        severity: 'WARNING',
        msg: 'reconciliation_scan_failed',
        reason: 'reconciliation_state_unavailable',
      },
    ]);
    expect(scheduler.pending.map((entry) => entry.ms)).toEqual([
      6 * 60 * 60_000,
    ]);
  });

  it('stops scheduling on close', async () => {
    const { scheduler, loop } = setup();
    loop.start();
    await loop.close();
    expect(scheduler.pending).toEqual([]);
    loop.start();
    expect(scheduler.pending).toEqual([]);
  });

  it('refuses intervals that would scan too often or never', () => {
    for (const intervalMs of [59 * 60_000, 25 * 60 * 60_000]) {
      expect(
        () =>
          new ReconciliationLoop(
            {
              runScan: () =>
                Promise.reject(new Error('unused synthetic scanner')),
            },
            { initialDelayMs: 1, intervalMs, log: () => undefined },
          ),
      ).toThrow('invalid_reconciliation_loop_options');
    }
  });
});
