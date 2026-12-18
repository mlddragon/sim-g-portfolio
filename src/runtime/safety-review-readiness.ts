/**
 * The production readiness check for safety review notifications (security
 * review SR-9 item 3 and SR-10 item 1; test T-23). The operator exports the
 * live configuration with read-only gcloud commands; this compares it with
 * what Terraform creates and the owner decided. Any finding fails the
 * check. Findings never name a mailbox.
 */
export interface SafetyReviewAlertingSnapshot {
  readonly policies: readonly {
    readonly name: string;
    readonly displayName: string;
    readonly enabled?: boolean;
    readonly notificationChannels: readonly string[];
    readonly conditions: readonly {
      readonly conditionMatchedLog?: { readonly filter?: string };
    }[];
  }[];
  readonly channels: readonly {
    readonly name: string;
    readonly type: string;
    readonly enabled?: boolean;
    readonly labels?: { readonly email_address?: string };
  }[];
  readonly bucket?:
    | {
        readonly name: string;
        readonly retentionDays?: number;
        readonly locked?: boolean;
      }
    | undefined;
  readonly sink?:
    | {
        readonly name: string;
        readonly destination: string;
        readonly filter?: string;
        readonly disabled?: boolean;
        readonly exclusions?: readonly unknown[];
      }
    | undefined;
}

export interface SafetyReviewAlertingExpectation {
  readonly environment: 'production' | 'development';
  /** Both parents' mailboxes, from approved configuration, never committed. */
  readonly emails: readonly string[];
  readonly minimumRetentionDays: number;
}

const bucketId = 'family-brain-safety-review';

export function verifySafetyReviewAlerting(
  snapshot: SafetyReviewAlertingSnapshot,
  expected: SafetyReviewAlertingExpectation,
): string[] {
  const findings: string[] = [];
  const wanted = new Set(expected.emails.map((email) => email.toLowerCase()));
  if (wanted.size !== 2 || expected.emails.length !== 2) {
    findings.push('expected exactly two different parent mailboxes');
  }

  const title = `SIM-G ${expected.environment}: safety review started`;
  const policies = snapshot.policies.filter(
    (policy) => policy.displayName === title,
  );
  const [policy] = policies;
  if (policy === undefined || policies.length !== 1) {
    findings.push(`alert policy "${title}" is missing or repeated`);
  } else {
    if (policy.enabled !== true) findings.push('the alert policy is disabled');
    const filters = policy.conditions.map(
      (condition) => condition.conditionMatchedLog?.filter ?? '',
    );
    if (
      filters.length !== 1 ||
      !filters.every(
        (filter) =>
          filter.includes('jsonPayload.logType="family_brain_audit"') &&
          filter.includes('jsonPayload.eventType="safety_review.started"'),
      )
    ) {
      findings.push(
        'the alert condition no longer matches safety_review.started audit lines',
      );
    }
    const routed = new Set<string>();
    for (const name of policy.notificationChannels) {
      const channel = snapshot.channels.find(
        (candidate) => candidate.name === name,
      );
      const email = channel?.labels?.email_address?.toLowerCase();
      if (
        channel === undefined ||
        channel.type !== 'email' ||
        channel.enabled === false ||
        email === undefined
      ) {
        findings.push(
          `notification channel ${name} is missing, disabled or not email`,
        );
        continue;
      }
      if (!wanted.has(email)) {
        findings.push(
          `notification channel ${name} sends to an unexpected address`,
        );
        continue;
      }
      routed.add(email);
    }
    if (
      routed.size !== wanted.size ||
      [...wanted].some((email) => !routed.has(email))
    ) {
      findings.push('the alert does not email both parents');
    }
  }

  const bucket = snapshot.bucket;
  if (bucket === undefined || !bucket.name.endsWith(`/buckets/${bucketId}`)) {
    findings.push(`log bucket ${bucketId} is missing`);
  } else {
    if (
      bucket.retentionDays === undefined ||
      bucket.retentionDays < expected.minimumRetentionDays
    ) {
      findings.push(
        'the log bucket keeps entries for less than the decided retention',
      );
    }
    if (expected.environment === 'production' && bucket.locked !== true) {
      findings.push('the log bucket retention is not locked');
    }
  }

  const sink = snapshot.sink;
  if (sink === undefined) {
    findings.push(`log sink ${bucketId} is missing`);
  } else {
    if (sink.disabled === true) findings.push('the log sink is disabled');
    if (!sink.destination.endsWith(`/buckets/${bucketId}`)) {
      findings.push('the log sink does not write to the safety review bucket');
    }
    if (
      sink.filter === undefined ||
      !sink.filter.includes('jsonPayload.logType="family_brain_audit"') ||
      !sink.filter.includes('safety_review')
    ) {
      findings.push(
        'the log sink filter no longer selects safety_review.* lines',
      );
    }
    if ((sink.exclusions ?? []).length > 0) {
      findings.push('the log sink has exclusions');
    }
  }
  return findings;
}
