import { createHash } from 'node:crypto';

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';

import type {
  BrowserResponse,
  OAuthAuthorizationService,
  OAuthCookie,
  OAuthPage,
  OAuthPageError,
  OAuthParameters,
} from '../application/oauth-authorization-service.js';
import {
  confirmStatePrefix,
  type BrowserConfirmationService,
  type ConfirmCookie,
  type ConfirmPage,
  type ConfirmPageError,
  type ConfirmResponse,
} from '../application/browser-confirmation-service.js';
import {
  safetyReviewStatePrefix,
  type SafetyReviewBrowserService,
  type SafetyReviewCookie,
  type SafetyReviewPage,
  type SafetyReviewResponse,
} from '../application/safety-review-browser-service.js';
import type { BrainOperationName } from '../domain/operations.js';
import type { RequestContext } from '../domain/request-context.js';
import { findingReadoutBody } from './reconciliation-readout.js';

export type OAuthRouteService = Pick<
  OAuthAuthorizationService,
  'authorize' | 'googleCallback' | 'consentPage' | 'consent' | 'token'
>;

export type ConfirmRouteService = Pick<
  BrowserConfirmationService,
  'start' | 'googleCallback' | 'page' | 'decide'
>;

export type SafetyReviewRouteService = Pick<
  SafetyReviewBrowserService,
  'start' | 'googleCallback' | 'page' | 'submit' | 'stop'
>;

const cookieName = '__Host-fbg_oauth';
// A separate cookie, so linking and confirming cannot overwrite each other.
const confirmCookieName = '__Host-fbg_confirm';
// Its own cookie again: a safety review never shares a confirm sign-in.
const reviewCookieName = '__Host-fbg_review';
const cookieValue = /^[A-Za-z0-9_-]{43}$/u;
const formBodyBytes = 4 * 1024;
const maximumQueryLength = 4 * 1024;

// One fixed stylesheet, allowed by its hash: the pages run no script.
const stylesheet =
  'body{font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:2rem auto;padding:0 1rem;color:#1a1a1a}' +
  'button{font:inherit;padding:.6rem 1.2rem;margin:.5rem .5rem 0 0}' +
  '@media (prefers-color-scheme:dark){body{background:#111;color:#eee}}';
const stylesheetHash = createHash('sha256')
  .update(stylesheet, 'utf8')
  .digest('base64');
// Chrome applies form-action to the redirect after a form post, so ChatGPT's
// origin (the only redirect target, by configuration) is allowed too.
const pagePolicy = (formAction: string) =>
  [
    "default-src 'none'",
    `style-src 'sha256-${stylesheetHash}'`,
    `form-action ${formAction}`,
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join('; ');
const pageContentSecurityPolicy = pagePolicy("'self' https://chatgpt.com");
// The confirm form posts to the gateway and is answered with a page.
const confirmContentSecurityPolicy = pagePolicy("'self'");

const confirmErrorMessages: Readonly<Record<ConfirmPageError, string>> = {
  invalid_request: 'Something about this confirmation was not right.',
  link_expired: 'This confirmation link has expired or was already used.',
  signin_cancelled: 'Google sign-in was cancelled. Nothing was changed.',
  signin_failed: 'That Google account cannot confirm Family Brain changes.',
  wrong_person:
    'Only the person who asked for this change can confirm it. Nothing was changed.',
  unavailable: 'The Family Brain is unavailable right now.',
};

const operationWords: Readonly<Record<BrainOperationName, string>> = {
  search_brain: 'Search',
  fetch_record: 'Read',
  list_approvals: 'List approvals',
  resolve_approval: 'Resolve an approval',
  persist_knowledge: 'Save a new record',
  update_record: 'Change',
  append_to_record: 'Add to',
  delete_record: 'Delete',
};

const errorMessages: Readonly<Record<OAuthPageError, string>> = {
  invalid_client: 'This sign-in link is not for the Family Brain.',
  invalid_redirect: 'This sign-in link is not for the Family Brain.',
  invalid_request: 'Something about this sign-in request was not right.',
  request_expired: 'This sign-in link has expired or was already used.',
  signin_cancelled: 'Google sign-in was cancelled.',
  signin_failed: 'That Google account cannot connect to the Family Brain.',
  unavailable: 'The Family Brain is unavailable right now.',
};

function escapeHtml(value: string): string {
  return value
    .replace(/&/gu, '&amp;')
    .replace(/</gu, '&lt;')
    .replace(/>/gu, '&gt;')
    .replace(/"/gu, '&quot;')
    .replace(/'/gu, '&#39;');
}

function document(title: string, body: string): string {
  return (
    '<!doctype html><html lang="en"><head><meta charset="utf-8">' +
    '<meta name="viewport" content="width=device-width,initial-scale=1">' +
    `<title>${escapeHtml(title)}</title><style>${stylesheet}</style></head>` +
    `<body>${body}</body></html>`
  );
}

function renderPage(page: OAuthPage): string {
  if (page.kind === 'error') {
    return document(
      'Family Brain',
      `<h1>Could not connect</h1><p>${escapeHtml(errorMessages[page.reason])}</p>` +
        '<p>Return to ChatGPT and tap Connect to try again.</p>',
    );
  }
  const replaces =
    page.replacesConnectionFrom === undefined
      ? ''
      : `<p>Your current ChatGPT connection was made on ${escapeHtml(
          page.replacesConnectionFrom
            .toISOString()
            .slice(0, 16)
            .replace('T', ' '),
        )} UTC. If you did not make it, tell Operator.</p>`;
  return document(
    'Connect ChatGPT',
    `<h1>Connect ChatGPT</h1>` +
      `<p>Connect ChatGPT to the Family Brain as <strong>${escapeHtml(
        page.displayName,
      )}</strong>? ChatGPT will be able to search, read and change Brain ` +
      'records within your own permissions.</p>' +
      '<p>Only continue if you just tapped Connect in your own ChatGPT. ' +
      'This replaces any earlier ChatGPT connection for you.</p>' +
      replaces +
      '<form method="post" action="/oauth/consent">' +
      `<input type="hidden" name="csrf_token" value="${escapeHtml(page.csrfToken)}">` +
      '<button type="submit" name="decision" value="allow">Allow</button>' +
      '<button type="submit" name="decision" value="cancel">Cancel</button>' +
      '</form>',
  );
}

export function renderConfirmPage(page: ConfirmPage): string {
  if (page.kind === 'error') {
    return document(
      'Family Brain',
      `<h1>Not confirmed</h1><p>${escapeHtml(confirmErrorMessages[page.reason])}</p>`,
    );
  }
  if (page.kind === 'done') {
    return document(
      'Family Brain',
      page.decision === 'cancel'
        ? '<h1>Cancelled</h1><p>Nothing was changed. You can close this page.</p>'
        : page.completed === true
          ? '<h1>Done</h1><p>Confirmed and finished. You can close this ' +
            'page; ChatGPT will see the result the next time it checks.</p>'
          : page.completed === false
            ? '<h1>Confirmed</h1><p>Your confirmation is recorded, but SIM-G ' +
              'could not finish it from here. Return to ChatGPT and ask it ' +
              'to continue.</p>'
            : '<h1>Confirmed</h1><p>Authorized, but not finished yet: ' +
              'nothing has changed so far. Return to ChatGPT and ask it to ' +
              'continue, and it will complete the change.</p>',
    );
  }
  const request = page.request;
  let what: string;
  if (request.kind === 'elevation') {
    const count =
      request.targetCount === 1
        ? '1 record'
        : `${String(request.targetCount)} records`;
    const paths =
      request.targetPaths.length === 0
        ? ''
        : `<ul>${request.targetPaths.map((path) => `<li>${escapeHtml(path)}</li>`).join('')}</ul>`;
    what =
      `<p>ChatGPT asked to <strong>${escapeHtml(operationWords[request.operation])}</strong> ` +
      `${escapeHtml(count)} as <strong>${escapeHtml(page.displayName)}</strong>:</p>` +
      paths;
  } else if (request.kind === 'reconciliation') {
    const found =
      request.findingKind === 'unmanaged'
        ? 'a record SIM-G did not create'
        : request.findingKind === 'drifted'
          ? 'a record edited outside SIM-G'
          : 'a record written by a change SIM-G no longer has on file';
    const providerName =
      request.provider === 'notion' ? 'Notion' : 'Google Drive';
    const readout =
      request.readout === undefined
        ? undefined
        : findingReadoutBody(request.readout);
    const record = readout?.record;
    if (readout !== undefined && record?.status === 'present') {
      const title =
        record.link === undefined
          ? `<strong>${escapeHtml(record.title)}</strong>`
          : `<a href="${escapeHtml(record.link)}" target="_blank" rel="noopener noreferrer"><strong>${escapeHtml(record.title)}</strong></a>`;
      what =
        `<p>ChatGPT asked to <strong>adopt</strong>, as <strong>${escapeHtml(page.displayName)}</strong>, ` +
        `${escapeHtml(found)} in ${escapeHtml(providerName)}:</p>` +
        `<p>${title}<br>${escapeHtml(readout.location)}</p>` +
        `<p>${escapeHtml(readout.whatChanged)}</p>` +
        `<p>${escapeHtml(readout.ifApproved)}</p>`;
    } else {
      what =
        `<p>ChatGPT asked to <strong>adopt</strong>, as <strong>${escapeHtml(page.displayName)}</strong>, ` +
        `${escapeHtml(found)} in ${escapeHtml(providerName)} ` +
        `(${escapeHtml(request.rootRef)}).</p>` +
        '<p>Adopting accepts the record exactly as it is now, so SIM-G can change it later. ' +
        'Nothing in the record itself is changed.</p>';
    }
  } else {
    what =
      `<p>ChatGPT asked to <strong>approve</strong>, as <strong>${escapeHtml(page.displayName)}</strong>, ` +
      `${escapeHtml(request.requestedByDisplayName)}'s request:</p>` +
      `<p>${escapeHtml(request.action)}: ${escapeHtml(request.safeTargetDescription)}</p>`;
  }
  return document(
    'Confirm a Family Brain change',
    '<h1>Confirm a Family Brain change</h1>' +
      `<p>Check that the address bar shows <strong>${escapeHtml(page.host)}</strong>.</p>` +
      what +
      `<p>This request expires at ${escapeHtml(
        page.expiresAt.toISOString().slice(0, 16).replace('T', ' '),
      )} UTC. Only confirm a change you just asked ChatGPT to make.</p>` +
      '<form method="post" action="/confirm">' +
      `<input type="hidden" name="csrf_token" value="${escapeHtml(page.csrfToken)}">` +
      '<button type="submit" name="decision" value="confirm">Confirm</button>' +
      '<button type="submit" name="decision" value="cancel">Cancel</button>' +
      '</form>',
  );
}

/** Every value of every parameter, so a repeat is refused, never chosen. */
function parseParameters(encoded: string): OAuthParameters {
  const parameters = new Map<string, string[]>();
  for (const [name, value] of new URLSearchParams(encoded)) {
    const values = parameters.get(name);
    if (values === undefined) parameters.set(name, [value]);
    else values.push(value);
  }
  return parameters;
}

function queryOf(request: FastifyRequest): OAuthParameters {
  const url = request.raw.url ?? '';
  const start = url.indexOf('?');
  if (start < 0) return new Map();
  const query = url.slice(start + 1);
  // An oversized query is treated as repeated, so it is refused.
  if (query.length > maximumQueryLength) return new Map([['', ['', '']]]);
  return parseParameters(query);
}

/** A binding cookie, only when present exactly once and well formed. */
function bindingCookie(
  request: FastifyRequest,
  name = cookieName,
): string | undefined {
  const header = request.headers.cookie;
  if (typeof header !== 'string') return undefined;
  const values = header
    .split(';')
    .map((part) => part.trim())
    .filter((part) => part.startsWith(`${name}=`))
    .map((part) => part.slice(name.length + 1));
  const [value] = values;
  return values.length === 1 && value !== undefined && cookieValue.test(value)
    ? value
    : undefined;
}

function setCookie(
  reply: FastifyReply,
  cookie: OAuthCookie | ConfirmCookie | SafetyReviewCookie | undefined,
  name = cookieName,
): void {
  if (cookie === undefined) return;
  const [value, maxAge] =
    cookie === 'clear' ? ['', 0] : [cookie.value, cookie.maxAgeSeconds];
  reply.header(
    'set-cookie',
    `${name}=${value}; Path=/; Max-Age=${String(maxAge)}; Secure; HttpOnly; SameSite=Lax`,
  );
}

function sendConfirm(
  reply: FastifyReply,
  response: ConfirmResponse,
): FastifyReply {
  setCookie(reply, response.cookie, confirmCookieName);
  reply.header('content-security-policy', confirmContentSecurityPolicy);
  if (response.kind === 'redirect') {
    return reply.status(303).header('location', response.location).send();
  }
  return reply
    .status(response.status)
    .type('text/html; charset=utf-8')
    .send(renderConfirmPage(response.page));
}

function sendReview(
  reply: FastifyReply,
  response: SafetyReviewResponse,
): FastifyReply {
  setCookie(reply, response.cookie, reviewCookieName);
  reply.header('content-security-policy', confirmContentSecurityPolicy);
  reply.header('cache-control', 'no-store');
  if (response.kind === 'redirect') {
    return reply.status(303).header('location', response.location).send();
  }
  return reply
    .status(response.status)
    .type('text/html; charset=utf-8')
    .send(renderSafetyReviewPage(response.page));
}

function sendBrowser(
  reply: FastifyReply,
  response: BrowserResponse,
): FastifyReply {
  setCookie(reply, response.cookie);
  reply.header('content-security-policy', pageContentSecurityPolicy);
  if (response.kind === 'redirect') {
    return reply.status(303).header('location', response.location).send();
  }
  return reply
    .status(response.status)
    .type('text/html; charset=utf-8')
    .send(renderPage(response.page));
}

/**
 * The browser and token routes of the ChatGPT connector (14b design, 3 and
 * 5.3 to 5.4), in their own context so the form parser (4 KiB, no repeats
 * chosen) applies to `POST /oauth/consent` and `POST /oauth/token` only.
 */
export async function registerOAuthRoutes(
  app: FastifyInstance,
  service: OAuthRouteService,
  contextOf: (request: FastifyRequest) => RequestContext,
  confirm?: ConfirmRouteService,
  review?: SafetyReviewRouteService,
): Promise<void> {
  await app.register((routes, _options, done) => {
    routes.removeAllContentTypeParsers();
    routes.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: formBodyBytes },
      (_request, body, parsed) => {
        parsed(null, parseParameters(String(body)));
      },
    );
    const formOf = (request: FastifyRequest): OAuthParameters =>
      request.body instanceof Map
        ? (request.body as OAuthParameters)
        : new Map();

    routes.get('/oauth/authorize', async (request, reply) =>
      sendBrowser(
        reply,
        await service.authorize(
          queryOf(request),
          request.ip,
          contextOf(request),
        ),
      ),
    );

    routes.get('/oauth/google/callback', async (request, reply) => {
      const disconnect = new AbortController();
      const abort = (): void => {
        disconnect.abort();
      };
      reply.raw.once('close', abort);
      const query = queryOf(request);
      const state = query.get('state');
      // One Google return path for both flows; the state says which.
      const confirming =
        confirm !== undefined &&
        state?.length === 1 &&
        state[0]?.startsWith(confirmStatePrefix) === true;
      const reviewing =
        review !== undefined &&
        state?.length === 1 &&
        state[0]?.startsWith(safetyReviewStatePrefix) === true;
      let send: () => FastifyReply;
      try {
        if (reviewing) {
          const reviewed = await review.googleCallback(
            query,
            bindingCookie(request, reviewCookieName),
            contextOf(request),
            disconnect.signal,
          );
          send = () => sendReview(reply, reviewed);
        } else if (confirming) {
          const confirmed = await confirm.googleCallback(
            query,
            bindingCookie(request, confirmCookieName),
            contextOf(request),
            disconnect.signal,
          );
          send = () => sendConfirm(reply, confirmed);
        } else {
          const response = await service.googleCallback(
            query,
            bindingCookie(request),
            contextOf(request),
            disconnect.signal,
          );
          send = () => sendBrowser(reply, response);
        }
      } finally {
        reply.raw.removeListener('close', abort);
      }
      return send();
    });

    if (confirm !== undefined) {
      routes.get<{ Params: { id: string } }>(
        '/confirm/:id',
        async (request, reply) =>
          sendConfirm(
            reply,
            await confirm.start(request.params.id, contextOf(request)),
          ),
      );
      routes.get('/confirm', async (request, reply) =>
        sendConfirm(
          reply,
          await confirm.page(
            bindingCookie(request, confirmCookieName),
            contextOf(request),
          ),
        ),
      );
      routes.post(
        '/confirm',
        { bodyLimit: formBodyBytes },
        async (request, reply) =>
          sendConfirm(
            reply,
            await confirm.decide(
              formOf(request),
              bindingCookie(request, confirmCookieName),
              contextOf(request),
            ),
          ),
      );
    }

    // A parent's safety review (amendment 2026-11-21, 3.3 and 4.6): browser
    // only, after a fresh Google sign-in. No MCP tool reaches it (SR-7).
    if (review !== undefined) {
      routes.get('/safety-review/start', async (request, reply) =>
        sendReview(reply, await review.start(contextOf(request))),
      );
      routes.get('/safety-review', async (request, reply) =>
        sendReview(
          reply,
          await review.page(
            bindingCookie(request, reviewCookieName),
            contextOf(request),
          ),
        ),
      );
      routes.post(
        '/safety-review',
        { bodyLimit: formBodyBytes },
        async (request, reply) =>
          sendReview(
            reply,
            await review.submit(
              formOf(request),
              bindingCookie(request, reviewCookieName),
              contextOf(request),
            ),
          ),
      );
      routes.post(
        '/safety-review/stop',
        { bodyLimit: formBodyBytes },
        async (request, reply) =>
          sendReview(
            reply,
            await review.stop(
              formOf(request),
              bindingCookie(request, reviewCookieName),
              contextOf(request),
            ),
          ),
      );
    }

    routes.get('/oauth/consent', async (request, reply) =>
      sendBrowser(
        reply,
        await service.consentPage(bindingCookie(request), contextOf(request)),
      ),
    );

    routes.post(
      '/oauth/consent',
      { bodyLimit: formBodyBytes },
      async (request, reply) =>
        sendBrowser(
          reply,
          await service.consent(
            formOf(request),
            bindingCookie(request),
            contextOf(request),
          ),
        ),
    );

    routes.post(
      '/oauth/token',
      { bodyLimit: formBodyBytes },
      async (request, reply) => {
        const header = request.headers.authorization;
        const response = await service.token(
          formOf(request),
          typeof header === 'string' ? header : undefined,
          contextOf(request),
        );
        reply.header('pragma', 'no-cache');
        if (response.basicChallenge === true) {
          reply.header('www-authenticate', 'Basic realm="family-brain"');
        }
        return reply.status(response.status).send(response.body);
      },
    );
    done();
  });
}

const reviewErrorMessages: Readonly<
  Record<Extract<SafetyReviewPage, { kind: 'error' }>['reason'], string>
> = {
  link_expired:
    'This safety review page has expired. Start again to sign in afresh.',
  invalid_request:
    'Something about this request was not right. Nothing started.',
  signin_cancelled: 'Google sign-in was cancelled. Nothing started.',
  signin_failed: 'That Google account cannot use the Family Brain.',
  signin_not_fresh:
    'Google did not confirm a fresh sign-in. Start again and enter your password when Google asks.',
  not_a_parent: 'Only a parent can start a safety review.',
  no_minors: 'No child is set up for safety reviews.',
  no_grant:
    'Connect your AI tool to the Family Brain first; a review reads through one connected tool.',
  refused: 'The review could not start. Nothing started.',
  unavailable: 'The Family Brain is unavailable right now.',
};

const refusalMessages: Readonly<Record<string, string>> = {
  signin_expired: 'Your sign-in has expired or was already used. Start again.',
  not_parent: 'Only a parent can start a safety review.',
  not_minor:
    'That person is not set up as a minor, so their section cannot be reviewed.',
  grant_not_live:
    'That AI tool connection has ended. Choose another or reconnect.',
  already_active: 'You already have a review running. Stop it first.',
  cooldown:
    'A review of this child ended less than 30 minutes ago. Wait, then start again.',
  daily_cap: 'You have reached three reviews of this child in 24 hours.',
  no_other_parent:
    'There is no other active parent to tell, so a review cannot start.',
};

function day(value: Date): string {
  return value.toISOString().slice(0, 16).replace('T', ' ');
}

/** The safety review pages: plain forms, no script, the fixed stylesheet. */
export function renderSafetyReviewPage(page: SafetyReviewPage): string {
  const title = 'Safety review';
  switch (page.kind) {
    case 'error':
      return document(
        title,
        `<h1>Safety review</h1><p>${escapeHtml(reviewErrorMessages[page.reason])}</p>` +
          (page.refusal === undefined
            ? ''
            : `<p>${escapeHtml(refusalMessages[page.refusal] ?? page.refusal)}</p>`) +
          '<p><a href="/safety-review">Back</a></p>',
      );
    case 'intro':
      return document(
        title,
        '<h1>Parental safety review</h1>' +
          `<p>Check that the address bar shows <strong>${escapeHtml(page.host)}</strong>.</p>` +
          "<p>A safety review gives one parent 20 minutes of read-only access to part of a minor child's " +
          'personal section, through one of their AI tools, for a serious concern about the ' +
          "child's wellbeing or possibly harmful activity. It is not for routine checking.</p>" +
          '<p>The other parent is told at once, by email and in their approvals list. ' +
          'Every record read is recorded and shown to both parents.</p>' +
          '<p>You will sign in to Google again, even if you are already signed in.</p>' +
          '<p><a href="/safety-review/start">Sign in again to continue</a></p>',
      );
    case 'form': {
      const children = page.children
        .map(
          (child) =>
            `<fieldset><legend><label><input type="radio" name="child" value="${escapeHtml(child.principalId)}" required> ` +
            `${escapeHtml(child.displayName)}</label></legend>` +
            child.roots
              .map(
                (root) =>
                  `<label><input type="checkbox" name="root" value="${escapeHtml(root.rootRef)}"> ${escapeHtml(root.label)}</label><br>`,
              )
              .join('') +
            '</fieldset>',
        )
        .join('');
      const grants = page.grants
        .map(
          (grant) =>
            `<label><input type="radio" name="grant" value="${escapeHtml(grant.grantId)}" required> ${escapeHtml(grant.label)}</label><br>`,
        )
        .join('');
      return document(
        title,
        '<h1>Start a safety review</h1>' +
          `<p>Signed in as <strong>${escapeHtml(page.displayName)}</strong> on <strong>${escapeHtml(page.host)}</strong>.</p>` +
          (page.problem === undefined
            ? ''
            : `<p><strong>${escapeHtml(page.problem)}</strong></p>`) +
          '<form method="post" action="/safety-review">' +
          `<input type="hidden" name="csrf_token" value="${escapeHtml(page.csrfToken)}">` +
          '<input type="hidden" name="step" value="review">' +
          '<h2>1. Child and parts of their section</h2>' +
          children +
          '<h2>2. Dates</h2><p>Only records created or last edited in this range are shown.</p>' +
          `<label>From <input type="date" name="from" max="${escapeHtml(page.today)}" required></label> ` +
          `<label>To <input type="date" name="to" max="${escapeHtml(page.today)}" required></label>` +
          '<h2>3. One AI tool</h2><p>Only this connection can read during the review.</p>' +
          grants +
          '<h2>4. The specific reason</h2><p>Kept only in the review record; never in logs or emails.</p>' +
          '<textarea name="reason" rows="4" cols="40" minlength="20" maxlength="1000" required></textarea>' +
          "<h2>5. Type the child's name</h2>" +
          '<input type="text" name="child_name" required autocomplete="off">' +
          '<p><button type="submit">Continue</button></p></form>',
      );
    }
    case 'confirm': {
      const values = page.values;
      const hidden = [
        ['csrf_token', page.csrfToken],
        ['step', 'start'],
        ['child', values.child],
        ...values.roots.map((root) => ['root', root]),
        ['from', values.from],
        ['to', values.to],
        ['grant', values.grant],
        ['reason', values.reason],
        ['child_name', values.childName],
      ]
        .map(
          ([name, value]) =>
            `<input type="hidden" name="${escapeHtml(name ?? '')}" value="${escapeHtml(value ?? '')}">`,
        )
        .join('');
      return document(
        title,
        '<h1>Before you start</h1>' +
          `<p>You, <strong>${escapeHtml(page.displayName)}</strong>, are about to review ` +
          `<strong>${escapeHtml(page.childDisplayName)}</strong>'s section: ` +
          `${escapeHtml(page.roots.join(', '))}, for records created or last edited from ` +
          `${escapeHtml(page.from)} to ${escapeHtml(page.to)}, through ${escapeHtml(page.grantLabel)}.</p>` +
          '<ul><li>It lasts 20 minutes, read-only, and cannot be extended.</li>' +
          '<li>The other parent is told now, by email and in their approvals list. ' +
          `${escapeHtml(page.childDisplayName)} is not told automatically.</li>` +
          '<li>Every record read is recorded and shown to both parents.</li>' +
          '<li><strong>Anything your AI tool reads may stay in its chat history and memory after the review ends.</strong> ' +
          'Use a temporary or no-memory chat, and do not ask it to save or copy what it reads.</li></ul>' +
          '<form method="post" action="/safety-review">' +
          hidden +
          '<p><label><input type="checkbox" name="acknowledge" value="yes" required> ' +
          'I have a serious concern and I have read this warning.</label></p>' +
          '<button type="submit">Start the review</button></form>' +
          '<p><a href="/safety-review">Cancel</a></p>',
      );
    }
    case 'active':
      return document(
        title,
        '<h1>Safety review running</h1>' +
          `<p>Reviewing <strong>${escapeHtml(page.childDisplayName)}</strong>: ${escapeHtml(page.roots.join(', '))}, ` +
          `${escapeHtml(page.from)} to ${escapeHtml(page.to)}.</p>` +
          `<p>It ends at ${escapeHtml(day(page.expiresAt))} UTC. Ask your chosen AI tool now; ` +
          'its answers are marked as read through the review.</p>' +
          '<form method="post" action="/safety-review/stop">' +
          `<input type="hidden" name="csrf_token" value="${escapeHtml(page.csrfToken)}">` +
          '<button type="submit">Stop the review now</button></form>',
      );
    case 'stopped':
      return document(
        title,
        '<h1>Review stopped</h1><p>Your AI tool can no longer read the section. You can close this page.</p>',
      );
  }
}
