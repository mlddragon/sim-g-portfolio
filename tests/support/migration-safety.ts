/**
 * Release safety of a migration (overnight releases, part 4). An unattended
 * release rolls back by restarting the previous gateway on the migrated
 * database, so a migration in a window release must leave the schema usable
 * by the previous gateway: additive only. A migration that is not carries,
 * on a line of its own, `-- release: attended (<why>)`, and Promote then
 * refuses to stage it for the window (it goes out with `when: now` while
 * the owner watches).
 */
const attendedHeader = /^-- release: attended \(.+\)$/mu;

/** Statements an older gateway may not survive. */
const unsafe: readonly { readonly reason: string; readonly pattern: RegExp }[] =
  [
    { reason: 'drop_table', pattern: /\bdrop\s+table\b/iu },
    { reason: 'drop_column', pattern: /\bdrop\s+column\b/iu },
    { reason: 'rename', pattern: /\brename\b/iu },
    {
      reason: 'change_type',
      pattern: /\balter\s+column\s+\S+\s+(set\s+data\s+)?type\b/iu,
    },
    { reason: 'set_not_null', pattern: /\bset\s+not\s+null\b/iu },
    { reason: 'truncate', pattern: /\btruncate\b/iu },
    { reason: 'drop_view', pattern: /\bdrop\s+(materialized\s+)?view\b/iu },
    { reason: 'drop_function', pattern: /\bdrop\s+(function|procedure)\b/iu },
  ];

function statements(sql: string): readonly string[] {
  return sql
    .replace(/--[^\n]*/gu, '')
    .replace(/\/\*[\s\S]*?\*\//gu, '')
    .split(';')
    .map((statement) => statement.trim())
    .filter((statement) => statement.length > 0);
}

/** A column added NOT NULL with no default fails the older gateway's inserts. */
function requiredColumnWithoutDefault(statement: string): boolean {
  return statement
    .split(/\badd\s+column\b/iu)
    .slice(1)
    .some((column) => {
      // The column's own definition: up to the next clause of the statement.
      const definition = column.split(/,\s*(?:add|drop|alter)\b/iu)[0] ?? '';
      return (
        /(?<!\bis\s+)\bnot\s+null\b/iu.test(definition) &&
        !/\bdefault\b/iu.test(definition)
      );
    });
}

export interface MigrationSafety {
  readonly attended: boolean;
  /** Why it is not additive; empty when it is. */
  readonly reasons: readonly string[];
}

export function migrationSafety(sql: string): MigrationSafety {
  const reasons = new Set<string>();
  for (const statement of statements(sql)) {
    for (const { reason, pattern } of unsafe) {
      if (pattern.test(statement)) reasons.add(reason);
    }
    if (requiredColumnWithoutDefault(statement)) {
      reasons.add('required_column_without_default');
    }
  }
  return { attended: attendedHeader.test(sql), reasons: [...reasons].sort() };
}
