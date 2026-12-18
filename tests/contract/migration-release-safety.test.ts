import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { migrationSafety } from '../support/migration-safety.js';

const repository = join(import.meta.dirname, '..', '..');
const migrations = join(repository, 'migrations');

describe('migrations an unattended release can roll back (overnight releases, part 4)', () => {
  it('keeps every migration additive, or marks it attended', () => {
    const offenders = readdirSync(migrations)
      .filter((name) => name.endsWith('.sql'))
      .flatMap((name) => {
        const safety = migrationSafety(
          readFileSync(join(migrations, name), 'utf8'),
        );
        return safety.reasons.length > 0 && !safety.attended
          ? [`${name}: ${safety.reasons.join(', ')}`]
          : [];
      });
    expect(offenders).toEqual([]);
  });

  it('recognizes what an older gateway cannot survive', () => {
    for (const [sql, reason] of [
      ['ALTER TABLE t DROP COLUMN c;', 'drop_column'],
      ['DROP TABLE t;', 'drop_table'],
      ['ALTER TABLE t RENAME COLUMN a TO b;', 'rename'],
      ['ALTER TABLE t ALTER COLUMN c TYPE bigint;', 'change_type'],
      ['ALTER TABLE t ALTER COLUMN c SET DATA TYPE text;', 'change_type'],
      ['ALTER TABLE t ALTER COLUMN c SET NOT NULL;', 'set_not_null'],
      ['TRUNCATE t;', 'truncate'],
      [
        'ALTER TABLE t ADD COLUMN c text NOT NULL;',
        'required_column_without_default',
      ],
    ] as const) {
      expect(migrationSafety(sql).reasons, sql).toContain(reason);
    }
  });

  it('accepts additive changes, and ignores comments', () => {
    for (const sql of [
      'CREATE TABLE t (id text PRIMARY KEY);',
      "ALTER TABLE t ADD COLUMN c text NOT NULL DEFAULT 'x';",
      'ALTER TABLE t ADD COLUMN c text;',
      'ALTER TABLE t ADD COLUMN a uuid, ADD COLUMN b date, ADD CONSTRAINT p CHECK (a IS NOT NULL OR b IS NULL);',
      'CREATE INDEX t_c ON t (c);',
      // Widening a check: the older gateway writes only values it allowed.
      'ALTER TABLE t DROP CONSTRAINT t_check; ALTER TABLE t ADD CONSTRAINT t_check CHECK (c IN (1, 2, 3));',
      '-- we never DROP TABLE here\nCREATE TABLE u (id text);',
    ]) {
      expect(migrationSafety(sql).reasons, sql).toEqual([]);
    }
  });

  it('reads the attended marker only on a line of its own, with a reason', () => {
    expect(
      migrationSafety(
        '-- release: attended (drops the old queue)\nDROP TABLE q;',
      ),
    ).toEqual({ attended: true, reasons: ['drop_table'] });
    expect(
      migrationSafety('-- release: attended\nDROP TABLE q;').attended,
    ).toBe(false);
  });
});
