import { randomUUID } from 'node:crypto';

import type { Pool } from 'pg';

import { OutboxOAuthAuditRecorder } from './adapters/audit/outbox-oauth-audit-recorder.js';
import { createPostgresPool } from './adapters/state/postgres/pool.js';
import { PostgresOAuthStateStore } from './adapters/state/postgres/postgres-oauth-state-store.js';
import { PostgresOperationalStateStore } from './adapters/state/postgres/postgres-operational-state-store.js';
import { DomainError } from './domain/errors.js';
import { principalId, requestId } from './domain/identifiers.js';
import { migrationConnectionString } from './migration-main.js';
import type { Clock } from './ports/clock.js';
import type {
  GrantRevocationReason,
  GrantSelector,
} from './ports/oauth-state-store.js';

/** Everything the command touches outside the process, injectable for tests. */
export interface OAuthCommandDependencies {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly argv: readonly string[];
  readonly stdout: { write(line: string): unknown };
  readonly stderr: { write(line: string): unknown };
  readonly createPool?: (connectionString: string) => Pool;
  readonly clock?: Clock;
}

class CommandFailure extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

const safeReason = /^[a-z][a-z0-9_]{0,95}$/u;
const sqlState = /^[0-9A-Z]{5}$/u;
const operatorClientId = 'fbg-oauth-cli';
const opaque = /^[\x21-\x7e]{1,128}$/u;

type Command =
  | { readonly kind: 'list' }
  | {
      readonly kind: 'revoke';
      readonly target:
        | { readonly principalKey: string }
        | { readonly grantId: string }
        | { readonly all: true };
      readonly reason: GrantRevocationReason;
    };

/** `list`, or `revoke` with exactly one of --principal, --grant or --all. */
function parse(argv: readonly string[]): Command {
  const [verb, ...rest] = argv;
  if (verb === 'list' && rest.length === 0) return { kind: 'list' };
  if (verb !== 'revoke') throw new CommandFailure('unsupported_oauth_command');
  let target: Command & { kind: 'revoke' } extends { target: infer T }
    ? T | undefined
    : never;
  let reason: GrantRevocationReason = 'operator';
  for (let index = 0; index < rest.length; index += 1) {
    const flag = rest[index];
    const value = rest[index + 1];
    const takeValue = (): string => {
      if (
        value === undefined ||
        !opaque.test(value) ||
        value.startsWith('--')
      ) {
        throw new CommandFailure('invalid_oauth_arguments');
      }
      index += 1;
      return value;
    };
    if (flag === '--restore') {
      reason = 'restore';
      continue;
    }
    if (target !== undefined)
      throw new CommandFailure('invalid_oauth_arguments');
    if (flag === '--all') target = { all: true };
    else if (flag === '--principal') target = { principalKey: takeValue() };
    else if (flag === '--grant') target = { grantId: takeValue() };
    else throw new CommandFailure('invalid_oauth_arguments');
  }
  if (target === undefined) throw new CommandFailure('invalid_oauth_arguments');
  return { kind: 'revoke', target, reason };
}

function failureReason(error: unknown): string {
  if (error instanceof CommandFailure) return error.reason;
  const code: unknown =
    typeof error === 'object' && error !== null
      ? (error as { code?: unknown }).code
      : undefined;
  if (typeof code === 'string' && sqlState.test(code)) {
    return `sqlstate_${code.toLowerCase()}`;
  }
  if (error instanceof DomainError) {
    const reason: unknown = error.details['reason'];
    return typeof reason === 'string' && safeReason.test(reason)
      ? reason
      : error.code;
  }
  if (error instanceof TypeError && safeReason.test(error.message)) {
    return error.message;
  }
  return 'unexpected_oauth_command_failure';
}

/**
 * The operator's ChatGPT connection command (14b design, 5.7), run on the VM
 * as a one-shot container next to PostgreSQL, like the migration command:
 * `list` prints grant IDs, principals and dates only; `revoke` ends grants
 * and records `auth.oauth.grant_revoked`. Never echoes a URL or message.
 */
export async function runOAuthCommand(
  dependencies: OAuthCommandDependencies,
): Promise<number> {
  let pool: Pool | undefined;
  try {
    const command = parse(dependencies.argv);
    const connectionString = migrationConnectionString(
      dependencies.env['GATEWAY_OAUTH_DATABASE_URL'],
    );
    pool = (
      dependencies.createPool ??
      ((url: string) =>
        createPostgresPool({
          connectionString: url,
          applicationName: 'family-brain-gateway-oauth-cli',
          maximumConnections: 1,
        }))
    )(connectionString);
    const grants = new PostgresOAuthStateStore(pool);
    const now = (dependencies.clock ?? { now: () => new Date() }).now();

    if (command.kind === 'list') {
      for (const grant of await grants.listGrants()) {
        dependencies.stdout.write(
          `${JSON.stringify({
            grantId: grant.grantId,
            principal: grant.principalKey,
            clientId: grant.clientId,
            createdAt: grant.createdAt.toISOString(),
            ...(grant.lastUsedAt === undefined
              ? {}
              : { lastUsedAt: grant.lastUsedAt.toISOString() }),
            absoluteExpiresAt: grant.absoluteExpiresAt.toISOString(),
            ...(grant.revokedAt === undefined
              ? {}
              : {
                  revokedAt: grant.revokedAt.toISOString(),
                  revokeReason: grant.revokeReason,
                }),
          })}\n`,
        );
      }
      return 0;
    }

    let selector: GrantSelector;
    let principal: ReturnType<typeof principalId> | undefined;
    if ('principalKey' in command.target) {
      const rows = await pool.query<{ id: string }>(
        'SELECT id FROM principals WHERE principal_key = $1',
        [command.target.principalKey],
      );
      const id = rows.rows[0]?.id;
      if (id === undefined) throw new CommandFailure('unknown_principal');
      principal = principalId(id);
      selector = { principalId: principal };
    } else if ('grantId' in command.target) {
      selector = { grantId: command.target.grantId };
    } else {
      selector = { all: true };
    }
    const count = await grants.revokeGrants(selector, command.reason, now);
    await new OutboxOAuthAuditRecorder(
      new PostgresOperationalStateStore(pool),
    ).record({
      eventType: 'auth.oauth.grant_revoked',
      requestId: requestId(`req_${randomUUID()}`),
      clientId: operatorClientId,
      reasonCode:
        command.reason === 'restore'
          ? 'restore_revoked_all'
          : 'operator_revoked',
      timestamp: now,
      ...(principal === undefined ? {} : { principalId: principal }),
      ...('grantId' in command.target
        ? { grantId: command.target.grantId }
        : {}),
    });
    dependencies.stdout.write(
      `${JSON.stringify({ severity: 'INFO', msg: 'oauth_revoked', count })}\n`,
    );
    return 0;
  } catch (error) {
    dependencies.stderr.write(
      `${JSON.stringify({
        severity: 'ERROR',
        msg: 'oauth_command_failed',
        reason: failureReason(error),
      })}\n`,
    );
    return 1;
  } finally {
    await pool?.end().catch(() => undefined);
  }
}
