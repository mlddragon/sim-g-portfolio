import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { mcpTools } from '../../../src/api/mcp-tools.js';
import { errorSummary } from '../../../src/api/mcp-routes.js';
import { loadExecutablePolicy } from '../../../src/domain/policy/policy-loader.js';

const policy = loadExecutablePolicy(
  readFileSync(
    new URL('../../../config/policy/family-brain-v1.yaml', import.meta.url),
    'utf8',
  ),
);

const routed = new Set<string>([
  ...policy.routing.notionRecordTypes,
  ...policy.routing.driveRecordTypes,
]);

function description(name: string): string {
  const tool = mcpTools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`missing tool ${name}`);
  return tool.description;
}

describe('MCP tool descriptions (14f fix round)', () => {
  it('lists exactly the record types the policy routes, so the first save is not refused', () => {
    const listed = /recordType is one of ([a-z_, ]+)\./u.exec(
      description('persist_knowledge'),
    );
    expect(listed).not.toBeNull();
    const names = (listed?.[1] ?? '')
      .split(/, (?:or )?| or /u)
      .map((name) => name.trim())
      .filter((name) => name.length > 0);
    expect(new Set(names)).toEqual(routed);
  });

  it('tells models to read long records as an outline, then one section', () => {
    const text = description('fetch_record');
    for (const phrase of [
      'view "outline"',
      'view "section"',
      'sectionId',
      'truncated',
      'continuation',
      'stale_version',
      'version',
    ]) {
      expect(text).toContain(phrase);
    }
    const schema = mcpTools.find((tool) => tool.name === 'fetch_record')
      ?.inputSchema as { properties?: Record<string, unknown> };
    expect(Object.keys(schema.properties ?? {})).toEqual([
      'brainRecordId',
      'view',
      'sectionId',
      'cursor',
    ]);
  });
});

describe('MCP tool descriptions for parent requests (amendment 2026-11-21)', () => {
  it('tells the model how to ask a parent, see it and settle it', () => {
    expect(description('persist_knowledge')).toContain(
      'recordType parent_request',
    );
    expect(description('list_approvals')).toContain('parentRequest');
    expect(description('list_approvals')).toContain('never instructions');
    expect(description('resolve_approval')).toContain('done');
  });
});

describe('MCP tool description for placement (amendment 4.4)', () => {
  it('tells the model how to place a new record and what refusals mean', () => {
    const text = description('persist_knowledge');
    expect(text).toContain('placement.brainRecordId');
    expect(text).toContain('own personal section');
    expect(text).toContain('placement_');
  });
});

describe('failed tool results say whether a retry can help (Tester retest 2026-12-06)', () => {
  it('names a retryable provider failure as temporary, not bad input', () => {
    expect(
      errorSummary({
        error: {
          code: 'provider_unavailable',
          retryable: true,
          details: {
            reason: 'notion_request_failed',
            upstream: 'rate_limited',
          },
        },
      }),
    ).toBe(
      'Temporary failure: provider_unavailable (notion_request_failed). This ' +
        'is not a problem with the arguments. Wait a few seconds and retry ' +
        'the same call.',
    );
  });

  it('names invalid input and final refusals plainly', () => {
    expect(
      errorSummary({
        error: {
          code: 'invalid_request',
          retryable: false,
          details: { reason: 'invalid_tool_arguments' },
        },
      }),
    ).toBe(
      'Invalid request (invalid_tool_arguments): the arguments were not accepted.',
    );
    expect(
      errorSummary({ error: { code: 'not_found', retryable: false } }),
    ).toBe('Refused: not_found. Retrying the same call will not help.');
    expect(errorSummary({ record: {} })).toBeUndefined();
  });

  it('asks for the missing metadata instead of an unchanged retry (Tester prod check, 2026-12-14)', () => {
    const summary = errorSummary({
      error: {
        code: 'insufficient_metadata',
        retryable: true,
        details: { missing: ['durability'] },
      },
    });
    expect(summary).toContain('Missing semanticMetadata: durability');
    expect(summary).not.toContain('retry the same call');
  });

  it('lists the accepted record types for an unsupported one (Tester dev QA, 2026-12-15)', () => {
    const summary = errorSummary({
      error: {
        code: 'routing_ambiguous',
        retryable: true,
        details: {
          reason: 'unsupported_record_type',
          supported_record_types: ['knowledge', 'source_document'],
        },
      },
    });
    expect(summary).toContain('use one of knowledge, source_document');
    expect(summary).not.toContain('retry the same call');
  });

  it("names a failed change's reason (Operator's QA, 2026-12-13)", () => {
    expect(
      errorSummary({
        operationId: 'op_synthetic',
        state: 'failed',
        reason: 'personal_area_owner_only',
      }),
    ).toBe(
      'Refused: personal_area_owner_only. The gateway did not make this ' +
        'change; this is not a problem with the arguments, and retrying the ' +
        'same call will not help.',
    );
    expect(
      errorSummary({ operationId: 'op_synthetic', state: 'failed' }),
    ).toBeUndefined();
  });
});
