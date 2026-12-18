import { describe, expect, it } from 'vitest';

import { SafetyReviewSweepLoop } from '../../../src/runtime/safety-review-sweep.js';

/** Ends lapsed safety reviews each minute (amendment 4.6, SR-9). */
const now = new Date('2042-12-31T00:00:00.000Z');

function manualScheduler() {
  const queued: { run: () => void; ms: number }[] = [];
  return {
    queued,
    scheduler: {
      schedule: (run: () => void, ms: number) => {
        queued.push({ run, ms });
        return queued.length;
      },
      cancel: () => undefined,
    },
  };
}

describe('safety review sweep', () => {
  it('ends lapsed reviews at once, then every minute, logging counts only', async () => {
    const calls: { requestId: string; at: Date }[] = [];
    const lines: string[] = [];
    const { queued, scheduler } = manualScheduler();
    const loop = new SafetyReviewSweepLoop(
      {
        endLapsedReviews: (requestId, at) => {
          calls.push({ requestId, at });
          return Promise.resolve(1);
        },
      },
      { clock: { now: () => now }, log: (line) => lines.push(line), scheduler },
    );

    loop.start();
    expect(queued[0]?.ms).toBe(0);
    queued.shift()?.run();
    await loop.close();

    expect(calls).toHaveLength(1);
    expect(calls[0]?.at).toEqual(now);
    expect(calls[0]?.requestId).toMatch(/^req_safety_review_sweep_[0-9]+$/u);
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      { severity: 'INFO', msg: 'safety_reviews_ended', ended: 1 },
    ]);
  });

  it('logs a failure and keeps going', async () => {
    const lines: string[] = [];
    const { queued, scheduler } = manualScheduler();
    const loop = new SafetyReviewSweepLoop(
      { endLapsedReviews: () => Promise.reject(new Error('synthetic outage')) },
      { clock: { now: () => now }, log: (line) => lines.push(line), scheduler },
    );
    loop.start();
    queued.shift()?.run();
    await new Promise((resolve) => setImmediate(resolve));
    expect(queued[0]?.ms).toBe(60_000);
    await loop.close();
    expect(lines.map((line) => JSON.parse(line) as unknown)).toEqual([
      { severity: 'WARNING', msg: 'safety_review_sweep_failed' },
    ]);
  });
});
