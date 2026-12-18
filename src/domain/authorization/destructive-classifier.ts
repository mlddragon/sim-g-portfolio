import { z } from 'zod';

import type { BrainOperationName, UpdateMutation } from '../operations.js';
import type { ProtectedClass } from '../records.js';

export type DestructiveClassificationKind =
  | 'NON_DESTRUCTIVE'
  | 'ROUTINE_DESTRUCTIVE'
  | 'HIGH_BLAST_RADIUS'
  | 'PROTECTED_DESTRUCTIVE'
  | 'FORBIDDEN_DESTRUCTIVE';

export interface DestructiveClassification {
  readonly kind: DestructiveClassificationKind;
  readonly reasonCode: string;
}

export interface DestructiveClassificationInput {
  readonly operation: BrainOperationName;
  readonly updateMutation?: UpdateMutation;
  readonly targetCount: number;
  readonly selection: 'explicit' | 'broad' | 'inferred';
  readonly explicitIntent: boolean;
  readonly protectedClass: ProtectedClass;
  /**
   * The body as the gateway just read it, for a replacement: a replacement
   * that removes most of it is a broad change (security review SR-2, T-6).
   */
  readonly currentContent?: string;
}

export interface DestructiveClassifierOptions {
  /** Share of the current body a routine replacement may remove; default 0.5. */
  readonly maxRemovedFraction?: number;
  /** Bodies shorter than this are never broad; default 280 characters. */
  readonly minimumBodyChars?: number;
}

/**
 * The share of the current body, by characters, in lines the new body no
 * longer contains (each line counted as often as it occurs). Edits anywhere
 * in a long page remove little; a rewrite, or a section sent back as the
 * whole page, removes most of it. Linear in the two lengths.
 */
function removedFraction(current: string, next: string): number {
  const kept = new Map<string, number>();
  for (const line of next.split('\n')) {
    kept.set(line, (kept.get(line) ?? 0) + 1);
  }
  let removed = 0;
  for (const line of current.split('\n')) {
    const left = kept.get(line) ?? 0;
    if (left > 0) {
      kept.set(line, left - 1);
    } else {
      removed += line.length + 1;
    }
  }
  return Math.min(1, removed / Math.max(1, current.length));
}

function result(
  kind: DestructiveClassificationKind,
  reasonCode: string,
): DestructiveClassification {
  return { kind, reasonCode };
}

// Ordinary record edits have a closed semantic shape. Provider fields and
// authorization metadata must never pass through a patch as routine writes.
const updateMutationSchema = z.discriminatedUnion('mode', [
  z.strictObject({
    mode: z.literal('patch'),
    patch: z
      .strictObject({
        title: z.string().min(1).optional(),
        content: z.string().optional(),
      })
      .refine(
        (patch) => patch.title !== undefined || patch.content !== undefined,
      ),
  }),
  z.strictObject({
    mode: z.literal('replace'),
    replacement: z.strictObject({
      title: z.string().min(1).optional(),
      content: z.string(),
    }),
  }),
]);

export class DestructiveClassifier {
  readonly #maxRemovedFraction: number;
  readonly #minimumBodyChars: number;

  constructor(options: DestructiveClassifierOptions = {}) {
    const fraction = options.maxRemovedFraction ?? 0.5;
    const minimum = options.minimumBodyChars ?? 280;
    if (
      !Number.isFinite(fraction) ||
      fraction <= 0 ||
      fraction > 1 ||
      !Number.isSafeInteger(minimum) ||
      minimum < 0
    ) {
      throw new TypeError('invalid_destructive_classifier_options');
    }
    this.#maxRemovedFraction = fraction;
    this.#minimumBodyChars = minimum;
  }

  classify(input: DestructiveClassificationInput): DestructiveClassification {
    if (
      input.operation === 'update_record' &&
      input.updateMutation === undefined
    ) {
      return result('FORBIDDEN_DESTRUCTIVE', 'update_mutation_required');
    }

    let replacementContent: string | undefined;
    if (input.operation === 'update_record') {
      const parsed = updateMutationSchema.safeParse(input.updateMutation);
      if (!parsed.success) {
        return result('FORBIDDEN_DESTRUCTIVE', 'invalid_update_mutation');
      }
      replacementContent =
        parsed.data.mode === 'replace'
          ? parsed.data.replacement.content
          : parsed.data.patch.content;
    }
    // Supplying the entire content field replaces the body even when a client
    // labels it a patch. Apply the same creator/protection rules to both modes.
    const replacement = replacementContent !== undefined;
    const deletion = input.operation === 'delete_record';
    if (!replacement && !deletion) {
      return result(
        'NON_DESTRUCTIVE',
        input.operation === 'update_record'
          ? 'ordinary_update'
          : 'non_destructive_operation',
      );
    }

    if (input.protectedClass === 'legal_hold') {
      return result(
        'FORBIDDEN_DESTRUCTIVE',
        'legal_hold_destructive_forbidden',
      );
    }
    if (input.protectedClass !== 'none') {
      return result(
        'PROTECTED_DESTRUCTIVE',
        `${input.protectedClass}_record_destructive`,
      );
    }

    if (replacementContent?.length === 0) {
      return result('HIGH_BLAST_RADIUS', 'empty_body_replacement');
    }
    if (input.targetCount !== 1) {
      return result('HIGH_BLAST_RADIUS', 'multiple_or_missing_targets');
    }
    if (
      replacementContent !== undefined &&
      input.currentContent !== undefined &&
      input.currentContent.length >= this.#minimumBodyChars &&
      removedFraction(input.currentContent, replacementContent) >
        this.#maxRemovedFraction
    ) {
      return result('HIGH_BLAST_RADIUS', 'broad_content_removal');
    }
    if (input.selection === 'broad') {
      return result('HIGH_BLAST_RADIUS', 'broad_selector');
    }
    if (input.selection === 'inferred') {
      return result('HIGH_BLAST_RADIUS', 'inferred_destructive_intent');
    }
    if (!input.explicitIntent) {
      return result('HIGH_BLAST_RADIUS', 'explicit_intent_required');
    }

    return result(
      'ROUTINE_DESTRUCTIVE',
      deletion ? 'explicit_single_delete' : 'explicit_single_replacement',
    );
  }
}
