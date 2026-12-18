import { describe, expect, it } from 'vitest';

import {
  verifySafetyReviewAlerting,
  type SafetyReviewAlertingSnapshot,
} from '../../../src/runtime/safety-review-readiness.js';

/**
 * The readiness check for safety review notifications (security review
 * SR-9 item 3, SR-10 item 1, test T-23): it fails when the alert policy, a
 * channel, the locked bucket or the sink is missing or changed. Fictional
 * project and mailboxes; the shapes are what gcloud prints as JSON.
 */
const expected = {
  environment: 'production' as const,
  emails: ['parent-one@example.invalid', 'parent-two@example.invalid'],
  minimumRetentionDays: 3650,
};

function healthy(): SafetyReviewAlertingSnapshot {
  return {
    policies: [
      {
        name: 'projects/synthetic/alertPolicies/111',
        displayName: 'SIM-G production: safety review started',
        enabled: true,
        notificationChannels: [
          'projects/synthetic/notificationChannels/1',
          'projects/synthetic/notificationChannels/2',
        ],
        conditions: [
          {
            conditionMatchedLog: {
              filter:
                'resource.type="gce_instance" AND jsonPayload.logType="family_brain_audit" AND jsonPayload.eventType="safety_review.started"',
            },
          },
        ],
      },
    ],
    channels: [
      {
        name: 'projects/synthetic/notificationChannels/1',
        type: 'email',
        enabled: true,
        labels: { email_address: 'parent-one@example.invalid' },
      },
      {
        name: 'projects/synthetic/notificationChannels/2',
        type: 'email',
        enabled: true,
        labels: { email_address: 'parent-two@example.invalid' },
      },
    ],
    bucket: {
      name: 'projects/synthetic/locations/us-central1/buckets/family-brain-safety-review',
      retentionDays: 3650,
      locked: true,
    },
    sink: {
      name: 'family-brain-safety-review',
      destination:
        'logging.googleapis.com/projects/synthetic/locations/us-central1/buckets/family-brain-safety-review',
      filter:
        'resource.type="gce_instance" AND jsonPayload.logType="family_brain_audit" AND jsonPayload.eventType=~"^safety_review\\\\."',
    },
  };
}

describe('safety review alerting readiness (T-23)', () => {
  it('passes the configuration Terraform creates', () => {
    expect(verifySafetyReviewAlerting(healthy(), expected)).toEqual([]);
  });

  it.each<
    [
      string,
      (snapshot: SafetyReviewAlertingSnapshot) => SafetyReviewAlertingSnapshot,
    ]
  >([
    ['the alert policy is missing', (s) => ({ ...s, policies: [] })],
    [
      'the alert policy is disabled',
      (s) => ({
        ...s,
        policies: s.policies.map((p) => ({ ...p, enabled: false })),
      }),
    ],
    [
      'the alert filter no longer matches safety_review.started',
      (s) => ({
        ...s,
        policies: s.policies.map((p) => ({
          ...p,
          conditions: [
            {
              conditionMatchedLog: { filter: 'jsonPayload.eventType="other"' },
            },
          ],
        })),
      }),
    ],
    [
      'a channel is dropped from the policy',
      (s) => ({
        ...s,
        policies: s.policies.map((p) => ({
          ...p,
          notificationChannels: p.notificationChannels.slice(0, 1),
        })),
      }),
    ],
    ['a channel is missing', (s) => ({ ...s, channels: s.channels.slice(1) })],
    [
      "a channel's address changed",
      (s) => ({
        ...s,
        channels: s.channels.map((c, i) =>
          i === 0
            ? { ...c, labels: { email_address: 'someone@example.invalid' } }
            : c,
        ),
      }),
    ],
    [
      'a channel is disabled',
      (s) => ({
        ...s,
        channels: s.channels.map((c, i) =>
          i === 1 ? { ...c, enabled: false } : c,
        ),
      }),
    ],
    ['the bucket is missing', (s) => ({ ...s, bucket: undefined })],
    [
      'the bucket is not locked',
      (s) => ({
        ...s,
        bucket:
          s.bucket === undefined ? undefined : { ...s.bucket, locked: false },
      }),
    ],
    [
      'the retention is shorter than decided',
      (s) => ({
        ...s,
        bucket:
          s.bucket === undefined
            ? undefined
            : { ...s.bucket, retentionDays: 30 },
      }),
    ],
    ['the sink is missing', (s) => ({ ...s, sink: undefined })],
    [
      'the sink is disabled',
      (s) => ({
        ...s,
        sink: s.sink === undefined ? undefined : { ...s.sink, disabled: true },
      }),
    ],
    [
      'the sink points elsewhere',
      (s) => ({
        ...s,
        sink:
          s.sink === undefined
            ? undefined
            : {
                ...s.sink,
                destination: 'storage.googleapis.com/synthetic-bucket',
              },
      }),
    ],
    [
      'the sink has an exclusion',
      (s) => ({
        ...s,
        sink:
          s.sink === undefined
            ? undefined
            : {
                ...s.sink,
                exclusions: [
                  {
                    name: 'drop',
                    filter: 'jsonPayload.eventType:"safety_review"',
                  },
                ],
              },
      }),
    ],
  ])('fails when %s', (_label, change) => {
    expect(verifySafetyReviewAlerting(change(healthy()), expected)).not.toEqual(
      [],
    );
  });

  it('never prints a mailbox in its findings', () => {
    const snapshot = healthy();
    const findings = verifySafetyReviewAlerting(
      { ...snapshot, channels: snapshot.channels.slice(1) },
      expected,
    );
    expect(findings.join(' ')).not.toContain('@');
  });
});
