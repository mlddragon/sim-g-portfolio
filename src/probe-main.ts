import { DomainError } from './domain/errors.js';
import {
  loadOneShotRuntime,
  OneShotFailure,
  runOneShot,
  type OneShotDependencies,
} from './runtime/one-shot.js';
import { areaReportLine } from './runtime/root-nesting.js';

/** Everything the probe touches outside the process, injectable for tests. */
export type ProbeDependencies = OneShotDependencies;

const probeTimeoutMs = 120_000;
const safeReasonPattern = /^[a-z][a-z0-9_]{0,95}$/u;

/** A provider or domain refusal's own reason, when it is safe to print. */
export function safeFailureReason(error: unknown): string | undefined {
  if (error instanceof DomainError) {
    const reason: unknown = error.details['reason'];
    return typeof reason === 'string' && safeReasonPattern.test(reason)
      ? reason
      : error.code;
  }
  if (error instanceof TypeError && safeReasonPattern.test(error.message)) {
    return error.message;
  }
  return undefined;
}

/**
 * The non-serving root probe (overnight releases, pre-flight): the gateway's
 * own startup steps up to the governed providers, with no database, no port
 * and no writes. Run as a one-shot container of the image about to be
 * released, with the configuration it will serve, it proves every configured
 * root resolves and sits where the area map allows (startup refuses
 * otherwise). Prints the `brain_area_report` line, then one result line.
 * Resolves 0 when every root is allowed, 1 otherwise.
 */
export function runProbe(dependencies: ProbeDependencies): Promise<number> {
  return runOneShot(
    dependencies,
    {
      timeoutMs: probeTimeoutMs,
      failedMsg: 'probe_failed',
      timeoutReason: 'probe_timeout',
      unexpectedReason: 'unexpected_probe_failure',
      safeReason: safeFailureReason,
    },
    async (signal) => {
      const { runtime, areaMapCommitted } = await loadOneShotRuntime(
        dependencies,
        signal,
      );
      if (runtime.nesting === undefined) {
        throw new OneShotFailure('probe_no_root_report');
      }
      const { startupReport, fingerprint } = runtime.nesting;
      dependencies.stdout.write(
        areaReportLine(startupReport, fingerprint, [], areaMapCommitted),
      );
      const notAllowed = startupReport.entries.filter(
        (entry) => entry.status !== 'allowed',
      ).length;
      if (notAllowed > 0) throw new OneShotFailure('probe_roots_not_allowed');
      return `${JSON.stringify({
        severity: 'INFO',
        msg: 'probe_passed',
        roots: startupReport.entries.length,
        areaMapSha256: fingerprint,
      })}\n`;
    },
  );
}
