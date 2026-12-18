import { createHash } from 'node:crypto';

import { beforeEach, describe, expect, it } from 'vitest';

import {
  SafetyReviewBrowserService,
  safetyReviewStatePrefix,
  type SafetyReviewResponse,
} from '../../../src/application/safety-review-browser-service.js';
import {
  principalId,
  requestId,
  type PrincipalId,
} from '../../../src/domain/identifiers.js';
import type { BrainPrincipal } from '../../../src/domain/principal.js';
import type {
  ActiveSafetyReview,
  BeginSafetyReviewSignIn,
  RecordSafetyReviewSignIn,
  SafetyReviewStore,
  StartSafetyReview,
  StartSafetyReviewOutcome,
} from '../../../src/ports/safety-review-store.js';
import {
  fakeGoogle,
  googleClientId,
  hostedDomain,
  oauthIssuer,
  RecordingAudit,
  type FakeGoogle,
} from '../../support/oauth-fixtures.js';

/**
 * Starting and stopping a parent's safety review in the browser (amendment
 * 2026-11-21, 3.3 and 4.6; security review SR-7, SR-8 and SR-22; T-17).
 * Fictional household and values only.
 */
const now = new Date('2042-11-22T10:00:00.000Z');
const people: Record<string, BrainPrincipal> = {
  'synthetic-subject-operator': {
    id: principalId('prn_operator'),
    key: 'operator',
    displayName: 'Operator',
    role: 'owner_operator',
    status: 'active',
  },
  'synthetic-subject-participant': {
    id: principalId('prn_participant'),
    key: 'participant',
    displayName: 'Participant',
    role: 'family_participant',
    status: 'active',
  },
};

interface SignInRow {
  id: string;
  binding: string;
  state: string;
  nonce: string;
  verifier: string | null;
  principal?: PrincipalId;
  authTime?: Date;
  consumed: boolean;
  failed: boolean;
}

/** The browser-facing subset of the store, in memory. */
class FakeReviewStore {
  readonly signIns: SignInRow[] = [];
  readonly started: StartSafetyReview[] = [];
  readonly stopped: PrincipalId[] = [];
  active: ActiveSafetyReview | null = null;
  outcome: StartSafetyReviewOutcome | undefined;

  beginSignIn(request: BeginSafetyReviewSignIn) {
    this.signIns.push({
      id: request.id,
      binding: request.browserBindingHash,
      state: request.googleStateHash,
      nonce: request.googleNonceHash,
      verifier: request.googleCodeVerifier,
      consumed: false,
      failed: false,
    });
    return Promise.resolve(true);
  }
  findPendingSignIn(state: string, binding: string) {
    const row = this.signIns.find(
      (candidate) =>
        candidate.state === state &&
        candidate.binding === binding &&
        candidate.principal === undefined &&
        !candidate.failed,
    );
    return Promise.resolve(
      row === undefined || row.verifier === null
        ? null
        : {
            id: row.id,
            googleNonceHash: row.nonce,
            googleCodeVerifier: row.verifier,
          },
    );
  }
  failSignIn(id: string) {
    const row = this.signIns.find((candidate) => candidate.id === id);
    if (row !== undefined) row.failed = true;
    return Promise.resolve();
  }
  recordSignIn(request: RecordSafetyReviewSignIn) {
    const row = this.signIns.find((candidate) => candidate.id === request.id);
    if (row === undefined) return Promise.resolve(false);
    row.principal = request.principalId;
    row.authTime = request.authTime;
    row.verifier = null;
    return Promise.resolve(true);
  }
  findSignedIn(binding: string) {
    const row = this.signIns.find(
      (candidate) =>
        candidate.binding === binding && candidate.principal !== undefined,
    );
    if (row?.principal === undefined || row.authTime === undefined) {
      return Promise.resolve(null);
    }
    return Promise.resolve({
      id: row.id,
      principalId: row.principal,
      displayName: 'Operator',
      authTime: row.authTime,
      expiresAt: new Date(now.getTime() + 15 * 60_000),
      consumed: row.consumed,
    });
  }
  findActiveReviewForParent() {
    return Promise.resolve(this.active);
  }
  listReviewOptions() {
    return Promise.resolve({
      minors: [
        {
          principalId: principalId('prn_participant'),
          key: 'participant',
          displayName: 'Participant',
        },
      ],
      grants: [
        {
          grantId: 'ogr_synthetic_operator',
          clientId: 'chatgpt-synthetic',
          createdAt: new Date('2042-11-01T00:00:00.000Z'),
        },
      ],
    });
  }
  startReview(request: StartSafetyReview): Promise<StartSafetyReviewOutcome> {
    this.started.push(request);
    const row = this.signIns.find(
      (candidate) => candidate.id === request.signInId,
    );
    if (row !== undefined) row.consumed = true;
    const outcome = this.outcome ?? {
      kind: 'started' as const,
      review: {
        id: request.id,
        parentPrincipalId: request.parentPrincipalId,
        childPrincipalId: request.childPrincipalId,
        childKey: 'participant',
        grantId: request.grantId,
        rootRefs: request.rootRefs,
        rangeStart: new Date(`${request.rangeStart}T00:00:00.000Z`),
        rangeEnd: new Date(`${request.rangeEnd}T00:00:00.000Z`),
        startedAt: now,
        expiresAt: new Date(now.getTime() + 20 * 60_000),
      },
    };
    if (outcome.kind === 'started') this.active = outcome.review;
    return Promise.resolve(outcome);
  }
  stopReview(request: { parentPrincipalId: PrincipalId }) {
    this.stopped.push(request.parentPrincipalId);
    const review = this.active;
    this.active = null;
    return Promise.resolve(review);
  }
}

const surfaces = [
  {
    provider: 'notion' as const,
    scope: 'personal' as const,
    containerKey: 'notion.personal:participant',
    area: 'personal:participant',
    ownerPrincipalKey: 'participant',
  },
  {
    provider: 'notion' as const,
    scope: 'personal' as const,
    containerKey: 'notion.personal:participant/school',
    area: 'personal:participant',
    ownerPrincipalKey: 'participant',
  },
  {
    provider: 'notion' as const,
    scope: 'personal' as const,
    containerKey: 'notion.personal:steward',
    area: 'personal:steward',
    ownerPrincipalKey: 'steward',
  },
];

let google: FakeGoogle;
let store: FakeReviewStore;
let audit: RecordingAudit;
let service: SafetyReviewBrowserService;
let counter = 0;
const context = () => ({
  requestId: requestId(`req_synthetic_review_page_${String(++counter)}`),
  receivedAt: now,
});
const sha = (value: string) =>
  createHash('sha256').update(value, 'utf8').digest('hex');

beforeEach(async () => {
  google = await fakeGoogle(() => now);
  store = new FakeReviewStore();
  audit = new RecordingAudit();
  let random = 0;
  service = new SafetyReviewBrowserService(
    {
      issuer: oauthIssuer,
      clientId: 'fbg-browser-synthetic',
      google: { clientId: googleClientId, hostedDomain },
      surfaces,
    },
    {
      store: store as unknown as SafetyReviewStore,
      googleCodes: google.codeExchange,
      signIn: google.verifier,
      bindings: {
        findPrincipalByExternalIdentity: ({ externalSubject }) => {
          const principal = people[externalSubject];
          return Promise.resolve(
            principal === undefined
              ? null
              : {
                  principal,
                  issuer: 'https://accounts.google.com',
                  externalSubject,
                  email: `${principal.key}@example.invalid`,
                  enabled: true,
                },
          );
        },
      },
      audit,
      randomBytes: (size) => Buffer.alloc(size, ++random),
    },
  );
});

function redirect(response: SafetyReviewResponse): URL {
  if (response.kind !== 'redirect') throw new Error('expected a redirect');
  return new URL(response.location);
}

function cookieOf(response: SafetyReviewResponse): string {
  if (typeof response.cookie !== 'object') throw new Error('expected a cookie');
  return response.cookie.value;
}

/** Sign in through the fake Google as `subject`, `authAge` seconds ago. */
async function signIn(subject: string, authAgeSeconds: number | undefined) {
  const started = await service.start(context());
  const google_ = redirect(started);
  const cookie = cookieOf(started);
  const nonce = google_.searchParams.get('nonce') ?? '';
  google.next = {
    subject,
    email: `${subject}@example.invalid`,
    nonce,
    ...(authAgeSeconds === undefined ? {} : { authAgeSeconds }),
  };
  const callback = await service.googleCallback(
    new Map([
      ['state', [google_.searchParams.get('state') ?? '']],
      ['code', ['synthetic-code']],
    ]),
    cookie,
    context(),
    new AbortController().signal,
  );
  return { started, google: google_, cookie, callback };
}

function page(response: SafetyReviewResponse) {
  if (response.kind !== 'page') throw new Error('expected a page');
  return response.page;
}

const goodForm = (csrf: string, step: 'review' | 'start') => {
  const entries: [string, string[]][] = [
    ['csrf_token', [csrf]],
    ['step', [step]],
    ['child', ['prn_participant']],
    ['root', ['notion.personal:participant/school']],
    ['from', ['2042-11-01']],
    ['to', ['2042-11-21']],
    ['grant', ['ogr_synthetic_operator']],
    [
      'reason',
      ['Synthetic serious wellbeing concern about a fictional event.'],
    ],
    ['child_name', ['participant']],
  ];
  if (step === 'start') entries.push(['acknowledge', ['yes']]);
  return new Map<string, string[]>(entries);
};

async function formPage(cookie: string) {
  const shown = page(await service.page(cookie, context()));
  if (shown.kind !== 'form')
    throw new Error(`expected the form, got ${shown.kind}`);
  return shown;
}

describe('the fresh sign-in (SR-7, T-17)', () => {
  it('asks Google to re-authenticate, with max_age, as the review state', async () => {
    const started = await service.start(context());
    const location = redirect(started);
    expect(location.origin + location.pathname).toBe(
      'https://accounts.google.com/o/oauth2/v2/auth',
    );
    expect(location.searchParams.get('prompt')).toBe('login');
    expect(location.searchParams.get('max_age')).toBe('300');
    expect(
      location.searchParams.get('state')?.startsWith(safetyReviewStatePrefix),
    ).toBe(true);
    expect(location.searchParams.get('hd')).toBe(hostedDomain);
    expect(store.signIns[0]?.binding).toBe(sha(cookieOf(started)));
  });

  it('accepts a parent who just signed in', async () => {
    const { callback, cookie } = await signIn('synthetic-subject-operator', 20);
    expect(redirect(callback).pathname).toBe('/safety-review');
    expect(store.signIns[0]).toMatchObject({
      principal: 'prn_operator',
      authTime: new Date(now.getTime() - 20_000),
    });
    expect((await formPage(cookie)).children).toEqual([
      {
        principalId: 'prn_participant',
        displayName: 'Participant',
        roots: [
          {
            rootRef: 'notion.personal:participant',
            label: 'Whole section (Notion)',
          },
          {
            rootRef: 'notion.personal:participant/school',
            label: 'school (Notion)',
          },
        ],
      },
    ]);
  });

  it.each([
    ['without auth_time', undefined],
    ['authenticated too long ago', 600],
  ])('refuses a sign-in %s', async (_label, age) => {
    const { callback } = await signIn('synthetic-subject-operator', age);
    expect(callback).toMatchObject({
      kind: 'page',
      status: 403,
      page: { kind: 'error', reason: 'signin_not_fresh' },
    });
    expect(store.signIns[0]?.failed).toBe(true);
    expect(audit.events.at(-1)).toMatchObject({
      eventType: 'auth.confirm.refused',
      reasonCode: 'safety_review_signin_not_fresh',
    });
  });

  it('refuses a child', async () => {
    const { callback } = await signIn('synthetic-subject-participant', 5);
    expect(callback).toMatchObject({
      status: 403,
      page: { kind: 'error', reason: 'not_a_parent' },
    });
  });

  it('shows the start page only to the signed-in browser', async () => {
    await signIn('synthetic-subject-operator', 5);
    expect(page(await service.page(undefined, context()))).toEqual({
      kind: 'intro',
      host: 'brain-dev.example.invalid',
    });
    expect(page(await service.page('A'.repeat(43), context())).kind).toBe(
      'intro',
    );
  });
});

describe('the multi-step form (SR-8)', () => {
  it('shows a confirmation with the history warning before anything starts', async () => {
    const { cookie } = await signIn('synthetic-subject-operator', 5);
    const form = await formPage(cookie);
    const review = page(
      await service.submit(
        goodForm(form.csrfToken, 'review'),
        cookie,
        context(),
      ),
    );
    expect(review).toMatchObject({
      kind: 'confirm',
      childDisplayName: 'Participant',
      roots: ['school (Notion)'],
      from: '2042-11-01',
      to: '2042-11-21',
    });
    expect(store.started).toEqual([]);
  });

  it('starts the review on confirmation, bound to the chosen grant, for 20 minutes', async () => {
    const { cookie } = await signIn('synthetic-subject-operator', 5);
    const form = await formPage(cookie);
    const started = await service.submit(
      goodForm(form.csrfToken, 'start'),
      cookie,
      context(),
    );
    expect(page(started)).toMatchObject({
      kind: 'active',
      childDisplayName: 'Participant',
      expiresAt: new Date(now.getTime() + 20 * 60_000),
    });
    expect(store.started).toEqual([
      expect.objectContaining({
        signInId: store.signIns[0]?.id,
        parentPrincipalId: 'prn_operator',
        childPrincipalId: 'prn_participant',
        grantId: 'ogr_synthetic_operator',
        rootRefs: ['notion.personal:participant/school'],
        rangeStart: '2042-11-01',
        rangeEnd: '2042-11-21',
        cooldownMs: 30 * 60_000,
        dailyCap: 3,
      }),
    ]);
    expect(store.started[0]?.id).toMatch(/^srv_[A-Za-z0-9_-]{22}$/u);
  });

  it.each([
    [
      'a missing acknowledgement',
      (form: Map<string, string[]>) => form.delete('acknowledge'),
    ],
    [
      'a mistyped child name',
      (form: Map<string, string[]>) => form.set('child_name', ['Steward']),
    ],
    [
      'a short reason',
      (form: Map<string, string[]>) => form.set('reason', ['Worried.']),
    ],
    [
      'a range ending in the future',
      (form: Map<string, string[]>) => form.set('to', ['2042-12-01']),
    ],
    [
      'a range that starts after it ends',
      (form: Map<string, string[]>) => form.set('from', ['2042-11-22']),
    ],
    [
      'a range over a year',
      (form: Map<string, string[]>) => form.set('from', ['2041-01-01']),
    ],
    [
      "another person's root",
      (form: Map<string, string[]>) =>
        form.set('root', ['notion.personal:steward']),
    ],
    ['no root', (form: Map<string, string[]>) => form.delete('root')],
    [
      'a grant that is not theirs',
      (form: Map<string, string[]>) =>
        form.set('grant', ['ogr_synthetic_other']),
    ],
    [
      'a child who is not a minor',
      (form: Map<string, string[]>) => form.set('child', ['prn_steward']),
    ],
    [
      'a wrong CSRF token',
      (form: Map<string, string[]>) => form.set('csrf_token', ['A'.repeat(43)]),
    ],
  ])('starts nothing with %s', async (_label, change) => {
    const { cookie } = await signIn('synthetic-subject-operator', 5);
    const form = goodForm((await formPage(cookie)).csrfToken, 'start');
    change(form);
    const response = await service.submit(form, cookie, context());
    expect(response.kind).toBe('page');
    expect(page(response).kind).not.toBe('active');
    expect(store.started).toEqual([]);
  });

  it('explains a refusal from the store (cooldown)', async () => {
    store.outcome = { kind: 'refused', reason: 'cooldown' };
    const { cookie } = await signIn('synthetic-subject-operator', 5);
    const form = await formPage(cookie);
    expect(
      page(
        await service.submit(
          goodForm(form.csrfToken, 'start'),
          cookie,
          context(),
        ),
      ),
    ).toEqual({ kind: 'error', reason: 'refused', refusal: 'cooldown' });
  });

  it('needs a new fresh sign-in for another review', async () => {
    const { cookie } = await signIn('synthetic-subject-operator', 5);
    const form = await formPage(cookie);
    await service.submit(goodForm(form.csrfToken, 'start'), cookie, context());
    store.active = null;
    expect(page(await service.page(cookie, context())).kind).toBe('intro');
  });
});

describe('stopping a review', () => {
  it('shows the live review with a stop button, and stops it', async () => {
    const { cookie } = await signIn('synthetic-subject-operator', 5);
    const form = await formPage(cookie);
    await service.submit(goodForm(form.csrfToken, 'start'), cookie, context());

    const active = page(await service.page(cookie, context()));
    if (active.kind !== 'active') throw new Error('expected the active page');
    const stopped = await service.stop(
      new Map([['csrf_token', [active.csrfToken]]]),
      cookie,
      context(),
    );
    expect(page(stopped)).toEqual({ kind: 'stopped' });
    expect(store.stopped).toEqual(['prn_operator']);
  });

  it('refuses a stop without the page CSRF token', async () => {
    const { cookie } = await signIn('synthetic-subject-operator', 5);
    const stopped = await service.stop(
      new Map([['csrf_token', ['A'.repeat(43)]]]),
      cookie,
      context(),
    );
    expect(page(stopped).kind).toBe('error');
    expect(store.stopped).toEqual([]);
  });
});
