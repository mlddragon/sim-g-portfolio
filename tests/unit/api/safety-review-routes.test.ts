import { describe, expect, it } from 'vitest';

import { mcpTools } from '../../../src/api/mcp-tools.js';
import { renderSafetyReviewPage } from '../../../src/api/oauth-routes.js';
import type { SafetyReviewRouteService } from '../../../src/api/oauth-routes.js';
import type { SafetyReviewResponse } from '../../../src/application/safety-review-browser-service.js';
import type { OAuthParameters } from '../../../src/application/oauth-authorization-service.js';
import { apiHarness } from '../../support/api-harness.js';

/**
 * The safety review's browser routes (amendment 2026-11-21, 4.6; security
 * review SR-7, T-17). Fictional values only.
 */
const intro: SafetyReviewResponse = {
  kind: 'page',
  status: 200,
  page: { kind: 'intro', host: 'brain-dev.example.invalid' },
};

function recordingReview() {
  const calls: { method: string; args: unknown[] }[] = [];
  const record =
    (method: string, response: SafetyReviewResponse) =>
    (...args: unknown[]) => {
      calls.push({ method, args });
      return Promise.resolve(response);
    };
  const service: SafetyReviewRouteService = {
    start: record('start', {
      kind: 'redirect',
      location: 'https://accounts.google.com/o/oauth2/v2/auth?prompt=login',
      cookie: { value: 'A'.repeat(43), maxAgeSeconds: 900 },
    }),
    googleCallback: record('googleCallback', {
      kind: 'redirect',
      location: 'https://brain-dev.example.invalid/safety-review',
    }),
    page: record('page', intro),
    submit: record('submit', intro),
    stop: record('stop', {
      kind: 'page',
      status: 200,
      page: { kind: 'stopped' },
    }),
  };
  return { service, calls };
}

const unusedOAuth = {
  authorize: () => Promise.reject(new Error('unused')),
  googleCallback: () =>
    Promise.reject(new Error('oauth callback must not run')),
  consentPage: () => Promise.reject(new Error('unused')),
  consent: () => Promise.reject(new Error('unused')),
  token: () => Promise.reject(new Error('unused')),
};

async function harness() {
  const review = recordingReview();
  const { app } = await apiHarness({
    oauth: unusedOAuth,
    safetyReview: review.service,
  });
  return { app, calls: review.calls };
}

describe('safety review routes', () => {
  it('serves the page with no script and form posts only to itself', async () => {
    const { app, calls } = await harness();
    const response = await app.inject({ method: 'GET', url: '/safety-review' });
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-security-policy']).toContain(
      "form-action 'self'",
    );
    expect(response.headers['content-security-policy']).toContain(
      "default-src 'none'",
    );
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.body).toContain('href="/safety-review/start"');
    expect(calls.map((call) => call.method)).toEqual(['page']);
  });

  it('starts the fresh sign-in with its own cookie', async () => {
    const { app } = await harness();
    const response = await app.inject({
      method: 'GET',
      url: '/safety-review/start',
    });
    expect(response.statusCode).toBe(303);
    expect(String(response.headers['set-cookie'])).toMatch(
      /^__Host-fbg_review=A{43}; Path=\/; Max-Age=900; Secure; HttpOnly; SameSite=Lax$/u,
    );
  });

  it('sends a Google return with the review state to the review flow', async () => {
    const { app, calls } = await harness();
    const response = await app.inject({
      method: 'GET',
      url: '/oauth/google/callback?state=r.synthetic&code=synthetic',
      headers: { cookie: `__Host-fbg_review=${'B'.repeat(43)}` },
    });
    expect(response.statusCode).toBe(303);
    expect(calls).toEqual([
      expect.objectContaining({ method: 'googleCallback' }),
    ]);
    expect(calls[0]?.args[1]).toBe('B'.repeat(43));
  });

  it('passes every chosen root through, and the review cookie only', async () => {
    const { app, calls } = await harness();
    await app.inject({
      method: 'POST',
      url: '/safety-review',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        cookie: `__Host-fbg_confirm=${'C'.repeat(43)}`,
      },
      payload: 'step=review&root=a&root=b',
    });
    const [form, cookie] = calls[0]?.args ?? [];
    expect((form as OAuthParameters).get('root')).toEqual(['a', 'b']);
    expect(cookie).toBeUndefined();
  });

  it('offers no MCP tool that starts, stops or lists reviews (SR-7, T-17)', () => {
    expect(
      mcpTools.filter((tool) => /safety|review/iu.test(tool.name)),
    ).toEqual([]);
    expect(mcpTools.map((tool) => tool.name).sort()).toEqual([
      'append_to_record',
      'delete_record',
      'fetch_record',
      'file_document',
      'list_approvals',
      'persist_knowledge',
      'resolve_approval',
      'search_brain',
      'update_record',
    ]);
  });
});

describe('safety review pages', () => {
  it('warns that read content may persist in the AI tool history (SR-8 item 4)', () => {
    const html = renderSafetyReviewPage({
      kind: 'confirm',
      host: 'brain-dev.example.invalid',
      displayName: 'Operator',
      childDisplayName: 'Participant',
      roots: ['school (Notion)'],
      from: '2042-11-01',
      to: '2042-11-21',
      grantLabel: 'chatgpt, connected 2042-11-01',
      values: {
        child: 'prn_participant',
        roots: ['notion.personal:participant/school'],
        from: '2042-11-01',
        to: '2042-11-21',
        grant: 'ogr_synthetic',
        reason: 'Synthetic <serious> concern about a fictional event.',
        childName: 'Participant',
      },
      csrfToken: 'synthetic-csrf',
    });
    expect(html).toContain('may stay in its chat history and memory');
    expect(html).toContain('20 minutes');
    expect(html).toContain('name="acknowledge"');
    expect(html).toContain('Synthetic &lt;serious&gt; concern');
    expect(html).not.toContain('<script');
  });
});
