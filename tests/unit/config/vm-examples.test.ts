import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { parseEnvironment } from '../../../src/config/environment.js';

// The VM configuration examples the owner copies onto the data disk must
// parse, and they bind the fetch reference key (security review SR-3, SR-5,
// SR-19), so page-tree writes are not silently left without a stable key.
describe('deploy/vm configuration examples', () => {
  it.each(['development', 'production'] as const)(
    'the %s example parses and configures the fetch reference key',
    (environment) => {
      const raw: unknown = JSON.parse(
        readFileSync(
          new URL(
            `../../../deploy/vm/examples/${environment}/gateway.json`,
            import.meta.url,
          ),
          'utf8',
        ),
      );
      const config = parseEnvironment(raw);
      expect(config.fetchReferences?.keySecret).toEqual({
        environment,
        name: `fetch_reference_key_${environment}`,
      });
    },
  );
});
