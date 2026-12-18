/**
 * Production readiness check for safety review notifications (security
 * review SR-9 item 3, T-23). Run by the operator before Phase 3 promotion
 * and after any alerting change, against JSON exported read-only:
 *
 *   gcloud alpha monitoring policies list --format=json > policies.json
 *   gcloud beta monitoring channels list --format=json > channels.json
 *   gcloud logging buckets describe family-brain-safety-review \
 *     --location=<region> --format=json > bucket.json
 *   gcloud logging sinks describe family-brain-safety-review \
 *     --format=json > sink.json
 *
 *   SAFETY_REVIEW_ALERT_EMAILS=<parent one>,<parent two> \
 *   SAFETY_REVIEW_RETENTION_DAYS=<decided days> \
 *   pnpm safety-review:readiness <directory>
 *
 * The mailboxes come from the environment, never from the repository.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import {
  verifySafetyReviewAlerting,
  type SafetyReviewAlertingSnapshot,
} from '../src/runtime/safety-review-readiness.js';

function read(directory: string, name: string): unknown {
  try {
    return JSON.parse(readFileSync(join(directory, name), 'utf8')) as unknown;
  } catch {
    return undefined;
  }
}

const directory = process.argv[2];
const emails = (process.env['SAFETY_REVIEW_ALERT_EMAILS'] ?? '')
  .split(',')
  .map((email) => email.trim())
  .filter((email) => email.length > 0);
const retention = Number(process.env['SAFETY_REVIEW_RETENTION_DAYS'] ?? 'NaN');
const environment =
  process.env['SAFETY_REVIEW_ENVIRONMENT'] === 'development'
    ? 'development'
    : 'production';
if (directory === undefined || !Number.isSafeInteger(retention)) {
  process.stderr.write(
    'usage: SAFETY_REVIEW_ALERT_EMAILS=a,b SAFETY_REVIEW_RETENTION_DAYS=n pnpm safety-review:readiness <directory>\n',
  );
  process.exit(2);
}
const snapshot = {
  policies: (read(directory, 'policies.json') ??
    []) as SafetyReviewAlertingSnapshot['policies'],
  channels: (read(directory, 'channels.json') ??
    []) as SafetyReviewAlertingSnapshot['channels'],
  bucket: read(
    directory,
    'bucket.json',
  ) as SafetyReviewAlertingSnapshot['bucket'],
  sink: read(directory, 'sink.json') as SafetyReviewAlertingSnapshot['sink'],
} satisfies SafetyReviewAlertingSnapshot;
const findings = verifySafetyReviewAlerting(snapshot, {
  environment,
  emails,
  minimumRetentionDays: retention,
});
for (const finding of findings) process.stderr.write(`not ready: ${finding}\n`);
if (findings.length > 0) process.exit(1);
process.stdout.write('safety review alerting: ready\n');
