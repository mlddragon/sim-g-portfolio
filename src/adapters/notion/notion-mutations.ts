import { createHash } from 'node:crypto';

import {
  APIErrorCode,
  isNotionClientError,
  type PageObjectResponse,
} from '@notionhq/client';

import { DomainError } from '../../domain/errors.js';
import {
  brainRecordId,
  operationId,
  providerRecordId,
  type OperationId,
  type ProviderRecordId,
} from '../../domain/identifiers.js';
import type { ProviderMutationReference } from '../../domain/operations.js';
import type {
  BrainRecord,
  BrainScope,
  CanonicalLocation,
  ProtectedClass,
  RecordPolicyMetadata,
  Sensitivity,
} from '../../domain/records.js';
import { brainScopes } from '../../domain/records.js';
import type {
  AdoptionRequest,
  AdoptionResult,
  GatewayMarkerKind,
  MutableKnowledgeProvider,
  ReconciliationRecordDescription,
  RecordInspection,
  WritabilityInspector,
  ProviderAccessScope,
  ReconcilingKnowledgeProvider,
  ViewableKnowledgeProvider,
  ReconciliationCandidate,
  ReconciliationScanPage,
  ReconciliationScanRequest,
  ProviderFetchRequest,
  PlacementResolution,
  ProviderMutationResult,
  ProviderSearchRequest,
  ProviderSearchResponse,
  ProviderViewFetchRequest,
  ProviderViewResult,
  ReconciliationRequest,
  ReconciliationResult,
  RoutedAppend,
  RoutedCreate,
  RoutedTrash,
  RoutedUpdate,
  RecordObservationRequest,
  RecordObservationResult,
  PlannedTargetWrite,
  WriteIntent,
  TargetIntegrity,
} from '../../ports/knowledge-provider.js';
import {
  canonicalNotionId,
  NOTION_API_VERSION,
  type NotionMutationSdkClient,
  type NotionPageSnapshot,
  type NotionRetrievalClient,
} from './notion-client.js';
import { NotionKnowledgeProvider } from './notion-knowledge-provider.js';
import {
  NotionScopeGuard,
  type NotionScopeGuardOptions,
  type NotionGovernedRoot,
} from './notion-scope-guard.js';

const maxConfiguredTargets = 32;
const maxIdentifierLength = 512;
const maxTitleLength = 2_000;
const maxContentBytes = 400_000;
const supportedContentTypes = new Set(['text/markdown', 'text/plain']);
const unsafeObjectKeys = new Set(['__proto__', 'constructor', 'prototype']);
const validScopes = new Set<BrainScope>(brainScopes);
const validSensitivities = new Set<Sensitivity>([
  'family_shared',
  'parent_and_stewardship',
  'restricted',
  'protected',
]);
const validProtectedClasses = new Set<ProtectedClass>([
  'none',
  'protected',
  'legal_hold',
  'governance',
  'security',
]);

export interface NotionMutationPropertyIds {
  readonly title: string;
  readonly operationMarker: string;
  readonly contentType: string;
  readonly contentHash: string;
}

export interface NotionMutationTarget {
  readonly rootRef: string;
  readonly propertyIds: NotionMutationPropertyIds;
}

export interface NotionMutableKnowledgeProviderOptions {
  readonly roots: readonly NotionGovernedRoot[];
  readonly mutationTargets: readonly NotionMutationTarget[];
}

interface MutationTargetSnapshot {
  readonly root: NotionGovernedRoot;
  readonly dataSourceId: string;
  readonly propertyIds: NotionMutationPropertyIds;
}

interface TargetState {
  readonly page: PageObjectResponse;
  readonly target: MutationTargetSnapshot;
  readonly title: string;
  readonly contentType: string;
}

interface ParsedUpdateMutation {
  readonly title?: string;
  readonly content?: string;
}

interface ParsedCreateRequest {
  readonly operationId: OperationId;
  readonly access: ProviderAccessScope;
  readonly title: string;
  readonly content: string;
  readonly contentType: string;
  readonly containerRef: string;
  readonly policy: RecordPolicyMetadata;
  readonly parentRecordId?: string;
}

interface ParsedTargetRequest {
  readonly operationId: OperationId;
  readonly access: ProviderAccessScope;
  readonly providerRecordId: ProviderRecordId;
  readonly expectedProviderVersion?: string;
  readonly integrity?: TargetIntegrity;
}

/** A page in a page tree: no gateway properties, tracked by fingerprint. */
interface TreeTargetState {
  readonly page: PageObjectResponse;
  readonly root: NotionGovernedRoot;
  readonly title: string;
  /** The page's own title property name (Notion accepts the name). */
  readonly titleKey: string;
  readonly parentPageId: string;
}

interface ParsedUpdateRequest extends ParsedTargetRequest {
  readonly mutation: ParsedUpdateMutation;
}

interface ParsedAppendRequest extends ParsedTargetRequest {
  readonly content: string;
}

type ParsedTrashRequest = ParsedTargetRequest;

interface ParsedReconciliationRequest {
  readonly operationId: OperationId;
  readonly operation: ReconciliationRequest['operation'];
  readonly access: ProviderAccessScope;
  readonly providerRecordId?: ProviderRecordId;
  readonly reconciliationKey?: string;
}

interface MutationOptionsSnapshot {
  readonly roots: readonly NotionGovernedRoot[];
  readonly mutationTargets: readonly NotionMutationTarget[];
}

interface ParsedReconciliationKey {
  readonly operation: ReconciliationRequest['operation'];
  readonly operationId: string;
  readonly rootRef: string;
  readonly contentHash: string;
  readonly contentTypeHash: string;
  readonly titleHash: string;
  /** Page-tree writes (SR-6): the body hash before the write. */
  readonly priorContentHash?: string;
}

function cancellation(): DOMException {
  return new DOMException('Provider operation cancelled', 'AbortError');
}

function invalidRequest(reason: string): DomainError {
  return new DomainError('invalid_request', false, { reason });
}

const safeNotionErrorCodes: ReadonlySet<string> = new Set(
  Object.values(APIErrorCode),
);

// The stored body no longer hashes to the gateway's recorded content hash.
function integrityMismatch(): DomainError {
  return new DomainError('provider_unavailable', true, {
    reason: 'notion_content_integrity_mismatch',
  });
}

// Title, content type or content hash changed between the checks and the write.
function targetChanged(): DomainError {
  return new DomainError('provider_unavailable', true, {
    reason: 'notion_target_changed_before_write',
  });
}

// Names the failed step and Notion's closed-set error code, never its message.
function unavailable(
  step?:
    | 'create_lookup'
    | 'create'
    | 'update'
    | 'update_content'
    | 'trash'
    | 'reconcile_lookup'
    | 'reconcile'
    | 'reconcile_content'
    | 'load'
    | 'read_content'
    | 'reconciliation_scan'
    | 'adopt_load'
    | 'describe'
    | 'adopt',
  error?: unknown,
): DomainError {
  const code =
    isNotionClientError(error) && safeNotionErrorCodes.has(error.code)
      ? error.code
      : 'unclassified';
  return new DomainError('provider_unavailable', true, {
    reason:
      step === undefined
        ? 'notion_mutation_request_failed'
        : `notion_mutation_request_failed_${step}_${code}`,
  });
}

function notFound(): DomainError {
  return new DomainError('not_found', false, {
    reason: 'record_not_found',
  });
}

function repeatedOperation(): DomainError {
  return new DomainError('idempotency_conflict', false, {
    reason: 'provider_operation_repeated',
  });
}

function versionConflict(): DomainError {
  return new DomainError('idempotency_conflict', false, {
    reason: 'provider_version_mismatch',
  });
}

// Amendment 4.3: the page changed since the version the client read.
function staleVersion(): DomainError {
  return new DomainError('idempotency_conflict', false, {
    reason: 'stale_version',
  });
}

// Amendment 4.3: a page SIM-G holds no fingerprint for needs the client's version.
function versionRequired(): DomainError {
  return new DomainError('invalid_request', false, {
    reason: 'version_required',
  });
}

// A root page itself, or a typed database row (decision B3, not yet built).
function notWritable(): DomainError {
  return new DomainError('provider_capability_unsupported', false, {
    reason: 'record_not_writable',
  });
}

// Trashing it would trash child pages or databases with it.
function hasChildPages(): DomainError {
  return new DomainError('provider_capability_unsupported', false, {
    reason: 'record_has_child_pages',
  });
}

// SR-2: a full replacement of a structured page loses content; append instead.
function useAppendOrSectionEdit(): DomainError {
  return new DomainError('provider_capability_unsupported', false, {
    reason: 'use_append_or_section_edit',
  });
}

// SR-2: only a token minted by a full, untruncated fetch authorizes a replace.
function fullReadRequired(): DomainError {
  return new DomainError('provider_capability_unsupported', false, {
    reason: 'full_read_required',
  });
}

/**
 * Notion's markdown names a child page, child database, synced block or a
 * block it cannot render with a `<page>`, `<database>`, `<synced_block>` or
 * `<unknown>` tag (security review SR-2). Any such tag, even in text,
 * refuses a replacement or a trash: failing closed costs a manual edit,
 * never a subtree.
 */
function holdsStructure(markdown: string): boolean {
  return /<(page|database|synced_block|unknown)\b/u.test(markdown);
}

function containsControlCharacter(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 31 || codePoint === 127)) {
      return true;
    }
  }
  return false;
}

function validText(
  value: unknown,
  maxLength: number,
  allowEmpty = false,
): value is string {
  return (
    typeof value === 'string' &&
    (allowEmpty || value.length > 0) &&
    value.length <= maxLength &&
    (allowEmpty || value.trim() === value) &&
    !containsControlCharacter(value)
  );
}

function validContent(value: unknown, allowEmpty: boolean): value is string {
  if (
    typeof value !== 'string' ||
    (!allowEmpty && value.length === 0) ||
    value.length > maxContentBytes ||
    !contentWithinBound(value)
  ) {
    return false;
  }
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (
      codePoint !== undefined &&
      ((codePoint <= 31 &&
        codePoint !== 9 &&
        codePoint !== 10 &&
        codePoint !== 13) ||
        codePoint === 127)
    ) {
      return false;
    }
  }
  return true;
}

function validNotionObjectId(value: unknown): value is string {
  return (
    validText(value, maxIdentifierLength) &&
    /^(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/iu.test(
      value,
    )
  );
}

function validConfigurationId(value: unknown): value is string {
  return validText(value, maxIdentifierLength) && !unsafeObjectKeys.has(value);
}

function exactDataObject(
  value: unknown,
  requiredKeys: readonly string[],
  optionalKeys: readonly string[] = [],
): Readonly<Record<string, unknown>> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const prototype = Object.getPrototypeOf(value) as unknown;
  if (prototype !== Object.prototype && prototype !== null) return undefined;

  const allowed = new Set([...requiredKeys, ...optionalKeys]);
  const ownKeys = Reflect.ownKeys(value);
  if (
    ownKeys.some(
      (key) =>
        typeof key !== 'string' ||
        !allowed.has(key) ||
        unsafeObjectKeys.has(key),
    ) ||
    requiredKeys.some((key) => !ownKeys.includes(key))
  ) {
    return undefined;
  }

  const snapshot: Record<string, unknown> = Object.create(null) as Record<
    string,
    unknown
  >;
  for (const key of ownKeys) {
    if (typeof key !== 'string') return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !('value' in descriptor)
    ) {
      return undefined;
    }
    snapshot[key] = descriptor.value;
  }
  return snapshot;
}

function snapshotDenseArray(
  value: unknown,
  maxLength: number,
): readonly unknown[] | undefined {
  if (
    !Array.isArray(value) ||
    Object.getPrototypeOf(value) !== Array.prototype ||
    value.length > maxLength
  ) {
    return undefined;
  }
  const snapshot: unknown[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !('value' in descriptor)
    ) {
      return undefined;
    }
    snapshot.push(descriptor.value);
  }
  if (
    Reflect.ownKeys(value).some(
      (key) =>
        key !== 'length' &&
        (typeof key !== 'string' || !/^(?:0|[1-9][0-9]*)$/u.test(key)),
    )
  ) {
    return undefined;
  }
  return Object.freeze(snapshot);
}

function snapshotAccessCandidate(
  value: unknown,
): ProviderAccessScope | undefined {
  const record = exactDataObject(value, ['brainScopes', 'rootRefs']);
  if (record === undefined) return undefined;
  const scopes = snapshotDenseArray(record['brainScopes'], brainScopes.length);
  const roots = snapshotDenseArray(record['rootRefs'], maxConfiguredTargets);
  if (scopes === undefined || roots === undefined) return undefined;
  return Object.freeze({
    brainScopes: scopes as readonly BrainScope[],
    rootRefs: roots as readonly string[],
  });
}

function snapshotPolicy(value: unknown): RecordPolicyMetadata | undefined {
  const record = exactDataObject(value, [
    'scope',
    'sensitivity',
    'protectedClass',
  ]);
  if (
    record === undefined ||
    typeof record['scope'] !== 'string' ||
    !validScopes.has(record['scope'] as BrainScope) ||
    typeof record['sensitivity'] !== 'string' ||
    !validSensitivities.has(record['sensitivity'] as Sensitivity) ||
    typeof record['protectedClass'] !== 'string' ||
    !validProtectedClasses.has(record['protectedClass'] as ProtectedClass)
  ) {
    return undefined;
  }
  return Object.freeze({
    scope: record['scope'] as BrainScope,
    sensitivity: record['sensitivity'] as Sensitivity,
    protectedClass: record['protectedClass'] as ProtectedClass,
  });
}

function snapshotGovernedRoot(value: unknown): NotionGovernedRoot | undefined {
  const record = exactDataObject(value, [
    'rootRef',
    'notionObject',
    'displayPath',
    'policy',
  ]);
  if (
    record === undefined ||
    !validConfigurationId(record['rootRef']) ||
    !validText(record['displayPath'], maxTitleLength)
  ) {
    return undefined;
  }
  const notionObject = exactDataObject(record['notionObject'], ['kind', 'id']);
  const policy = snapshotPolicy(record['policy']);
  if (
    notionObject === undefined ||
    (notionObject['kind'] !== 'page' &&
      notionObject['kind'] !== 'data_source') ||
    !validNotionObjectId(notionObject['id']) ||
    policy === undefined
  ) {
    return undefined;
  }
  return Object.freeze({
    rootRef: record['rootRef'],
    notionObject: Object.freeze({
      kind: notionObject['kind'],
      id: notionObject['id'],
    }),
    displayPath: record['displayPath'],
    policy,
  });
}

function snapshotMutationTarget(
  value: unknown,
): NotionMutationTarget | undefined {
  const record = exactDataObject(value, ['rootRef', 'propertyIds']);
  if (record === undefined || !validConfigurationId(record['rootRef'])) {
    return undefined;
  }
  const propertyRecord = exactDataObject(record['propertyIds'], [
    'title',
    'operationMarker',
    'contentType',
    'contentHash',
  ]);
  if (propertyRecord === undefined) return undefined;
  const values = [
    propertyRecord['title'],
    propertyRecord['operationMarker'],
    propertyRecord['contentType'],
    propertyRecord['contentHash'],
  ];
  if (
    !values.every(validConfigurationId) ||
    new Set(values).size !== values.length
  ) {
    return undefined;
  }
  return Object.freeze({
    rootRef: record['rootRef'],
    propertyIds: Object.freeze({
      title: propertyRecord['title'] as string,
      operationMarker: propertyRecord['operationMarker'] as string,
      contentType: propertyRecord['contentType'] as string,
      contentHash: propertyRecord['contentHash'] as string,
    }),
  });
}

function snapshotOptions(value: unknown): MutationOptionsSnapshot | undefined {
  const record = exactDataObject(value, ['roots', 'mutationTargets']);
  if (record === undefined) return undefined;
  const rootValues = snapshotDenseArray(record['roots'], maxConfiguredTargets);
  const targetValues = snapshotDenseArray(
    record['mutationTargets'],
    maxConfiguredTargets,
  );
  if (
    rootValues === undefined ||
    rootValues.length === 0 ||
    targetValues === undefined ||
    targetValues.length === 0
  ) {
    return undefined;
  }
  const roots = rootValues.map(snapshotGovernedRoot);
  const targets = targetValues.map(snapshotMutationTarget);
  if (
    roots.some((root) => root === undefined) ||
    targets.some((target) => target === undefined)
  ) {
    return undefined;
  }
  return Object.freeze({
    roots: Object.freeze(roots as NotionGovernedRoot[]),
    mutationTargets: Object.freeze(targets as NotionMutationTarget[]),
  });
}

function parseCreateRequest(value: unknown): ParsedCreateRequest | undefined {
  const request = exactDataObject(
    value,
    [
      'operationId',
      'access',
      'title',
      'content',
      'contentType',
      'canonicalLocation',
      'policy',
    ],
    ['parentRecordId'],
  );
  const parentRecordId = request?.['parentRecordId'];
  if (
    request === undefined ||
    (parentRecordId !== undefined && !validNotionObjectId(parentRecordId)) ||
    !validText(request['operationId'], maxIdentifierLength) ||
    !validText(request['title'], maxTitleLength) ||
    !validContent(request['content'], true) ||
    typeof request['contentType'] !== 'string' ||
    !supportedContentTypes.has(request['contentType'])
  ) {
    return undefined;
  }
  const access = snapshotAccessCandidate(request['access']);
  const location = exactDataObject(
    request['canonicalLocation'],
    ['provider', 'containerRef'],
    ['displayPath'],
  );
  const policy = snapshotPolicy(request['policy']);
  if (
    access === undefined ||
    location === undefined ||
    location['provider'] !== 'notion' ||
    !validText(location['containerRef'], maxIdentifierLength) ||
    (location['displayPath'] !== undefined &&
      !validText(location['displayPath'], maxTitleLength)) ||
    policy === undefined
  ) {
    return undefined;
  }
  return Object.freeze({
    operationId: request['operationId'] as OperationId,
    access,
    title: request['title'],
    content: request['content'],
    contentType: request['contentType'],
    containerRef: location['containerRef'],
    policy,
    ...(typeof parentRecordId === 'string' ? { parentRecordId } : {}),
  });
}

/**
 * Notion stores an appended line as a new block, so it may return its own
 * block separator between the earlier body and the append. Accept only the
 * exact earlier body, then line breaks alone (at most one blank line), then
 * the exact appended text without its leading line breaks.
 */
function landedAsNewBlock(
  held: string,
  earlier: string,
  appended: string,
): boolean {
  const added = appended.replace(/^\n+/u, '');
  if (added.length === 0) return false;
  if (held.startsWith(earlier) && held.endsWith(added)) {
    const separator = held.slice(earlier.length, held.length - added.length);
    if (
      held.length >= earlier.length + added.length &&
      /^\n{0,2}$/u.test(separator)
    ) {
      return true;
    }
  }
  // As Notion renders the bodies back (escapes, list marks, one line break
  // between the appended blocks), still after at most one blank line.
  const shownHeld = unescaped(held);
  const before = unescaped(earlier);
  if (!shownHeld.startsWith(before)) return false;
  const tail = shownHeld.slice(before.length).replace(/^\n{0,2}/u, '');
  const shown = blockLines(unescaped(added));
  return shown.length > 0 && blockLines(tail) === shown;
}

/** Notion's limit for one rich-text item's content. */
const maxHeadingTextLength = 2_000;

/**
 * Notion returns one line break between top-level blocks, whatever blank
 * lines the written body had (Notion's markdown guide: "Retrieved markdown
 * uses a single newline between adjacent top-level blocks"). Used to
 * recognise a dropped leading heading, and to confirm a page-tree create
 * whose body differs only in those separators.
 */
function blockLines(markdown: string): string {
  return markdown.replace(/\n{2,}/gu, '\n').replace(/\n+$/u, '');
}

/**
 * True when two bodies differ only in Notion's line breaks between
 * top-level blocks (and trailing line breaks): the same words in the same
 * blocks.
 */
function separatorsOnly(held: string, intended: string): boolean {
  return rendered(held) === rendered(intended);
}

/**
 * A body as Notion renders it back, for comparison only: blocks one line
 * apart, markdown backslash escapes removed (Notion escapes plain-text
 * characters such as "_" as "\_" on read-back; Tester's prod QA,
 * 2026-12-15: every job-pipeline append with snake_case keys reported
 * outcome_unknown though it saved), and "*" or "+" list markers as "-".
 * Never stored or written.
 */
function rendered(markdown: string): string {
  return blockLines(unescaped(markdown));
}

/** Backslash escapes removed and "*" or "+" list markers shown as "-". */
function unescaped(markdown: string): string {
  return markdown
    .replace(/\\([\\`*_{}[\]()#+\-.!|~<>$=])/gu, '$1')
    .replace(/^(\s*)[*+] /gmu, '$1- ');
}

/**
 * Whether a row's stored content hash names the body Notion holds. Rows
 * SIM-G wrote before 2026-12-14 kept the hash of the body as sent, with
 * blank lines between blocks, which Notion reads back one line break apart
 * (Tester dev QA: every later edit refused as drifted). The hash of that
 * re-spaced body is proof the words and blocks are unchanged.
 */
function storedHashMatches(storedHash: string, held: string): boolean {
  if (hashContent(held) === storedHash) return true;
  const spaced = held.replace(/\n+/gu, '\n\n');
  return (
    hashContent(spaced) === storedHash ||
    hashContent(`${spaced}\n`) === storedHash
  );
}

/** The text of a body's leading "# " heading line, if it starts with one. */
function leadingHeading(
  markdown: string,
): { readonly text: string; readonly rest: string } | undefined {
  const heading = /^# ([^\n]+)(?:\n+|$)/u.exec(markdown);
  if (heading === null) return undefined;
  const text = heading[1]?.trim() ?? '';
  return text.length === 0
    ? undefined
    : { text, rest: markdown.slice(heading[0].length) };
}

/**
 * Notion can strip a leading top-level heading from a new page's body even
 * when the page's title is given (Tester QA3, 2026-12-12; again on dev QA
 * 2026-12-13 with a multi-paragraph body). True only for that loss: the
 * intended body is one "# " line, then the stored body, allowing only
 * Notion's own single line break between blocks.
 */
function droppedLeadingHeading(intended: string, stored: string): boolean {
  const heading = leadingHeading(intended);
  return (
    heading !== undefined &&
    heading.rest.length > 0 &&
    !stored.startsWith('# ') &&
    blockLines(heading.rest) === blockLines(stored)
  );
}

function hashContent(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex');
}

function contentWithinBound(content: string): boolean {
  return Buffer.byteLength(content, 'utf8') <= maxContentBytes;
}

function marker(
  operation: ReconciliationRequest['operation'],
  id: OperationId,
) {
  return `${operation}:${String(id)}`;
}

function textProperty(content: string) {
  return [{ type: 'text' as const, text: { content } }];
}

/** A complete page object with any parent; its properties are not trusted. */
function isNotionPage(value: unknown): value is PageObjectResponse {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Readonly<Record<string, unknown>>;
  const parent = record['parent'];
  const properties = record['properties'];
  return (
    record['object'] === 'page' &&
    validNotionObjectId(record['id']) &&
    validText(record['created_time'], 128) &&
    validText(record['last_edited_time'], 128) &&
    typeof record['in_trash'] === 'boolean' &&
    typeof parent === 'object' &&
    parent !== null &&
    !Array.isArray(parent) &&
    typeof (parent as Readonly<Record<string, unknown>>)['type'] === 'string' &&
    typeof properties === 'object' &&
    properties !== null &&
    !Array.isArray(properties)
  );
}

/** A page whose parent is another page: the Brain's page tree. */
function isTreePage(value: unknown): value is PageObjectResponse & {
  readonly parent: { readonly type: 'page_id'; readonly page_id: string };
} {
  return (
    isNotionPage(value) &&
    value.parent.type === 'page_id' &&
    validNotionObjectId(value.parent.page_id)
  );
}

/** The page's title property: its name and plain text. */
function titleProperty(
  page: PageObjectResponse,
): { readonly key: string; readonly title: string } | undefined {
  const properties: unknown = page.properties;
  if (
    typeof properties !== 'object' ||
    properties === null ||
    Array.isArray(properties)
  ) {
    return undefined;
  }
  for (const [key, value] of Object.entries(properties)) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      continue;
    }
    const property = value as Readonly<Record<string, unknown>>;
    if (property['type'] !== 'title') continue;
    const title = richTextValue(property['title']);
    if (
      title === undefined ||
      !validConfigurationId(key) ||
      title.length > maxTitleLength
    ) {
      return undefined;
    }
    return { key, title };
  }
  return undefined;
}

function treeSnapshot(
  page: PageObjectResponse,
): NotionPageSnapshot | undefined {
  const title = titleProperty(page);
  if (title === undefined) return undefined;
  return snapshotWithTitle(page, title.title);
}

/** The reconciliation key of a create under a page-tree page. */
function pageCreateKey(
  request: ParsedCreateRequest,
  root: NotionGovernedRoot,
): string {
  return createReconciliationKey({
    operation: 'create',
    operationId: request.operationId,
    rootRef: root.rootRef,
    contentHash: hashContent(request.content),
    contentType: request.contentType,
    titleHash: hashContent(request.title),
  });
}

function treeReference(
  page: PageObjectResponse,
  root: NotionGovernedRoot,
  title: string,
  integrityHash: string,
): ProviderMutationReference {
  return {
    provider: 'notion',
    providerRecordId: providerRecordId(page.id),
    providerVersion: page.last_edited_time,
    canonicalLocation: {
      provider: 'notion',
      containerRef: root.rootRef,
      displayPath: `${root.displayPath} / ${title}`,
    },
    integrityHash,
    integrityBasis: 'fingerprint',
  };
}

function parseIntegrity(value: unknown): TargetIntegrity | undefined {
  const record = exactDataObject(value, ['fullRead'], ['contentHash']);
  if (record === undefined) return undefined;
  const contentHash = record['contentHash'];
  const fullRead = record['fullRead'];
  if (
    (contentHash !== undefined &&
      (typeof contentHash !== 'string' ||
        !/^[0-9a-f]{64}$/u.test(contentHash))) ||
    typeof fullRead !== 'boolean'
  ) {
    return undefined;
  }
  return Object.freeze(
    typeof contentHash === 'string' ? { contentHash, fullRead } : { fullRead },
  );
}

function isFullMutationPage(value: unknown): value is PageObjectResponse {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Readonly<Record<string, unknown>>;
  const parent = record['parent'];
  const properties = record['properties'];
  return (
    record['object'] === 'page' &&
    validNotionObjectId(record['id']) &&
    validText(record['created_time'], 128) &&
    validText(record['last_edited_time'], 128) &&
    typeof record['in_trash'] === 'boolean' &&
    typeof parent === 'object' &&
    parent !== null &&
    !Array.isArray(parent) &&
    (parent as Readonly<Record<string, unknown>>)['type'] ===
      'data_source_id' &&
    validNotionObjectId(
      (parent as Readonly<Record<string, unknown>>)['data_source_id'],
    ) &&
    typeof properties === 'object' &&
    properties !== null &&
    !Array.isArray(properties)
  );
}

function richTextValue(items: unknown): string | undefined {
  if (!Array.isArray(items) || items.length > 100) return undefined;
  let text = '';
  for (const candidate of items) {
    const item: unknown = candidate;
    if (
      typeof item !== 'object' ||
      item === null ||
      Array.isArray(item) ||
      !('plain_text' in item) ||
      typeof item.plain_text !== 'string'
    ) {
      return undefined;
    }
    const plainText: string = item.plain_text;
    text += plainText;
    if (!contentWithinBound(text)) return undefined;
  }
  return text;
}

function propertyText(
  page: PageObjectResponse,
  propertyId: string,
  expectedType: 'title' | 'rich_text',
): string | undefined {
  const properties: unknown = page.properties;
  if (
    typeof properties !== 'object' ||
    properties === null ||
    Array.isArray(properties)
  ) {
    return undefined;
  }
  for (const value of Object.values(properties)) {
    if (typeof value !== 'object' || value === null || Array.isArray(value)) {
      continue;
    }
    const property = value as Readonly<Record<string, unknown>>;
    if (property['id'] !== propertyId) continue;
    if (expectedType === 'title' && property['type'] === 'title') {
      return richTextValue(property['title']);
    }
    if (expectedType === 'rich_text' && property['type'] === 'rich_text') {
      return richTextValue(property['rich_text']);
    }
  }
  return undefined;
}

function completeQueryPages(
  value: unknown,
): readonly PageObjectResponse[] | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Readonly<Record<string, unknown>>;
  const status = record['request_status'];
  if (
    record['object'] !== 'list' ||
    record['has_more'] !== false ||
    !Array.isArray(record['results']) ||
    record['results'].length > 2 ||
    (status !== undefined &&
      (typeof status !== 'object' ||
        status === null ||
        Array.isArray(status) ||
        (status as Readonly<Record<string, unknown>>)['type'] !== 'complete'))
  ) {
    return undefined;
  }
  const pages = record['results'].filter(isFullMutationPage);
  return pages.length === record['results'].length
    ? Object.freeze(pages)
    : undefined;
}

function pageMatchesTarget(
  page: PageObjectResponse,
  target: MutationTargetSnapshot,
  expectedMarker: string,
): boolean {
  return (
    !page.in_trash &&
    page.parent.type === 'data_source_id' &&
    page.parent.data_source_id === target.dataSourceId &&
    propertyText(page, target.propertyIds.operationMarker, 'rich_text') ===
      expectedMarker
  );
}

function pageTitle(page: PageObjectResponse, target: MutationTargetSnapshot) {
  return propertyText(page, target.propertyIds.title, 'title');
}

function pageSnapshot(
  page: PageObjectResponse,
  target: MutationTargetSnapshot,
): NotionPageSnapshot | undefined {
  const title = pageTitle(page, target);
  if (title === undefined) return undefined;
  return snapshotWithTitle(page, title);
}

function snapshotWithTitle(
  page: PageObjectResponse,
  title: string,
): NotionPageSnapshot {
  let parent: NotionPageSnapshot['parent'];
  switch (page.parent.type) {
    case 'page_id':
      parent = { kind: 'page', id: page.parent.page_id };
      break;
    case 'data_source_id':
      parent = { kind: 'data_source', id: page.parent.data_source_id };
      break;
    case 'database_id':
      parent = { kind: 'database', id: page.parent.database_id };
      break;
    case 'block_id':
      parent = { kind: 'block', id: page.parent.block_id };
      break;
    case 'agent_id':
    case 'workspace':
      parent = { kind: 'terminal' };
      break;
  }

  return {
    id: page.id,
    title,
    createdTime: page.created_time,
    updatedTime: page.last_edited_time,
    inTrash: page.in_trash,
    parent,
  };
}

function isCompleteMarkdownResponse(
  value: unknown,
  pageId: string,
): value is {
  readonly object: 'page_markdown';
  readonly id: string;
  readonly markdown: string;
  readonly truncated: false;
  readonly unknown_block_ids: readonly [];
} {
  return (
    typeof value === 'object' &&
    value !== null &&
    'object' in value &&
    value.object === 'page_markdown' &&
    'id' in value &&
    value.id === pageId &&
    'markdown' in value &&
    typeof value.markdown === 'string' &&
    contentWithinBound(value.markdown) &&
    'truncated' in value &&
    value.truncated === false &&
    'unknown_block_ids' in value &&
    Array.isArray(value.unknown_block_ids) &&
    value.unknown_block_ids.length === 0
  );
}

function canonicalLocation(
  target: MutationTargetSnapshot,
  title: string,
): CanonicalLocation {
  return {
    provider: 'notion',
    containerRef: target.root.rootRef,
    displayPath: `${target.root.displayPath} / ${title}`,
  };
}

function reference(
  page: PageObjectResponse,
  target: MutationTargetSnapshot,
  title: string,
  integrityHash: string,
): ProviderMutationReference {
  return {
    provider: 'notion',
    providerRecordId: providerRecordId(page.id),
    providerVersion: page.last_edited_time,
    canonicalLocation: canonicalLocation(target, title),
    integrityHash,
  };
}

function isKnownRejectedWrite(error: unknown): boolean {
  if (!isNotionClientError(error)) return false;
  switch (error.code) {
    case APIErrorCode.Unauthorized:
    case APIErrorCode.RestrictedResource:
    case APIErrorCode.ObjectNotFound:
    case APIErrorCode.RateLimited:
    case APIErrorCode.InvalidJSON:
    case APIErrorCode.InvalidRequestURL:
    case APIErrorCode.InvalidRequest:
    case APIErrorCode.InvalidBeta:
    case APIErrorCode.ValidationError:
    case APIErrorCode.ConflictError:
      return true;
    case APIErrorCode.InternalServerError:
    case APIErrorCode.ServiceOverload:
    case APIErrorCode.ServiceUnavailable:
    case APIErrorCode.GatewayTimeout:
    default:
      return false;
  }
}

async function callWithCancellation<T>(
  signal: AbortSignal,
  run: () => Promise<T>,
): Promise<T> {
  if (signal.aborted) throw cancellation();

  return await new Promise<T>((resolve, reject) => {
    let settled = false;
    const finish = (callback: () => void): void => {
      if (settled) return;
      settled = true;
      signal.removeEventListener('abort', onAbort);
      callback();
    };
    const onAbort = (): void => {
      finish(() => {
        reject(cancellation());
      });
    };

    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }

    let result: Promise<T>;
    try {
      result = run();
    } catch (error) {
      finish(() => {
        reject(error instanceof Error ? error : unavailable());
      });
      return;
    }
    Promise.resolve(result).then(
      (value) => {
        finish(() => {
          resolve(value);
        });
      },
      (error: unknown) => {
        finish(() => {
          reject(error instanceof Error ? error : unavailable());
        });
      },
    );
  });
}

function snapshotTargets(
  roots: readonly NotionGovernedRoot[],
  candidates: readonly NotionMutationTarget[],
): ReadonlyMap<string, MutationTargetSnapshot> {
  if (candidates.length === 0 || candidates.length > maxConfiguredTargets) {
    throw new TypeError('invalid_notion_mutation_configuration');
  }

  const rootsByRef = new Map(roots.map((root) => [root.rootRef, root]));
  const targets = new Map<string, MutationTargetSnapshot>();
  for (const candidate of candidates) {
    const root = rootsByRef.get(candidate.rootRef);
    const propertyIds = candidate.propertyIds;
    if (
      root === undefined ||
      root.notionObject.kind !== 'data_source' ||
      targets.has(candidate.rootRef) ||
      !validConfigurationId(propertyIds.title) ||
      !validConfigurationId(propertyIds.operationMarker) ||
      !validConfigurationId(propertyIds.contentType) ||
      !validConfigurationId(propertyIds.contentHash) ||
      new Set(Object.values(propertyIds)).size !== 4
    ) {
      throw new TypeError('invalid_notion_mutation_configuration');
    }

    targets.set(
      candidate.rootRef,
      Object.freeze({
        root,
        dataSourceId: canonicalNotionId(root.notionObject.id),
        propertyIds: Object.freeze({ ...propertyIds }),
      }),
    );
  }
  return targets;
}

function createReconciliationKey(input: {
  readonly operation: ReconciliationRequest['operation'];
  readonly operationId: OperationId;
  readonly rootRef: string;
  readonly contentHash: string;
  readonly contentType: string;
  readonly titleHash: string;
  readonly priorContentHash?: string;
}): string {
  return Buffer.from(
    JSON.stringify({
      v: input.priorContentHash === undefined ? 1 : 2,
      operation: input.operation,
      operationId: input.operationId,
      rootRef: input.rootRef,
      contentHash: input.contentHash,
      contentTypeHash: hashContent(input.contentType),
      titleHash: input.titleHash,
      ...(input.priorContentHash === undefined
        ? {}
        : { priorContentHash: input.priorContentHash }),
    }),
    'utf8',
  ).toString('base64url');
}

function parseReconciliationKey(
  value: string | undefined,
): ParsedReconciliationKey | undefined {
  if (value === undefined || !validText(value, 2_048)) return undefined;
  try {
    const parsed: unknown = JSON.parse(
      Buffer.from(value, 'base64url').toString('utf8'),
    );
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      Object.getPrototypeOf(parsed) !== Object.prototype ||
      !('v' in parsed) ||
      !(
        (parsed.v === 1 && Reflect.ownKeys(parsed).length === 7) ||
        (parsed.v === 2 &&
          Reflect.ownKeys(parsed).length === 8 &&
          'priorContentHash' in parsed &&
          typeof parsed.priorContentHash === 'string' &&
          /^[0-9a-f]{64}$/u.test(parsed.priorContentHash))
      ) ||
      !('operation' in parsed) ||
      (parsed.operation !== 'create' &&
        parsed.operation !== 'update' &&
        parsed.operation !== 'append' &&
        parsed.operation !== 'trash') ||
      !('operationId' in parsed) ||
      !validText(parsed.operationId, maxIdentifierLength) ||
      !('rootRef' in parsed) ||
      !validText(parsed.rootRef, maxIdentifierLength) ||
      !('contentHash' in parsed) ||
      typeof parsed.contentHash !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(parsed.contentHash) ||
      !('contentTypeHash' in parsed) ||
      typeof parsed.contentTypeHash !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(parsed.contentTypeHash) ||
      !('titleHash' in parsed) ||
      typeof parsed.titleHash !== 'string' ||
      !/^[0-9a-f]{64}$/u.test(parsed.titleHash)
    ) {
      return undefined;
    }
    return {
      operation: parsed.operation,
      operationId: parsed.operationId,
      rootRef: parsed.rootRef,
      contentHash: parsed.contentHash,
      contentTypeHash: parsed.contentTypeHash,
      titleHash: parsed.titleHash,
      ...('priorContentHash' in parsed &&
      typeof parsed.priorContentHash === 'string'
        ? { priorContentHash: parsed.priorContentHash }
        : {}),
    };
  } catch {
    return undefined;
  }
}

function parseUpdateMutation(value: unknown): ParsedUpdateMutation | undefined {
  const modeCandidate = exactDataObject(
    value,
    ['mode'],
    ['patch', 'replacement'],
  );
  if (modeCandidate === undefined) return undefined;

  if (modeCandidate['mode'] === 'replace') {
    if (Reflect.ownKeys(modeCandidate).length !== 2) return undefined;
    const replacement = exactDataObject(
      modeCandidate['replacement'],
      ['content'],
      ['title'],
    );
    if (
      replacement === undefined ||
      !validContent(replacement['content'], true) ||
      (replacement['title'] !== undefined &&
        !validText(replacement['title'], maxTitleLength))
    ) {
      return undefined;
    }
    return Object.freeze({
      ...(replacement['title'] === undefined
        ? {}
        : { title: replacement['title'] }),
      content: replacement['content'],
    });
  }

  if (modeCandidate['mode'] !== 'patch') return undefined;
  if (Reflect.ownKeys(modeCandidate).length !== 2) return undefined;
  const patch = exactDataObject(
    modeCandidate['patch'],
    [],
    ['title', 'content'],
  );
  if (patch === undefined || Reflect.ownKeys(patch).length === 0) {
    return undefined;
  }
  const title = patch['title'];
  const content = patch['content'];
  if (
    (title !== undefined && !validText(title, maxTitleLength)) ||
    (content !== undefined && !validContent(content, true)) ||
    (title === undefined && content === undefined)
  ) {
    return undefined;
  }
  return Object.freeze({
    ...(title === undefined ? {} : { title }),
    ...(content === undefined ? {} : { content }),
  });
}

function parseTargetFields(
  value: unknown,
  requiredKeys: readonly string[],
):
  | Readonly<{
      record: Readonly<Record<string, unknown>>;
      operationId: OperationId;
      access: ProviderAccessScope;
      providerRecordId: ProviderRecordId;
      expectedProviderVersion?: string;
      integrity?: TargetIntegrity;
    }>
  | undefined {
  const record = exactDataObject(value, requiredKeys, [
    'expectedProviderVersion',
    'integrity',
  ]);
  if (
    record === undefined ||
    !validText(record['operationId'], maxIdentifierLength) ||
    !validNotionObjectId(record['providerRecordId']) ||
    (record['expectedProviderVersion'] !== undefined &&
      !validText(record['expectedProviderVersion'], maxIdentifierLength))
  ) {
    return undefined;
  }
  const access = snapshotAccessCandidate(record['access']);
  if (access === undefined) return undefined;
  const integrity =
    record['integrity'] === undefined
      ? undefined
      : parseIntegrity(record['integrity']);
  if (record['integrity'] !== undefined && integrity === undefined) {
    return undefined;
  }
  return Object.freeze({
    record,
    operationId: record['operationId'] as OperationId,
    access,
    providerRecordId: record['providerRecordId'] as ProviderRecordId,
    ...(record['expectedProviderVersion'] === undefined
      ? {}
      : { expectedProviderVersion: record['expectedProviderVersion'] }),
    ...(integrity === undefined ? {} : { integrity }),
  });
}

function parseUpdateRequest(value: unknown): ParsedUpdateRequest | undefined {
  const fields = parseTargetFields(value, [
    'operationId',
    'access',
    'providerRecordId',
    'mutation',
  ]);
  if (fields === undefined) return undefined;
  const mutation = parseUpdateMutation(fields.record['mutation']);
  if (mutation === undefined) return undefined;
  return Object.freeze({
    operationId: fields.operationId,
    access: fields.access,
    providerRecordId: fields.providerRecordId,
    ...(fields.expectedProviderVersion === undefined
      ? {}
      : { expectedProviderVersion: fields.expectedProviderVersion }),
    ...(fields.integrity === undefined ? {} : { integrity: fields.integrity }),
    mutation,
  });
}

function parseAppendRequest(value: unknown): ParsedAppendRequest | undefined {
  const fields = parseTargetFields(value, [
    'operationId',
    'access',
    'providerRecordId',
    'content',
  ]);
  if (fields === undefined || !validContent(fields.record['content'], false)) {
    return undefined;
  }
  return Object.freeze({
    operationId: fields.operationId,
    access: fields.access,
    providerRecordId: fields.providerRecordId,
    ...(fields.expectedProviderVersion === undefined
      ? {}
      : { expectedProviderVersion: fields.expectedProviderVersion }),
    ...(fields.integrity === undefined ? {} : { integrity: fields.integrity }),
    content: fields.record['content'],
  });
}

function parseTrashRequest(value: unknown): ParsedTrashRequest | undefined {
  const fields = parseTargetFields(value, [
    'operationId',
    'access',
    'providerRecordId',
  ]);
  if (fields === undefined) return undefined;
  return Object.freeze({
    operationId: fields.operationId,
    access: fields.access,
    providerRecordId: fields.providerRecordId,
    ...(fields.expectedProviderVersion === undefined
      ? {}
      : { expectedProviderVersion: fields.expectedProviderVersion }),
    ...(fields.integrity === undefined ? {} : { integrity: fields.integrity }),
  });
}

function parseReconciliationRequest(
  value: unknown,
): ParsedReconciliationRequest | undefined {
  const record = exactDataObject(
    value,
    ['operationId', 'operation', 'access'],
    ['providerRecordId', 'reconciliationKey'],
  );
  if (
    record === undefined ||
    !validText(record['operationId'], maxIdentifierLength) ||
    (record['operation'] !== 'create' &&
      record['operation'] !== 'update' &&
      record['operation'] !== 'append' &&
      record['operation'] !== 'trash') ||
    (record['providerRecordId'] !== undefined &&
      !validText(record['providerRecordId'], maxIdentifierLength)) ||
    (record['reconciliationKey'] !== undefined &&
      typeof record['reconciliationKey'] !== 'string')
  ) {
    return undefined;
  }
  const access = snapshotAccessCandidate(record['access']);
  if (access === undefined) return undefined;
  return Object.freeze({
    operationId: record['operationId'] as OperationId,
    operation: record['operation'],
    access,
    ...(record['providerRecordId'] === undefined
      ? {}
      : {
          providerRecordId: record['providerRecordId'] as ProviderRecordId,
        }),
    ...(record['reconciliationKey'] === undefined
      ? {}
      : { reconciliationKey: record['reconciliationKey'] }),
  });
}

export class NotionMutableKnowledgeProvider
  implements
    MutableKnowledgeProvider,
    ReconcilingKnowledgeProvider,
    ViewableKnowledgeProvider,
    WritabilityInspector
{
  readonly provider = 'notion' as const;
  readonly #retrieval: NotionKnowledgeProvider;
  readonly #scopeGuard: NotionScopeGuard;
  readonly #client: NotionMutationSdkClient;
  readonly #targets: ReadonlyMap<string, MutationTargetSnapshot>;
  readonly #scopeGuardRoots: readonly NotionGovernedRoot[];

  constructor(
    retrievalClient: NotionRetrievalClient,
    client: NotionMutationSdkClient,
    options: NotionMutableKnowledgeProviderOptions,
    guardOptions: NotionScopeGuardOptions = {},
  ) {
    const safeOptions = snapshotOptions(options);
    if (
      safeOptions === undefined ||
      typeof client.pages !== 'object' ||
      typeof client.dataSources !== 'object' ||
      client.apiVersion !== NOTION_API_VERSION ||
      typeof client.pages.create !== 'function' ||
      typeof client.pages.retrieve !== 'function' ||
      typeof client.pages.update !== 'function' ||
      typeof client.pages.retrieveMarkdown !== 'function' ||
      typeof client.pages.updateMarkdown !== 'function' ||
      typeof client.dataSources.query !== 'function'
    ) {
      throw new TypeError('invalid_notion_mutation_configuration');
    }
    this.#retrieval = new NotionKnowledgeProvider(retrievalClient, {
      roots: safeOptions.roots,
      ...guardOptions,
    });
    this.#scopeGuard = new NotionScopeGuard(
      retrievalClient,
      safeOptions.roots,
      guardOptions,
    );
    this.#scopeGuardRoots = safeOptions.roots;
    this.#client = Object.freeze({
      apiVersion: client.apiVersion,
      pages: Object.freeze({
        create: client.pages.create,
        retrieve: client.pages.retrieve,
        update: client.pages.update,
        retrieveMarkdown: client.pages.retrieveMarkdown,
        updateMarkdown: client.pages.updateMarkdown,
      }),
      dataSources: Object.freeze({ query: client.dataSources.query }),
      ...(typeof client.users?.retrieve === 'function'
        ? { users: Object.freeze({ retrieve: client.users.retrieve }) }
        : {}),
      ...(typeof client.blocks?.children.append === 'function'
        ? {
            blocks: Object.freeze({
              children: Object.freeze({
                append: client.blocks.children.append,
              }),
            }),
          }
        : {}),
    });
    this.#targets = snapshotTargets(
      safeOptions.roots,
      safeOptions.mutationTargets,
    );
  }

  search(
    request: ProviderSearchRequest,
    signal: AbortSignal,
  ): Promise<ProviderSearchResponse> {
    return this.#retrieval.search(request, signal);
  }

  fetch(
    request: ProviderFetchRequest,
    signal: AbortSignal,
  ): Promise<BrainRecord> {
    return this.#retrieval.fetch(request, signal);
  }

  /**
   * Full, outline and section views, as the read-only provider renders them
   * (database row fields, the empty-body marker, native outline and
   * sections). Without this, fetch_record fell back to the raw fetch() body
   * for this provider, the one production uses (Tester's QA, 2026-12-08).
   */
  fetchView(
    request: ProviderViewFetchRequest,
    signal: AbortSignal,
  ): Promise<ProviderViewResult> {
    return this.#retrieval.fetchView(request, signal);
  }

  async create(
    request: RoutedCreate,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    if (signal.aborted) throw cancellation();
    const safeRequest = parseCreateRequest(request);
    if (safeRequest === undefined)
      throw invalidRequest('invalid_routed_create');
    const access = this.#scopeGuard.snapshotAccess(safeRequest.access);
    const target = this.#targets.get(safeRequest.containerRef);
    const pageRoot = this.pageRoot(safeRequest.containerRef);
    if (safeRequest.parentRecordId !== undefined && pageRoot === undefined) {
      throw invalidRequest('invalid_routed_create');
    }
    if (target === undefined && pageRoot !== undefined) {
      if (
        !access.rootRefs.includes(pageRoot.rootRef) ||
        !access.brainScopes.includes(pageRoot.policy.scope) ||
        !samePolicy(safeRequest.policy, pageRoot.policy)
      ) {
        throw invalidRequest('invalid_routed_create');
      }
      return await this.createUnderPage(safeRequest, pageRoot, signal);
    }
    if (
      target === undefined ||
      !access.rootRefs.includes(target.root.rootRef) ||
      !access.brainScopes.includes(target.root.policy.scope) ||
      !samePolicy(safeRequest.policy, target.root.policy)
    ) {
      throw invalidRequest('invalid_routed_create');
    }

    const expectedMarker = marker('create', safeRequest.operationId);
    try {
      const existing = await callWithCancellation(signal, () =>
        this.#client.dataSources.query({
          data_source_id: target.dataSourceId,
          page_size: 2,
          result_type: 'page',
          filter: {
            property: target.propertyIds.operationMarker,
            rich_text: { equals: expectedMarker },
          },
        }),
      );
      const existingPages = completeQueryPages(existing);
      if (existingPages === undefined) throw unavailable('create_lookup');
      if (existingPages.length > 0) throw repeatedOperation();
    } catch (error) {
      if (error instanceof DomainError) throw error;
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw cancellation();
      }
      throw unavailable('create_lookup', error);
    }

    const contentHash = hashContent(safeRequest.content);
    const reconciliationKey = createReconciliationKey({
      operation: 'create',
      operationId: safeRequest.operationId,
      rootRef: target.root.rootRef,
      contentHash,
      contentType: safeRequest.contentType,
      titleHash: hashContent(safeRequest.title),
    });

    try {
      const response = await callWithCancellation(signal, () =>
        this.#client.pages.create({
          parent: {
            type: 'data_source_id',
            data_source_id: target.dataSourceId,
          },
          properties: {
            [target.propertyIds.title]: {
              title: textProperty(safeRequest.title),
            },
            [target.propertyIds.operationMarker]: {
              rich_text: textProperty(expectedMarker),
            },
            [target.propertyIds.contentType]: {
              rich_text: textProperty(safeRequest.contentType),
            },
            [target.propertyIds.contentHash]: {
              rich_text: textProperty(contentHash),
            },
          },
          markdown: safeRequest.content,
          allow_async: false,
        }),
      );
      if (
        !isFullMutationPage(response) ||
        !pageMatchesTarget(response, target, expectedMarker) ||
        propertyText(response, target.propertyIds.title, 'title') !==
          safeRequest.title ||
        propertyText(response, target.propertyIds.contentType, 'rich_text') !==
          safeRequest.contentType ||
        propertyText(response, target.propertyIds.contentHash, 'rich_text') !==
          contentHash
      ) {
        return { outcome: 'unknown', reconciliationKey };
      }
      const read = await this.retrieveMarkdown(
        providerRecordId(response.id),
        signal,
      );
      const held =
        read === safeRequest.content
          ? read
          : ((await this.restoreLeadingHeading(
              response.id,
              safeRequest.content,
              read,
              signal,
            )) ?? read);
      if (held === safeRequest.content) {
        return {
          outcome: 'completed',
          record: reference(response, target, safeRequest.title, contentHash),
        };
      }
      if (!separatorsOnly(held, safeRequest.content)) {
        return { outcome: 'unknown', reconciliationKey };
      }
      // Notion's own block separators (Tester dev QA, 2026-12-14): the
      // content-hash property must name the body Notion holds, or the next
      // edit finds the row drifted (record_needs_reconciliation).
      const heldHash = hashContent(held);
      const rehashed = await callWithCancellation(signal, () =>
        this.#client.pages.update({
          page_id: response.id,
          properties: {
            [target.propertyIds.contentHash]: {
              rich_text: textProperty(heldHash),
            },
          },
        }),
      );
      if (
        !isFullMutationPage(rehashed) ||
        rehashed.id !== response.id ||
        !pageMatchesTarget(rehashed, target, expectedMarker) ||
        propertyText(rehashed, target.propertyIds.contentHash, 'rich_text') !==
          heldHash
      ) {
        return { outcome: 'unknown', reconciliationKey };
      }
      return {
        outcome: 'completed',
        record: reference(rehashed, target, safeRequest.title, heldHash),
      };
    } catch (error) {
      if (isKnownRejectedWrite(error)) throw unavailable('create', error);
      return { outcome: 'unknown', reconciliationKey };
    }
  }

  async update(
    request: RoutedUpdate,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    const safeRequest = parseUpdateRequest(request);
    if (safeRequest === undefined)
      throw invalidRequest('invalid_routed_update');
    const page = await this.retrieveForWrite(safeRequest, 'update', signal);
    if (!this.isLegacyPage(page)) {
      return await this.updateTree(safeRequest, page, signal);
    }
    const state = await this.loadTarget(
      safeRequest,
      'update',
      signal,
      safeRequest.expectedProviderVersion,
      page,
    );
    const mutation = {
      title: safeRequest.mutation.title ?? state.title,
      ...(safeRequest.mutation.content === undefined
        ? {}
        : { content: safeRequest.mutation.content }),
    };
    const current = await this.verifyCurrentContent(
      state,
      safeRequest.providerRecordId,
      signal,
      safeRequest.integrity,
    );
    const refreshed = await this.refreshTarget(
      state,
      safeRequest,
      'update',
      current.contentHash,
      signal,
    );

    if (mutation.content === undefined) {
      return await this.updateMetadataOnly(
        refreshed,
        safeRequest.operationId,
        'update',
        mutation.title,
        current.contentHash,
        signal,
      );
    }

    return await this.updateContent(
      refreshed,
      safeRequest.operationId,
      'update',
      mutation.title,
      mutation.content,
      signal,
    );
  }

  async append(
    request: RoutedAppend,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    const safeRequest = parseAppendRequest(request);
    if (safeRequest === undefined)
      throw invalidRequest('invalid_routed_append');
    const page = await this.retrieveForWrite(safeRequest, 'append', signal);
    if (!this.isLegacyPage(page)) {
      return await this.appendTree(safeRequest, page, signal);
    }
    const state = await this.loadTarget(
      safeRequest,
      'append',
      signal,
      safeRequest.expectedProviderVersion,
      page,
    );
    const current = await this.verifyCurrentContent(
      state,
      safeRequest.providerRecordId,
      signal,
      safeRequest.integrity,
    );
    const finalContent = `${current.content}${safeRequest.content}`;
    if (!contentWithinBound(finalContent)) {
      throw invalidRequest('invalid_routed_append');
    }
    const refreshed = await this.refreshTarget(
      state,
      safeRequest,
      'append',
      current.contentHash,
      signal,
    );
    return await this.updateContent(
      refreshed,
      safeRequest.operationId,
      'append',
      refreshed.title,
      finalContent,
      signal,
      safeRequest.content,
    );
  }

  async trash(
    request: RoutedTrash,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    const safeRequest = parseTrashRequest(request);
    if (safeRequest === undefined) throw invalidRequest('invalid_routed_trash');
    const page = await this.retrieveForWrite(safeRequest, 'trash', signal);
    if (!this.isLegacyPage(page)) {
      return await this.trashTree(safeRequest, page, signal);
    }
    const state = await this.loadTarget(
      safeRequest,
      'trash',
      signal,
      safeRequest.expectedProviderVersion,
      page,
    );
    const current = await this.verifyCurrentContent(
      state,
      safeRequest.providerRecordId,
      signal,
      safeRequest.integrity,
    );
    const refreshed = await this.refreshTarget(
      state,
      safeRequest,
      'trash',
      current.contentHash,
      signal,
    );
    const expectedMarker = marker('trash', safeRequest.operationId);
    const integrityHash = current.contentHash;
    const reconciliationKey = createReconciliationKey({
      operation: 'trash',
      operationId: safeRequest.operationId,
      rootRef: refreshed.target.root.rootRef,
      contentHash: integrityHash,
      contentType: refreshed.contentType,
      titleHash: hashContent(refreshed.title),
    });

    try {
      const response = await callWithCancellation(signal, () =>
        this.#client.pages.update({
          page_id: safeRequest.providerRecordId,
          properties: {
            [refreshed.target.propertyIds.operationMarker]: {
              rich_text: textProperty(expectedMarker),
            },
          },
          in_trash: true,
        }),
      );
      if (
        !isFullMutationPage(response) ||
        response.id !== safeRequest.providerRecordId ||
        !response.in_trash ||
        response.parent.type !== 'data_source_id' ||
        response.parent.data_source_id !== refreshed.target.dataSourceId ||
        propertyText(
          response,
          refreshed.target.propertyIds.operationMarker,
          'rich_text',
        ) !== expectedMarker
      ) {
        return { outcome: 'unknown', reconciliationKey };
      }
      return {
        outcome: 'completed',
        record: reference(
          response,
          refreshed.target,
          refreshed.title,
          integrityHash,
        ),
      };
    } catch (error) {
      if (isKnownRejectedWrite(error)) throw unavailable('trash', error);
      return { outcome: 'unknown', reconciliationKey };
    }
  }

  async reconcile(
    request: ReconciliationRequest,
    signal: AbortSignal,
  ): Promise<ReconciliationResult> {
    if (signal.aborted) throw cancellation();
    const safeRequest = parseReconciliationRequest(request);
    if (safeRequest === undefined) {
      throw invalidRequest('invalid_reconciliation_request');
    }
    const access = this.#scopeGuard.snapshotAccess(safeRequest.access);
    const key = parseReconciliationKey(safeRequest.reconciliationKey);
    if (
      (safeRequest.reconciliationKey !== undefined && key === undefined) ||
      (key !== undefined &&
        (key.operation !== safeRequest.operation ||
          key.operationId !== safeRequest.operationId))
    ) {
      return { outcome: 'inconclusive' };
    }

    if (safeRequest.operation === 'create') {
      if (safeRequest.providerRecordId !== undefined) {
        return { outcome: 'inconclusive' };
      }
      return await this.reconcileCreate(safeRequest, access, key, signal);
    }
    if (
      safeRequest.providerRecordId === undefined ||
      !validNotionObjectId(safeRequest.providerRecordId)
    ) {
      return { outcome: 'inconclusive' };
    }
    return await this.reconcileTarget(
      { ...safeRequest, providerRecordId: safeRequest.providerRecordId },
      access,
      key,
      signal,
    );
  }

  private async reconcileCreate(
    request: ReconciliationRequest,
    access: ReturnType<NotionScopeGuard['snapshotAccess']>,
    key: ParsedReconciliationKey | undefined,
    signal: AbortSignal,
  ): Promise<ReconciliationResult> {
    // A create under a page root has no marker to find: never "not found".
    if (
      key === undefined
        ? access.rootRefs.some(
            (rootRef) =>
              this.pageRoot(rootRef) !== undefined &&
              !this.#targets.has(rootRef),
          )
        : this.pageRoot(key.rootRef) !== undefined
    ) {
      return { outcome: 'inconclusive' };
    }
    const expectedMarker = marker('create', request.operationId);
    const targets = [...this.#targets.values()].filter(
      (target) =>
        access.rootRefs.includes(target.root.rootRef) &&
        access.brainScopes.includes(target.root.policy.scope) &&
        (key === undefined || key.rootRef === target.root.rootRef),
    );
    if (targets.length === 0) return { outcome: 'not_found' };

    const matches: Array<{
      readonly page: PageObjectResponse;
      readonly target: MutationTargetSnapshot;
    }> = [];
    for (const target of targets) {
      let response;
      try {
        response = await callWithCancellation(signal, () =>
          this.#client.dataSources.query({
            data_source_id: target.dataSourceId,
            page_size: 2,
            result_type: 'page',
            filter: {
              property: target.propertyIds.operationMarker,
              rich_text: { equals: expectedMarker },
            },
          }),
        );
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
          throw cancellation();
        }
        throw unavailable('reconcile_lookup', error);
      }
      const pages = completeQueryPages(response);
      if (pages === undefined) return { outcome: 'inconclusive' };
      for (const candidate of pages) {
        if (pageMatchesTarget(candidate, target, expectedMarker)) {
          matches.push({ page: candidate, target });
        }
      }
    }
    if (matches.length === 0) return { outcome: 'not_found' };
    if (matches.length !== 1) return { outcome: 'inconclusive' };
    const match = matches[0];
    if (match === undefined) return { outcome: 'inconclusive' };
    return await this.reconciledPage(match.page, match.target, key, signal);
  }

  private async reconcileTarget(
    request: ReconciliationRequest & {
      readonly providerRecordId: ProviderRecordId;
    },
    access: ReturnType<NotionScopeGuard['snapshotAccess']>,
    key: ParsedReconciliationKey | undefined,
    signal: AbortSignal,
  ): Promise<ReconciliationResult> {
    let response: Awaited<
      ReturnType<NotionMutationSdkClient['pages']['retrieve']>
    >;
    try {
      response = await callWithCancellation(signal, () =>
        this.#client.pages.retrieve({ page_id: request.providerRecordId }),
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw cancellation();
      }
      if (
        isNotionClientError(error) &&
        error.code === APIErrorCode.ObjectNotFound
      ) {
        return { outcome: 'not_found' };
      }
      throw unavailable('reconcile', error);
    }
    if (isTreePage(response)) {
      return await this.reconcileTree(request, response, access, key, signal);
    }
    if (!isFullMutationPage(response)) return { outcome: 'inconclusive' };
    const target = [...this.#targets.values()].find(
      (candidate) =>
        response.parent.type === 'data_source_id' &&
        response.parent.data_source_id === candidate.dataSourceId,
    );
    if (
      target === undefined ||
      !access.rootRefs.includes(target.root.rootRef) ||
      !access.brainScopes.includes(target.root.policy.scope) ||
      (key !== undefined && key.rootRef !== target.root.rootRef)
    ) {
      return { outcome: 'not_found' };
    }
    if (
      propertyText(
        response,
        target.propertyIds.operationMarker,
        'rich_text',
      ) !== marker(request.operation, request.operationId)
    ) {
      return { outcome: 'not_found' };
    }
    if (request.operation === 'trash') {
      if (!response.in_trash) return { outcome: 'inconclusive' };
      return this.reconciledTrash(response, target, key);
    }
    if (response.in_trash) return { outcome: 'inconclusive' };
    return await this.reconciledPage(response, target, key, signal);
  }

  private async reconciledPage(
    page: PageObjectResponse,
    target: MutationTargetSnapshot,
    key: ParsedReconciliationKey | undefined,
    signal: AbortSignal,
  ): Promise<ReconciliationResult> {
    const title = pageTitle(page, target);
    const contentHash = propertyText(
      page,
      target.propertyIds.contentHash,
      'rich_text',
    );
    const contentType = propertyText(
      page,
      target.propertyIds.contentType,
      'rich_text',
    );
    if (
      title === undefined ||
      contentHash === undefined ||
      !/^[0-9a-f]{64}$/u.test(contentHash) ||
      contentType === undefined ||
      !supportedContentTypes.has(contentType) ||
      (key !== undefined &&
        (key.contentHash !== contentHash ||
          key.contentTypeHash !== hashContent(contentType) ||
          key.titleHash !== hashContent(title)))
    ) {
      return { outcome: 'inconclusive' };
    }
    let content: string;
    try {
      content = await this.retrieveMarkdown(providerRecordId(page.id), signal);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw cancellation();
      }
      throw unavailable('reconcile_content', error);
    }
    if (hashContent(content) !== contentHash) {
      return { outcome: 'inconclusive' };
    }
    return {
      outcome: 'completed',
      record: reference(page, target, title, contentHash),
    };
  }

  private reconciledTrash(
    page: PageObjectResponse,
    target: MutationTargetSnapshot,
    key: ParsedReconciliationKey | undefined,
  ): ReconciliationResult {
    const title = pageTitle(page, target);
    const contentHash = propertyText(
      page,
      target.propertyIds.contentHash,
      'rich_text',
    );
    const contentType = propertyText(
      page,
      target.propertyIds.contentType,
      'rich_text',
    );
    if (
      title === undefined ||
      contentHash === undefined ||
      !/^[0-9a-f]{64}$/u.test(contentHash) ||
      contentType === undefined ||
      !supportedContentTypes.has(contentType) ||
      (key !== undefined &&
        (key.contentHash !== contentHash ||
          key.contentTypeHash !== hashContent(contentType) ||
          key.titleHash !== hashContent(title)))
    ) {
      return { outcome: 'inconclusive' };
    }
    return {
      outcome: 'completed',
      record: reference(page, target, title, contentHash),
    };
  }

  /** Input checks, then one read of the target page; no write. */
  private async retrieveForWrite(
    request: ParsedTargetRequest,
    operation: 'update' | 'append' | 'trash',
    signal: AbortSignal,
  ): Promise<unknown> {
    if (
      signal.aborted ||
      !validNotionObjectId(request.providerRecordId) ||
      !validText(request.operationId, maxIdentifierLength)
    ) {
      if (signal.aborted) throw cancellation();
      throw invalidRequest(`invalid_routed_${operation}`);
    }
    if (!validText(request.expectedProviderVersion, maxIdentifierLength)) {
      throw invalidRequest('provider_version_required');
    }
    this.#scopeGuard.snapshotAccess(request.access);
    try {
      return await callWithCancellation(signal, () =>
        this.#client.pages.retrieve({
          page_id: request.providerRecordId,
        }),
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw cancellation();
      }
      if (
        isNotionClientError(error) &&
        error.code === APIErrorCode.ObjectNotFound
      ) {
        throw notFound();
      }
      throw unavailable('load', error);
    }
  }

  /** A page in a gateway database: written through its property markers. */
  private isLegacyPage(page: unknown): boolean {
    return (
      isFullMutationPage(page) &&
      [...this.#targets.values()].some(
        (target) =>
          page.parent.type === 'data_source_id' &&
          page.parent.data_source_id === target.dataSourceId,
      )
    );
  }

  private async loadTarget(
    request: ParsedTargetRequest,
    operation: 'update' | 'append' | 'trash',
    signal: AbortSignal,
    expectedProviderVersion: string | undefined,
    preloaded?: unknown,
  ): Promise<TargetState> {
    if (!validText(expectedProviderVersion, maxIdentifierLength)) {
      throw invalidRequest('provider_version_required');
    }
    const access = this.#scopeGuard.snapshotAccess(request.access);
    const response =
      preloaded ?? (await this.retrieveForWrite(request, operation, signal));
    if (!isFullMutationPage(response)) throw unavailable('load');
    if (response.in_trash) throw notFound();

    const directTarget = [...this.#targets.values()].find(
      (target) =>
        response.parent.type === 'data_source_id' &&
        response.parent.data_source_id === target.dataSourceId,
    );
    if (directTarget === undefined) throw notFound();
    const snapshot = pageSnapshot(response, directTarget);
    if (snapshot === undefined) throw unavailable('load');
    const root = await this.#scopeGuard.resolveAuthorizedRoot(
      snapshot,
      access,
      signal,
    );
    if (root?.rootRef !== directTarget.root.rootRef) throw notFound();
    if (
      propertyText(
        response,
        directTarget.propertyIds.operationMarker,
        'rich_text',
      ) === marker(operation, request.operationId)
    ) {
      throw repeatedOperation();
    }
    if (response.last_edited_time !== expectedProviderVersion) {
      throw versionConflict();
    }
    const title = pageTitle(response, directTarget);
    const contentType = propertyText(
      response,
      directTarget.propertyIds.contentType,
      'rich_text',
    );
    if (
      title === undefined ||
      !validText(title, maxTitleLength) ||
      contentType === undefined ||
      !supportedContentTypes.has(contentType)
    ) {
      throw invalidRequest('invalid_notion_record_metadata');
    }
    return { page: response, target: directTarget, title, contentType };
  }

  private storedContentHash(state: TargetState): string {
    const contentHash = propertyText(
      state.page,
      state.target.propertyIds.contentHash,
      'rich_text',
    );
    if (contentHash === undefined || !/^[0-9a-f]{64}$/u.test(contentHash)) {
      throw invalidRequest('invalid_notion_record_metadata');
    }
    return contentHash;
  }

  private async verifyCurrentContent(
    state: TargetState,
    pageId: ProviderRecordId,
    signal: AbortSignal,
    integrity?: TargetIntegrity,
  ): Promise<{ readonly content: string; readonly contentHash: string }> {
    const contentHash = this.storedContentHash(state);
    const content = await this.retrieveMarkdown(pageId, signal);
    if (!storedHashMatches(contentHash, content)) throw integrityMismatch();
    // The body the client read must still be the body here (SR-5).
    if (
      integrity?.contentHash !== undefined &&
      integrity.contentHash !== contentHash
    ) {
      throw staleVersion();
    }
    return { content, contentHash };
  }

  private async refreshTarget(
    initial: TargetState,
    request: ParsedTargetRequest,
    operation: 'update' | 'append' | 'trash',
    verifiedContentHash: string,
    signal: AbortSignal,
  ): Promise<TargetState> {
    const refreshed = await this.loadTarget(
      request,
      operation,
      signal,
      request.expectedProviderVersion,
    );
    if (
      refreshed.target.root.rootRef !== initial.target.root.rootRef ||
      refreshed.target.dataSourceId !== initial.target.dataSourceId
    ) {
      throw notFound();
    }
    if (
      refreshed.title !== initial.title ||
      refreshed.contentType !== initial.contentType ||
      this.storedContentHash(refreshed) !== verifiedContentHash
    ) {
      throw targetChanged();
    }
    return refreshed;
  }

  private async retrieveMarkdown(
    pageId: ProviderRecordId,
    signal: AbortSignal,
  ): Promise<string> {
    try {
      const response = await callWithCancellation(signal, () =>
        this.#client.pages.retrieveMarkdown({
          page_id: pageId,
          include_transcript: false,
        }),
      );
      if (!isCompleteMarkdownResponse(response, pageId))
        throw unavailable('read_content');
      return response.markdown;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw cancellation();
      }
      throw unavailable('read_content', error);
    }
  }

  private async updateMetadataOnly(
    state: TargetState,
    operationId: OperationId,
    operation: 'update',
    title: string,
    contentHash: string,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    const expectedMarker = marker(operation, operationId);
    const reconciliationKey = createReconciliationKey({
      operation,
      operationId,
      rootRef: state.target.root.rootRef,
      contentHash,
      contentType: state.contentType,
      titleHash: hashContent(title),
    });
    try {
      const response = await callWithCancellation(signal, () =>
        this.#client.pages.update({
          page_id: state.page.id,
          properties: {
            [state.target.propertyIds.title]: {
              title: textProperty(title),
            },
            [state.target.propertyIds.operationMarker]: {
              rich_text: textProperty(expectedMarker),
            },
            [state.target.propertyIds.contentType]: {
              rich_text: textProperty(state.contentType),
            },
            [state.target.propertyIds.contentHash]: {
              rich_text: textProperty(contentHash),
            },
          },
        }),
      );
      if (
        !isFullMutationPage(response) ||
        response.id !== state.page.id ||
        !pageMatchesTarget(response, state.target, expectedMarker) ||
        pageTitle(response, state.target) !== title ||
        propertyText(
          response,
          state.target.propertyIds.contentType,
          'rich_text',
        ) !== state.contentType ||
        propertyText(
          response,
          state.target.propertyIds.contentHash,
          'rich_text',
        ) !== contentHash
      ) {
        return { outcome: 'unknown', reconciliationKey };
      }
      return {
        outcome: 'completed',
        record: reference(response, state.target, title, contentHash),
      };
    } catch (error) {
      if (isKnownRejectedWrite(error)) throw unavailable('update', error);
      return { outcome: 'unknown', reconciliationKey };
    }
  }

  private async updateContent(
    state: TargetState,
    operationId: OperationId,
    operation: 'update' | 'append',
    title: string,
    finalContent: string,
    signal: AbortSignal,
    appendedContent?: string,
  ): Promise<ProviderMutationResult> {
    let contentHash = hashContent(finalContent);
    const expectedMarker = marker(operation, operationId);
    const keyFor = (hash: string) =>
      createReconciliationKey({
        operation,
        operationId,
        rootRef: state.target.root.rootRef,
        contentHash: hash,
        contentType: state.contentType,
        titleHash: hashContent(title),
      });
    let reconciliationKey = keyFor(contentHash);
    let metadataWritten = false;

    try {
      const metadata = await callWithCancellation(signal, () =>
        this.#client.pages.update({
          page_id: state.page.id,
          properties: {
            ...(title === state.title
              ? {}
              : {
                  [state.target.propertyIds.title]: {
                    title: textProperty(title),
                  },
                }),
            [state.target.propertyIds.operationMarker]: {
              rich_text: textProperty(expectedMarker),
            },
            [state.target.propertyIds.contentType]: {
              rich_text: textProperty(state.contentType),
            },
            [state.target.propertyIds.contentHash]: {
              rich_text: textProperty(contentHash),
            },
          },
        }),
      );
      if (
        !isFullMutationPage(metadata) ||
        metadata.id !== state.page.id ||
        !pageMatchesTarget(metadata, state.target, expectedMarker) ||
        pageTitle(metadata, state.target) !== title ||
        propertyText(
          metadata,
          state.target.propertyIds.contentType,
          'rich_text',
        ) !== state.contentType ||
        propertyText(
          metadata,
          state.target.propertyIds.contentHash,
          'rich_text',
        ) !== contentHash
      ) {
        return { outcome: 'unknown', reconciliationKey };
      }
      metadataWritten = true;

      const contentResponse = await callWithCancellation(signal, () =>
        appendedContent === undefined
          ? this.#client.pages.updateMarkdown({
              page_id: state.page.id,
              type: 'replace_content',
              replace_content: {
                new_str: finalContent,
                // SR-2: never let Notion delete child pages or databases.
                allow_deleting_content: false,
              },
              allow_async: false,
            })
          : this.#client.pages.updateMarkdown({
              page_id: state.page.id,
              type: 'insert_content',
              insert_content: {
                content: appendedContent,
                position: { type: 'end' },
              },
              allow_async: false,
            }),
      );
      if (!isCompleteMarkdownResponse(contentResponse, state.page.id)) {
        return { outcome: 'unknown', reconciliationKey };
      }
      if (contentResponse.markdown !== finalContent) {
        if (
          !separatorsOnly(contentResponse.markdown, finalContent) &&
          (appendedContent === undefined ||
            !landedAsNewBlock(
              contentResponse.markdown,
              finalContent.slice(
                0,
                finalContent.length - appendedContent.length,
              ),
              appendedContent,
            ))
        ) {
          return { outcome: 'unknown', reconciliationKey };
        }
        // Record the body Notion holds, so later integrity checks match it.
        contentHash = hashContent(contentResponse.markdown);
        reconciliationKey = keyFor(contentHash);
        const rehashed = await callWithCancellation(signal, () =>
          this.#client.pages.update({
            page_id: state.page.id,
            properties: {
              [state.target.propertyIds.contentHash]: {
                rich_text: textProperty(contentHash),
              },
            },
          }),
        );
        if (
          !isFullMutationPage(rehashed) ||
          rehashed.id !== state.page.id ||
          !pageMatchesTarget(rehashed, state.target, expectedMarker) ||
          propertyText(
            rehashed,
            state.target.propertyIds.contentHash,
            'rich_text',
          ) !== contentHash
        ) {
          return { outcome: 'unknown', reconciliationKey };
        }
      }

      const finalPage = await callWithCancellation(signal, () =>
        this.#client.pages.retrieve({ page_id: state.page.id }),
      );
      if (
        !isFullMutationPage(finalPage) ||
        finalPage.id !== state.page.id ||
        !pageMatchesTarget(finalPage, state.target, expectedMarker) ||
        pageTitle(finalPage, state.target) !== title ||
        propertyText(
          finalPage,
          state.target.propertyIds.contentType,
          'rich_text',
        ) !== state.contentType ||
        propertyText(
          finalPage,
          state.target.propertyIds.contentHash,
          'rich_text',
        ) !== contentHash
      ) {
        return { outcome: 'unknown', reconciliationKey };
      }
      return {
        outcome: 'completed',
        record: reference(finalPage, state.target, title, contentHash),
      };
    } catch (error) {
      if (!metadataWritten && isKnownRejectedWrite(error))
        throw unavailable('update_content', error);
      return { outcome: 'unknown', reconciliationKey };
    }
  }
  // --- Page-tree writes (Brain adoption amendment, section 4.3). A page in
  // the Brain's page tree carries no gateway properties: SIM-G's stored
  // fingerprint, or the client's version on first write, is its integrity
  // check. Nothing here writes a property other than the page's own title.

  /** Every configured root, for checks that act for the gateway itself. */
  private gatewayAccess(): ProviderAccessScope {
    const roots = this.#scopeGuardRoots;
    return {
      brainScopes: [...new Set(roots.map((root) => root.policy.scope))],
      rootRefs: roots.map((root) => root.rootRef),
    };
  }

  /**
   * SR-6: the write-ahead intent of a page-tree write. The same checks as
   * the write and the same reconciliation key it would report, computed
   * from the body read now; nothing is written. Undefined for a page in a
   * gateway database, whose operation marker anchors it already.
   */
  async planTargetWrite(
    plan: PlannedTargetWrite,
    signal: AbortSignal,
  ): Promise<WriteIntent | undefined> {
    const update =
      plan.operation === 'update'
        ? parseUpdateRequest(plan.request)
        : undefined;
    const append =
      plan.operation === 'append'
        ? parseAppendRequest(plan.request)
        : undefined;
    const trash =
      plan.operation === 'trash' ? parseTrashRequest(plan.request) : undefined;
    const parsed = update ?? append ?? trash;
    if (parsed === undefined) {
      throw invalidRequest(`invalid_routed_${plan.operation}`);
    }
    const page = await this.retrieveForWrite(parsed, plan.operation, signal);
    if (this.isLegacyPage(page)) return undefined;
    const state = await this.loadTreeTarget(parsed, page, signal);
    const current = await this.verifyTreeContent(
      state,
      parsed.integrity,
      signal,
    );
    const operation = plan.operation;
    let intended = current.contentHash;
    let title = state.title;
    if (update !== undefined) {
      const content = update.mutation.content;
      title = update.mutation.title ?? state.title;
      if (content !== undefined) {
        if (holdsStructure(current.content)) throw useAppendOrSectionEdit();
        if (update.integrity?.fullRead !== true) throw fullReadRequired();
        intended = hashContent(content);
      }
    } else if (append !== undefined) {
      const finalContent = `${current.content}${append.content}`;
      if (!contentWithinBound(finalContent)) {
        throw invalidRequest('invalid_routed_append');
      }
      intended = hashContent(finalContent);
    } else if (holdsStructure(current.content)) {
      throw hasChildPages();
    }
    return {
      reconciliationKey: this.treeKey(
        operation,
        parsed.operationId,
        state,
        intended,
        title,
        current.contentHash,
      ),
    };
  }

  /** The governed root holding a page-tree page, or undefined. */
  private async treeRoot(
    page: PageObjectResponse,
    access: ProviderAccessScope,
    signal: AbortSignal,
  ): Promise<NotionGovernedRoot | undefined> {
    const snapshot = treeSnapshot(page);
    if (snapshot === undefined) return undefined;
    return await this.#scopeGuard.resolveAuthorizedRoot(
      { ...snapshot, inTrash: false },
      access,
      signal,
    );
  }

  private async loadTreeTarget(
    request: ParsedTargetRequest,
    page: unknown,
    signal: AbortSignal,
  ): Promise<TreeTargetState> {
    if (!isNotionPage(page) || page.id !== request.providerRecordId) {
      throw unavailable('load');
    }
    if (page.in_trash) throw notFound();
    const root = await this.treeRoot(page, request.access, signal);
    if (root === undefined) throw notFound();
    if (
      !isTreePage(page) ||
      canonicalNotionId(page.id) === canonicalNotionId(root.notionObject.id)
    ) {
      throw notWritable();
    }
    if (request.integrity === undefined) throw versionRequired();
    if (page.last_edited_time !== request.expectedProviderVersion) {
      throw staleVersion();
    }
    const title = titleProperty(page);
    if (title === undefined) {
      throw invalidRequest('invalid_notion_record_metadata');
    }
    return {
      page,
      root,
      title: title.title,
      titleKey: title.key,
      parentPageId: page.parent.page_id,
    };
  }

  /** The live body, checked against the fingerprint or the client's hash. */
  private async verifyTreeContent(
    state: TreeTargetState,
    integrity: TargetIntegrity | undefined,
    signal: AbortSignal,
  ): Promise<{ readonly content: string; readonly contentHash: string }> {
    const content = await this.retrieveMarkdown(
      providerRecordId(state.page.id),
      signal,
    );
    const contentHash = hashContent(content);
    // Same-minute outside edits keep the version: compare the body (SR-5).
    if (
      integrity === undefined ||
      (integrity.contentHash !== undefined &&
        integrity.contentHash !== contentHash)
    ) {
      throw staleVersion();
    }
    return { content, contentHash };
  }

  /** Re-read just before writing: same root, same title, same version. */
  private async refreshTree(
    initial: TreeTargetState,
    request: ParsedTargetRequest,
    operation: 'update' | 'append' | 'trash',
    signal: AbortSignal,
  ): Promise<TreeTargetState> {
    const page = await this.retrieveForWrite(request, operation, signal);
    const refreshed = await this.loadTreeTarget(request, page, signal);
    if (
      refreshed.root.rootRef !== initial.root.rootRef ||
      refreshed.title !== initial.title ||
      refreshed.titleKey !== initial.titleKey ||
      refreshed.parentPageId !== initial.parentPageId
    ) {
      throw targetChanged();
    }
    return refreshed;
  }

  private treeKey(
    operation: 'update' | 'append' | 'trash',
    operationId: OperationId,
    state: TreeTargetState,
    contentHash: string,
    title: string,
    priorContentHash: string,
  ): string {
    return createReconciliationKey({
      operation,
      operationId,
      rootRef: state.root.rootRef,
      contentHash,
      contentType: 'text/markdown',
      titleHash: hashContent(title),
      priorContentHash,
    });
  }

  /** The page after a write: same page, same parent, the expected title. */
  private async verifiedTreePage(
    state: TreeTargetState,
    title: string,
    inTrash: boolean,
    signal: AbortSignal,
  ): Promise<PageObjectResponse | undefined> {
    const page = await callWithCancellation(signal, () =>
      this.#client.pages.retrieve({ page_id: state.page.id }),
    );
    return isTreePage(page) &&
      page.id === state.page.id &&
      page.parent.page_id === state.parentPageId &&
      page.in_trash === inTrash &&
      titleProperty(page)?.title === title
      ? page
      : undefined;
  }

  private async updateTree(
    request: ParsedUpdateRequest,
    page: unknown,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    const state = await this.loadTreeTarget(request, page, signal);
    const current = await this.verifyTreeContent(
      state,
      request.integrity,
      signal,
    );
    const content = request.mutation.content;
    if (content !== undefined) {
      if (holdsStructure(current.content)) throw useAppendOrSectionEdit();
      if (request.integrity?.fullRead !== true) throw fullReadRequired();
    }
    const refreshed = await this.refreshTree(state, request, 'update', signal);
    const title = request.mutation.title ?? refreshed.title;
    if (content === undefined) {
      return await this.renameTree(
        refreshed,
        request.operationId,
        title,
        current.contentHash,
        signal,
      );
    }
    return await this.writeTreeContent(
      refreshed,
      request.operationId,
      'update',
      title,
      content,
      current.contentHash,
      signal,
    );
  }

  private async appendTree(
    request: ParsedAppendRequest,
    page: unknown,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    const state = await this.loadTreeTarget(request, page, signal);
    const current = await this.verifyTreeContent(
      state,
      request.integrity,
      signal,
    );
    const finalContent = `${current.content}${request.content}`;
    if (!contentWithinBound(finalContent)) {
      throw invalidRequest('invalid_routed_append');
    }
    const refreshed = await this.refreshTree(state, request, 'append', signal);
    return await this.writeTreeContent(
      refreshed,
      request.operationId,
      'append',
      refreshed.title,
      finalContent,
      current.contentHash,
      signal,
      request.content,
    );
  }

  private async trashTree(
    request: ParsedTrashRequest,
    page: unknown,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    const state = await this.loadTreeTarget(request, page, signal);
    const current = await this.verifyTreeContent(
      state,
      request.integrity,
      signal,
    );
    // Trashing a page trashes everything under it: never a routine delete.
    if (holdsStructure(current.content)) throw hasChildPages();
    const refreshed = await this.refreshTree(state, request, 'trash', signal);
    const reconciliationKey = this.treeKey(
      'trash',
      request.operationId,
      refreshed,
      current.contentHash,
      refreshed.title,
      current.contentHash,
    );
    try {
      const response = await callWithCancellation(signal, () =>
        this.#client.pages.update({
          page_id: refreshed.page.id,
          in_trash: true,
        }),
      );
      if (
        !isTreePage(response) ||
        response.id !== refreshed.page.id ||
        !response.in_trash
      ) {
        return { outcome: 'unknown', reconciliationKey };
      }
      return {
        outcome: 'completed',
        record: treeReference(
          response,
          refreshed.root,
          refreshed.title,
          current.contentHash,
        ),
      };
    } catch (error) {
      if (isKnownRejectedWrite(error)) throw unavailable('trash', error);
      return { outcome: 'unknown', reconciliationKey };
    }
  }

  private async renameTree(
    state: TreeTargetState,
    operationId: OperationId,
    title: string,
    contentHash: string,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    const reconciliationKey = this.treeKey(
      'update',
      operationId,
      state,
      contentHash,
      title,
      contentHash,
    );
    try {
      const response = await callWithCancellation(signal, () =>
        this.#client.pages.update({
          page_id: state.page.id,
          properties: { [state.titleKey]: { title: textProperty(title) } },
        }),
      );
      if (
        !isTreePage(response) ||
        response.id !== state.page.id ||
        response.in_trash ||
        titleProperty(response)?.title !== title
      ) {
        return { outcome: 'unknown', reconciliationKey };
      }
      return {
        outcome: 'completed',
        record: treeReference(response, state.root, title, contentHash),
      };
    } catch (error) {
      if (isKnownRejectedWrite(error)) throw unavailable('update', error);
      return { outcome: 'unknown', reconciliationKey };
    }
  }

  private async writeTreeContent(
    state: TreeTargetState,
    operationId: OperationId,
    operation: 'update' | 'append',
    title: string,
    finalContent: string,
    priorContentHash: string,
    signal: AbortSignal,
    appendedContent?: string,
  ): Promise<ProviderMutationResult> {
    let contentHash = hashContent(finalContent);
    let reconciliationKey = this.treeKey(
      operation,
      operationId,
      state,
      contentHash,
      title,
      priorContentHash,
    );
    let written = false;
    try {
      if (title !== state.title) {
        const renamed = await callWithCancellation(signal, () =>
          this.#client.pages.update({
            page_id: state.page.id,
            properties: { [state.titleKey]: { title: textProperty(title) } },
          }),
        );
        written = true;
        if (
          !isTreePage(renamed) ||
          renamed.id !== state.page.id ||
          titleProperty(renamed)?.title !== title
        ) {
          return { outcome: 'unknown', reconciliationKey };
        }
      }
      const response = await callWithCancellation(signal, () =>
        appendedContent === undefined
          ? this.#client.pages.updateMarkdown({
              page_id: state.page.id,
              type: 'replace_content',
              replace_content: {
                new_str: finalContent,
                // Never delete child pages or databases (amendment 4.3).
                allow_deleting_content: false,
              },
              allow_async: false,
            })
          : this.#client.pages.updateMarkdown({
              page_id: state.page.id,
              type: 'insert_content',
              insert_content: {
                content: appendedContent,
                position: { type: 'end' },
              },
              allow_async: false,
            }),
      );
      written = true;
      if (!isCompleteMarkdownResponse(response, state.page.id)) {
        return { outcome: 'unknown', reconciliationKey };
      }
      if (response.markdown !== finalContent) {
        if (
          !separatorsOnly(response.markdown, finalContent) &&
          (appendedContent === undefined ||
            !landedAsNewBlock(
              response.markdown,
              finalContent.slice(
                0,
                finalContent.length - appendedContent.length,
              ),
              appendedContent,
            ))
        ) {
          return { outcome: 'unknown', reconciliationKey };
        }
        contentHash = hashContent(response.markdown);
        reconciliationKey = this.treeKey(
          operation,
          operationId,
          state,
          contentHash,
          title,
          priorContentHash,
        );
      }
      const finalPage = await this.verifiedTreePage(
        state,
        title,
        false,
        signal,
      );
      if (finalPage === undefined) {
        return { outcome: 'unknown', reconciliationKey };
      }
      return {
        outcome: 'completed',
        record: treeReference(finalPage, state.root, title, contentHash),
      };
    } catch (error) {
      if (!written && isKnownRejectedWrite(error)) {
        throw unavailable('update_content', error);
      }
      return { outcome: 'unknown', reconciliationKey };
    }
  }

  /**
   * A page-tree write whose answer was lost. Without a marker property, proof
   * is the body and title the write intended; anything else is inconclusive,
   * never "not found", so nothing is ever repeated on a guess.
   */
  private async reconcileTree(
    request: ReconciliationRequest,
    page: PageObjectResponse,
    access: ReturnType<NotionScopeGuard['snapshotAccess']>,
    key: ParsedReconciliationKey | undefined,
    signal: AbortSignal,
  ): Promise<ReconciliationResult> {
    if (key === undefined || !isTreePage(page)) {
      return { outcome: 'inconclusive' };
    }
    const root = await this.treeRoot(page, access, signal);
    const title = titleProperty(page);
    if (
      root === undefined ||
      root.rootRef !== key.rootRef ||
      title === undefined ||
      hashContent(title.title) !== key.titleHash ||
      key.contentTypeHash !== hashContent('text/markdown') ||
      page.in_trash !== (request.operation === 'trash')
    ) {
      return { outcome: 'inconclusive' };
    }
    let content: string;
    try {
      content = await this.retrieveMarkdown(providerRecordId(page.id), signal);
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw cancellation();
      }
      throw unavailable('reconcile_content', error);
    }
    const bodyHash = hashContent(content);
    if (bodyHash !== key.contentHash) {
      // SR-6: still the body from before the write, so it did not land.
      // Only a body-changing write can tell; nothing is ever repeated.
      return key.priorContentHash !== undefined &&
        key.priorContentHash !== key.contentHash &&
        bodyHash === key.priorContentHash
        ? { outcome: 'not_found' }
        : { outcome: 'inconclusive' };
    }
    return {
      outcome: 'completed',
      record: treeReference(page, root, title.title, key.contentHash),
    };
  }

  // --- Reconciliation (docs/engineering/2026-11-10-reconciliation-design.md).
  // Only data-source roots carry the marker properties, so only they are
  // scanned and adopted. Bodies are read to hash them and never returned.

  reconciliationRoots(): readonly string[] {
    return [...this.#targets.values()].map((target) => target.root.rootRef);
  }

  async scanForReconciliation(
    request: ReconciliationScanRequest,
    signal: AbortSignal,
  ): Promise<ReconciliationScanPage> {
    if (signal.aborted) throw cancellation();
    if (
      !Number.isInteger(request.maxRecords) ||
      request.maxRecords < 1 ||
      request.maxRecords > 1_000
    ) {
      throw invalidRequest('invalid_reconciliation_scan');
    }
    const target = [...this.#targets.values()].find(
      (candidate) => candidate.root.rootRef === request.rootRef,
    );
    if (target === undefined) {
      throw invalidRequest('reconciliation_root_not_writable');
    }
    const candidates: ReconciliationCandidate[] = [];
    let complete = true;
    let cursor: string | undefined;
    for (;;) {
      let response: unknown;
      try {
        response = await callWithCancellation(signal, () =>
          this.#client.dataSources.query({
            data_source_id: target.dataSourceId,
            page_size: 100,
            result_type: 'page',
            ...(cursor === undefined ? {} : { start_cursor: cursor }),
            ...(request.editedSince === undefined
              ? {}
              : {
                  filter: {
                    timestamp: 'last_edited_time',
                    last_edited_time: {
                      on_or_after: request.editedSince.toISOString(),
                    },
                  },
                }),
            sorts: [{ timestamp: 'last_edited_time', direction: 'ascending' }],
          }),
        );
      } catch (error) {
        if (error instanceof DOMException && error.name === 'AbortError') {
          throw cancellation();
        }
        throw unavailable('reconciliation_scan', error);
      }
      const listed = scanQueryPage(response);
      if (listed === undefined) throw unavailable('reconciliation_scan');
      for (const page of listed.pages) {
        if (page.in_trash) continue;
        if (candidates.length >= request.maxRecords) {
          complete = false;
          break;
        }
        const candidate = await this.classifyForReconciliation(
          page,
          target,
          signal,
        );
        if (candidate === undefined) {
          complete = false;
          continue;
        }
        candidates.push(candidate);
      }
      if (!complete || listed.nextCursor === undefined) break;
      if (candidates.length >= request.maxRecords) {
        complete = false;
        break;
      }
      cursor = listed.nextCursor;
    }
    return { candidates: Object.freeze(candidates), complete };
  }

  private async classifyForReconciliation(
    page: PageObjectResponse,
    target: MutationTargetSnapshot,
    signal: AbortSignal,
  ): Promise<ReconciliationCandidate | undefined> {
    let body: string;
    try {
      body = await this.retrieveMarkdown(providerRecordId(page.id), signal);
    } catch (error) {
      if (error instanceof DOMException) throw error;
      return undefined;
    }
    const bodyHash = hashContent(body);
    const storedHash = propertyText(
      page,
      target.propertyIds.contentHash,
      'rich_text',
    );
    const contentType = propertyText(
      page,
      target.propertyIds.contentType,
      'rich_text',
    );
    const managed =
      storedHash !== undefined &&
      /^[0-9a-f]{64}$/u.test(storedHash) &&
      contentType !== undefined &&
      supportedContentTypes.has(contentType);
    const markerOperationId = parseMarkerOperation(
      propertyText(page, target.propertyIds.operationMarker, 'rich_text'),
    );
    return {
      providerRecordId: providerRecordId(page.id),
      rootRef: target.root.rootRef,
      providerVersion: page.last_edited_time,
      editedAt: new Date(page.last_edited_time),
      integrity: !managed
        ? 'unmanaged'
        : storedHashMatches(storedHash, body)
          ? 'consistent'
          : 'drifted',
      contentHash: bodyHash,
      ...(markerOperationId === undefined ? {} : { markerOperationId }),
    };
  }

  /**
   * Where a page sits now, by a fresh ancestry walk over every configured
   * root (security review SR-12, T-27); a stored alias location is never
   * consulted. The gateway decides whether the caller may place there.
   */
  async resolvePlacement(
    id: ProviderRecordId,
    signal: AbortSignal,
  ): Promise<PlacementResolution> {
    if (signal.aborted) throw cancellation();
    if (!validNotionObjectId(id)) return { kind: 'not_found' };
    let page: unknown;
    try {
      page = await callWithCancellation(signal, () =>
        this.#client.pages.retrieve({ page_id: id }),
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw cancellation();
      }
      if (
        isNotionClientError(error) &&
        error.code === APIErrorCode.ObjectNotFound
      ) {
        return { kind: 'not_found' };
      }
      throw unavailable('load', error);
    }
    if (
      !isNotionPage(page) ||
      canonicalNotionId(page.id) !== canonicalNotionId(id)
    ) {
      throw unavailable('load');
    }
    if (page.in_trash) return { kind: 'not_found' };
    // A row is placed by its database, which must itself be a root.
    if (page.parent.type === 'data_source_id') {
      const parentSource = canonicalNotionId(page.parent.data_source_id);
      if (
        !this.#scopeGuardRoots.some(
          (root) =>
            root.notionObject.kind === 'data_source' &&
            canonicalNotionId(root.notionObject.id) === parentSource,
        )
      ) {
        return { kind: 'unregistered_database_row' };
      }
    } else if (page.parent.type === 'database_id') {
      return { kind: 'unregistered_database_row' };
    }
    const root = await this.#scopeGuard.resolveAuthorizedRoot(
      { ...snapshotWithTitle(page, ''), inTrash: false },
      this.gatewayAccess(),
      signal,
    );
    if (root === undefined) return { kind: 'outside_roots' };
    const recordId = providerRecordId(page.id);
    if (page.parent.type === 'data_source_id') {
      return {
        kind: 'database_row',
        providerRecordId: recordId,
        rootRef: root.rootRef,
      };
    }
    if (
      root.notionObject.kind === 'page' &&
      canonicalNotionId(root.notionObject.id) === canonicalNotionId(page.id)
    ) {
      return {
        kind: 'page',
        providerRecordId: recordId,
        rootRef: root.rootRef,
      };
    }
    if (page.parent.type !== 'page_id' || root.notionObject.kind !== 'page') {
      return { kind: 'unsupported_parent' };
    }
    return { kind: 'page', providerRecordId: recordId, rootRef: root.rootRef };
  }

  /**
   * The page a placed record goes under, checked again just before the
   * write: still a live page whose nearest root is the routed one.
   */
  private async placementParent(
    request: ParsedCreateRequest & { readonly parentRecordId: string },
    root: NotionGovernedRoot,
    signal: AbortSignal,
  ): Promise<string> {
    const moved = () => invalidRequest('placement_parent_moved');
    if (
      root.notionObject.kind === 'page' &&
      canonicalNotionId(root.notionObject.id) ===
        canonicalNotionId(request.parentRecordId)
    ) {
      return root.notionObject.id;
    }
    let page: unknown;
    try {
      page = await callWithCancellation(signal, () =>
        this.#client.pages.retrieve({ page_id: request.parentRecordId }),
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw cancellation();
      }
      if (
        isNotionClientError(error) &&
        error.code === APIErrorCode.ObjectNotFound
      ) {
        throw moved();
      }
      throw unavailable('load', error);
    }
    if (!isTreePage(page) || page.in_trash) throw moved();
    const current = await this.#scopeGuard.resolveAuthorizedRoot(
      { ...snapshotWithTitle(page, ''), inTrash: false },
      request.access,
      signal,
    );
    if (current?.rootRef !== root.rootRef) throw moved();
    return page.id;
  }

  /**
   * The write-ahead key of a create under a page-tree page: exactly the key a
   * lost answer reports (security review SR-6). A marker-carrying database
   * row needs none. Never writes and makes no provider call.
   */
  planCreate(
    request: RoutedCreate,
    signal: AbortSignal,
  ): Promise<WriteIntent | undefined> {
    if (signal.aborted) return Promise.reject(cancellation());
    const safeRequest = parseCreateRequest(request);
    if (safeRequest === undefined) {
      return Promise.reject(invalidRequest('invalid_routed_create'));
    }
    const root = this.pageRoot(safeRequest.containerRef);
    if (this.#targets.has(safeRequest.containerRef) || root === undefined) {
      return Promise.resolve(undefined);
    }
    return Promise.resolve({
      reconciliationKey: pageCreateKey(safeRequest, root),
    });
  }

  acceptsCreate(containerRef: string): boolean {
    return (
      this.#targets.has(containerRef) ||
      this.pageRoot(containerRef) !== undefined
    );
  }

  /** A governed page root that accepts new child pages (amendment 4.3). */
  private pageRoot(containerRef: string): NotionGovernedRoot | undefined {
    return this.#scopeGuardRoots.find(
      (root) =>
        root.rootRef === containerRef && root.notionObject.kind === 'page',
    );
  }

  /**
   * A new record under a page root: a plain child page with only a title,
   * tracked by SIM-G's fingerprint. A page carries no operation marker, so a
   * lost response is never claimed to have landed or not: it stays
   * `outcome_unknown` for a person (security review SR-6).
   */
  /**
   * Puts back a leading heading Notion stripped from a page this operation
   * just created, as a heading block at the top of the page (the block API
   * does no markdown title extraction), then requires Notion to hold exactly
   * the intended body. The heading is put back even if the read-back still
   * differs; the create then stays unconfirmed.
   */
  private async restoreLeadingHeading(
    pageId: string,
    intended: string,
    stored: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const heading = leadingHeading(intended);
    const blocks = this.#client.blocks;
    if (
      heading === undefined ||
      blocks === undefined ||
      heading.text.length > maxHeadingTextLength ||
      !droppedLeadingHeading(intended, stored)
    ) {
      return undefined;
    }
    await callWithCancellation(signal, () =>
      blocks.children.append({
        block_id: pageId,
        children: [
          {
            object: 'block',
            type: 'heading_1',
            heading_1: { rich_text: textProperty(heading.text) },
          },
        ],
        position: { type: 'start' },
      }),
    );
    return await this.retrieveMarkdown(providerRecordId(pageId), signal);
  }

  private async createUnderPage(
    request: ParsedCreateRequest,
    root: NotionGovernedRoot,
    signal: AbortSignal,
  ): Promise<ProviderMutationResult> {
    const parentId =
      request.parentRecordId === undefined
        ? root.notionObject.id
        : await this.placementParent(
            { ...request, parentRecordId: request.parentRecordId },
            root,
            signal,
          );
    const contentHash = hashContent(request.content);
    const reconciliationKey = pageCreateKey(request, root);
    let response: unknown;
    try {
      response = await callWithCancellation(signal, () =>
        this.#client.pages.create({
          parent: { type: 'page_id', page_id: parentId },
          properties: { title: { title: textProperty(request.title) } },
          markdown: request.content,
          allow_async: false,
        }),
      );
    } catch (error) {
      if (isKnownRejectedWrite(error)) throw unavailable('create', error);
      return { outcome: 'unknown', reconciliationKey };
    }
    try {
      if (
        !isTreePage(response) ||
        canonicalNotionId(response.parent.page_id) !==
          canonicalNotionId(parentId) ||
        response.in_trash ||
        titleProperty(response)?.title !== request.title
      ) {
        return { outcome: 'unknown', reconciliationKey };
      }
      const read = await this.retrieveMarkdown(
        providerRecordId(response.id),
        signal,
      );
      const stored =
        read === request.content
          ? read
          : ((await this.restoreLeadingHeading(
              response.id,
              request.content,
              read,
              signal,
            )) ?? read);
      if (stored === request.content) {
        return {
          outcome: 'completed',
          record: treeReference(response, root, request.title, contentHash),
        };
      }
      // Notion reads top-level blocks back one line break apart, so a body
      // written with blank lines never reads back byte-identical (Tester dev
      // QA, 2026-12-14). Any other difference stays unconfirmed. The
      // fingerprint names what Notion holds, which reconciliation re-reads.
      if (blockLines(stored) !== blockLines(request.content)) {
        return { outcome: 'unknown', reconciliationKey };
      }
      return {
        outcome: 'completed',
        record: treeReference(
          response,
          root,
          request.title,
          hashContent(stored),
        ),
      };
    } catch {
      return { outcome: 'unknown', reconciliationKey };
    }
  }

  async inspectRecord(
    pageId: ProviderRecordId,
    signal: AbortSignal,
  ): Promise<RecordInspection> {
    if (signal.aborted) throw cancellation();
    let page: unknown;
    try {
      page = await callWithCancellation(signal, () =>
        this.#client.pages.retrieve({ page_id: pageId }),
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw cancellation();
      }
      if (
        isNotionClientError(error) &&
        error.code === APIErrorCode.ObjectNotFound
      ) {
        return { integrity: 'not_found' };
      }
      throw unavailable('load', error);
    }
    // A page-tree page carries no markers: adopt-on-write (amendment 4.3).
    if (isTreePage(page)) return await this.inspectTreePage(page, signal);
    if (!isFullMutationPage(page)) return { integrity: 'not_writable' };
    if (page.in_trash) return { integrity: 'not_found' };
    const target = [...this.#targets.values()].find(
      (candidate) =>
        page.parent.type === 'data_source_id' &&
        page.parent.data_source_id === candidate.dataSourceId,
    );
    if (target === undefined) return { integrity: 'not_writable' };
    const candidate = await this.classifyForReconciliation(
      page,
      target,
      signal,
    );
    if (candidate === undefined) throw unavailable('read_content');
    return {
      integrity: candidate.integrity,
      providerVersion: candidate.providerVersion,
      ...(candidate.contentHash === undefined
        ? {}
        : { contentHash: candidate.contentHash }),
    };
  }

  private async inspectTreePage(
    page: PageObjectResponse,
    signal: AbortSignal,
  ): Promise<RecordInspection> {
    if (page.in_trash) return { integrity: 'not_found' };
    const root = await this.treeRoot(page, this.gatewayAccess(), signal);
    if (
      root === undefined ||
      canonicalNotionId(page.id) === canonicalNotionId(root.notionObject.id) ||
      titleProperty(page) === undefined
    ) {
      return { integrity: 'not_writable' };
    }
    const content = await this.retrieveMarkdown(
      providerRecordId(page.id),
      signal,
    );
    return {
      integrity: 'adoptable',
      providerVersion: page.last_edited_time,
      contentHash: hashContent(content),
    };
  }

  /**
   * One fingerprinted record's current state for the reconciliation scan
   * (amendment 4.3). One metadata read; the body is read and hashed only
   * when the version moved. Never returns content.
   */
  async observeRecord(
    request: RecordObservationRequest,
    signal: AbortSignal,
  ): Promise<RecordObservationResult> {
    if (signal.aborted) throw cancellation();
    if (
      !validNotionObjectId(request.providerRecordId) ||
      !validText(request.knownProviderVersion, maxIdentifierLength)
    ) {
      throw invalidRequest('invalid_record_observation');
    }
    let page: unknown;
    try {
      page = await callWithCancellation(signal, () =>
        this.#client.pages.retrieve({ page_id: request.providerRecordId }),
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw cancellation();
      }
      if (
        isNotionClientError(error) &&
        error.code === APIErrorCode.ObjectNotFound
      ) {
        return { state: 'missing' };
      }
      throw unavailable('load', error);
    }
    if (!isNotionPage(page) || page.in_trash) return { state: 'missing' };
    const legacy = [...this.#targets.values()].find(
      (target) =>
        page.parent.type === 'data_source_id' &&
        page.parent.data_source_id === target.dataSourceId,
    );
    let rootRef: string;
    if (legacy !== undefined) {
      rootRef = legacy.root.rootRef;
    } else {
      const root = isTreePage(page)
        ? await this.treeRoot(page, this.gatewayAccess(), signal)
        : undefined;
      if (root === undefined) return { state: 'missing' };
      rootRef = root.rootRef;
    }
    const base = {
      state: 'present' as const,
      rootRef,
      providerVersion: page.last_edited_time,
      legacyMarkers: legacy !== undefined,
    };
    if (page.last_edited_time === request.knownProviderVersion) return base;
    const content = await this.retrieveMarkdown(
      providerRecordId(page.id),
      signal,
    );
    return { ...base, contentHash: hashContent(content) };
  }

  async describeForReconciliation(
    pageId: ProviderRecordId,
    signal: AbortSignal,
  ): Promise<ReconciliationRecordDescription> {
    if (signal.aborted) throw cancellation();
    let page: unknown;
    try {
      page = await callWithCancellation(signal, () =>
        this.#client.pages.retrieve({ page_id: pageId }),
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw cancellation();
      }
      if (
        isNotionClientError(error) &&
        error.code === APIErrorCode.ObjectNotFound
      ) {
        return { state: 'missing' };
      }
      throw unavailable('describe', error);
    }
    if (!isFullMutationPage(page) || page.in_trash) return { state: 'missing' };
    const target = [...this.#targets.values()].find(
      (candidate) =>
        page.parent.type === 'data_source_id' &&
        page.parent.data_source_id === candidate.dataSourceId,
    );
    if (target === undefined) return { state: 'missing' };
    const names = new Map<string, Promise<string | undefined>>();
    const nameOf = (reference: unknown): Promise<string | undefined> => {
      const id = userReferenceId(reference);
      if (id === undefined) return Promise.resolve(undefined);
      const cached = names.get(id);
      if (cached !== undefined) return cached;
      const lookup = this.userName(id, signal);
      names.set(id, lookup);
      return lookup;
    };
    const [createdBy, lastEditedBy] = await Promise.all([
      nameOf(page.created_by),
      nameOf(page.last_edited_by),
    ]);
    const link = safeNotionLink(page.url);
    const marker = describeMarker(
      propertyText(page, target.propertyIds.operationMarker, 'rich_text'),
    );
    return {
      state: 'present',
      brainRecordId: brainRecordId(`brn_notion_${page.id.replaceAll('-', '')}`),
      title:
        propertyText(page, target.propertyIds.title, 'title')?.slice(
          0,
          maxTitleLength,
        ) ?? '',
      ...(link === undefined ? {} : { link }),
      canonicalLocation: {
        provider: 'notion',
        containerRef: target.root.rootRef,
        displayPath: target.root.displayPath,
      },
      createdAt: new Date(page.created_time),
      ...(createdBy === undefined ? {} : { createdBy }),
      lastEditedAt: new Date(page.last_edited_time),
      ...(lastEditedBy === undefined ? {} : { lastEditedBy }),
      ...(marker === undefined ? {} : { gatewayMarker: marker }),
    };
  }

  /** A person's or bot's display name, or nothing when Notion will not say. */
  private async userName(
    userId: string,
    signal: AbortSignal,
  ): Promise<string | undefined> {
    const users = this.#client.users;
    if (users === undefined) return undefined;
    try {
      const found: unknown = await callWithCancellation(signal, () =>
        users.retrieve({ user_id: userId }),
      );
      if (typeof found !== 'object' || found === null) return undefined;
      const name = (found as Readonly<Record<string, unknown>>)['name'];
      return typeof name === 'string' && name.trim().length > 0
        ? name.trim().slice(0, 200)
        : undefined;
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw cancellation();
      }
      return undefined;
    }
  }

  async adoptRecord(
    request: AdoptionRequest,
    signal: AbortSignal,
  ): Promise<AdoptionResult> {
    if (signal.aborted) throw cancellation();
    if (!/^rcf_[A-Za-z0-9_-]{22}$/u.test(request.findingId)) {
      throw invalidRequest('invalid_finding_id');
    }
    let page: unknown;
    try {
      page = await callWithCancellation(signal, () =>
        this.#client.pages.retrieve({ page_id: request.providerRecordId }),
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw cancellation();
      }
      if (
        isNotionClientError(error) &&
        error.code === APIErrorCode.ObjectNotFound
      ) {
        return { outcome: 'not_found' };
      }
      throw unavailable('adopt_load', error);
    }
    if (!isFullMutationPage(page) || page.in_trash) {
      return { outcome: 'not_found' };
    }
    const target = [...this.#targets.values()].find(
      (candidate) =>
        page.parent.type === 'data_source_id' &&
        page.parent.data_source_id === candidate.dataSourceId,
    );
    if (target === undefined) return { outcome: 'not_found' };
    if (page.last_edited_time !== request.expectedProviderVersion) {
      return { outcome: 'changed' };
    }
    const body = await this.retrieveMarkdown(providerRecordId(page.id), signal);
    const contentHash = hashContent(body);
    if (
      request.expectedContentHash !== undefined &&
      request.expectedContentHash !== contentHash
    ) {
      return { outcome: 'changed' };
    }
    const existingType = propertyText(
      page,
      target.propertyIds.contentType,
      'rich_text',
    );
    const contentType =
      existingType !== undefined && supportedContentTypes.has(existingType)
        ? existingType
        : 'text/markdown';
    const expectedMarker = `adopt:${request.findingId}`;
    let response: unknown;
    try {
      response = await callWithCancellation(signal, () =>
        this.#client.pages.update({
          page_id: page.id,
          properties: {
            [target.propertyIds.operationMarker]: {
              rich_text: textProperty(expectedMarker),
            },
            [target.propertyIds.contentType]: {
              rich_text: textProperty(contentType),
            },
            [target.propertyIds.contentHash]: {
              rich_text: textProperty(contentHash),
            },
          },
        }),
      );
    } catch (error) {
      if (error instanceof DOMException && error.name === 'AbortError') {
        throw cancellation();
      }
      throw unavailable('adopt', error);
    }
    if (
      !isFullMutationPage(response) ||
      response.id !== page.id ||
      !pageMatchesTarget(response, target, expectedMarker) ||
      propertyText(response, target.propertyIds.contentHash, 'rich_text') !==
        contentHash
    ) {
      throw unavailable('adopt');
    }
    return {
      outcome: 'adopted',
      providerVersion: response.last_edited_time,
      contentHash,
    };
  }
}

/** One page of a reconciliation query; any page may be partial. */
function scanQueryPage(value: unknown):
  | {
      readonly pages: readonly PageObjectResponse[];
      readonly nextCursor?: string;
    }
  | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return undefined;
  }
  const record = value as Readonly<Record<string, unknown>>;
  if (
    record['object'] !== 'list' ||
    typeof record['has_more'] !== 'boolean' ||
    !Array.isArray(record['results'])
  ) {
    return undefined;
  }
  const pages = record['results'].filter(isFullMutationPage);
  if (pages.length !== record['results'].length) return undefined;
  const cursor = record['next_cursor'];
  if (
    record['has_more'] &&
    (typeof cursor !== 'string' || cursor.length === 0)
  ) {
    return undefined;
  }
  return {
    pages,
    ...(record['has_more'] && typeof cursor === 'string'
      ? { nextCursor: cursor }
      : {}),
  };
}

function userReferenceId(reference: unknown): string | undefined {
  if (typeof reference !== 'object' || reference === null) return undefined;
  const id = (reference as Readonly<Record<string, unknown>>)['id'];
  return typeof id === 'string' && /^[0-9a-f-]{32,36}$/u.test(id)
    ? id
    : undefined;
}

const notionLinkHosts = new Set([
  'www.notion.so',
  'notion.so',
  'app.notion.com',
]);

function safeNotionLink(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' &&
      (notionLinkHosts.has(url.hostname) ||
        url.hostname.endsWith('.notion.site'))
      ? url.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

function describeMarker(
  value: string | undefined,
):
  | { readonly kind: GatewayMarkerKind; readonly operationId?: OperationId }
  | undefined {
  if (value === undefined || value.length === 0) return undefined;
  const operation = parseMarkerOperation(value);
  const kind = /^(create|update|append|trash|adopt):/u.exec(value)?.[1] as
    GatewayMarkerKind | undefined;
  if (kind === undefined) return { kind: 'other' };
  return operation === undefined ? { kind } : { kind, operationId: operation };
}

function parseMarkerOperation(
  value: string | undefined,
): OperationId | undefined {
  const match =
    /^(?:create|update|append|trash):(op_[A-Za-z0-9_-]{1,500})$/u.exec(
      value ?? '',
    );
  if (match?.[1] === undefined) return undefined;
  try {
    return operationId(match[1]);
  } catch {
    return undefined;
  }
}

function samePolicy(
  left: RecordPolicyMetadata,
  right: RecordPolicyMetadata,
): boolean {
  return (
    left.scope === right.scope &&
    left.sensitivity === right.sensitivity &&
    left.protectedClass === right.protectedClass
  );
}
