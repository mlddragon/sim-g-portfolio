import { describe, expect, it } from 'vitest';

import {
  OpenAiChatFileSource,
  isChatFileHost,
} from '../../../src/adapters/chat-files/openai-chat-file-source.js';
import { filedFileSha256 } from '../../../src/domain/filed-files.js';
import {
  syntheticHeifBytes,
  syntheticPngBytes,
} from '../../support/synthetic-filed-files.js';
import { syntheticPdf } from '../../support/synthetic-pdf.js';

const link =
  'https://files.oaiusercontent.com/file-synthetic?se=2042&sig=SYNTHETICSECRET';

interface Call {
  readonly url: string;
  readonly init: RequestInit | undefined;
}

function fakeFetch(
  respond: (url: string, call: number) => Response | Promise<Response>,
) {
  const calls: Call[] = [];
  const implementation = ((input: URL | string, init?: RequestInit) => {
    const url = input.toString();
    calls.push({ url, init });
    return Promise.resolve(respond(url, calls.length));
  }) as typeof fetch;
  return { calls, implementation };
}

const signal = () => new AbortController().signal;
const reference = (downloadUrl = link) => ({
  downloadUrl,
  fileId: 'file_synthetic',
});

describe('OpenAiChatFileSource (owner, 2026-12-13)', () => {
  it('fetches a PDF once, without credentials, and decides its type from its bytes', async () => {
    const pdf = syntheticPdf([['Synthetic']]);
    const { calls, implementation } = fakeFetch(
      () =>
        new Response(pdf, {
          headers: { 'content-type': 'image/png' }, // never trusted
        }),
    );
    const source = new OpenAiChatFileSource({
      fetchImplementation: implementation,
    });

    const file = await source.fetch(reference(), signal());

    expect(file.mimeType).toBe('application/pdf');
    expect(file.sha256).toBe(filedFileSha256(pdf));
    expect(Buffer.from(file.bytes).equals(Buffer.from(pdf))).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]?.init).toMatchObject({
      method: 'GET',
      redirect: 'manual',
      credentials: 'omit',
    });
    expect(JSON.stringify(calls[0]?.init?.headers)).not.toMatch(
      /authorization|cookie/iu,
    );
  });

  it('accepts iPhone HEIC photos', async () => {
    const { implementation } = fakeFetch(
      () => new Response(syntheticHeifBytes('heic')),
    );
    await expect(
      new OpenAiChatFileSource({ fetchImplementation: implementation }).fetch(
        reference(),
        signal(),
      ),
    ).resolves.toMatchObject({ mimeType: 'image/heic' });
  });

  it.each([
    ['https://chatgpt.com/backend-api/estuary/content?id=file_1', true],
    ['https://files.oaiusercontent.com/x', true],
    ['https://sdmnt.oaiusercontent.com/x', true],
    ['https://oaisdmntprnznorth.blob.core.windows.net/x', true],
    ['https://evil.example/x', false],
    ['https://files.oaiusercontent.com.evil.example/x', false],
    ['https://oaiusercontent.com.evil.example/x', false],
    ['https://attackerblob.blob.core.windows.net/x', false],
    ['https://169.254.169.254/computeMetadata/v1/', false],
    ['https://metadata.google.internal/', false],
  ])('allows only ChatGPT file hosts: %s -> %s', (url, allowed) => {
    expect(isChatFileHost(new URL(url).hostname)).toBe(allowed);
  });

  it.each([
    ['http://files.oaiusercontent.com/x', 'file_download_url_invalid'],
    ['https://user:pw@files.oaiusercontent.com/x', 'file_download_url_invalid'],
    ['https://files.oaiusercontent.com:8443/x', 'file_download_url_invalid'],
    ['not a url', 'file_download_url_invalid'],
    ['https://evil.example/x', 'file_download_host_not_allowed'],
  ])('refuses %s before any request', async (url, reason) => {
    const { calls, implementation } = fakeFetch(() => new Response('x'));
    const source = new OpenAiChatFileSource({
      fetchImplementation: implementation,
    });

    await expect(source.fetch(reference(url), signal())).rejects.toMatchObject({
      code: 'invalid_request',
      details: { reason },
    });
    expect(calls).toEqual([]);
  });

  it('follows a redirect only to another ChatGPT file host', async () => {
    const png = syntheticPngBytes;
    const good = fakeFetch((_url, call) =>
      call === 1
        ? new Response(null, {
            status: 302,
            headers: {
              location: 'https://oaisdmntprnznorth.blob.core.windows.net/f',
            },
          })
        : new Response(png),
    );
    await expect(
      new OpenAiChatFileSource({
        fetchImplementation: good.implementation,
      }).fetch(reference(), signal()),
    ).resolves.toMatchObject({ mimeType: 'image/png' });
    expect(good.calls.map(({ url }) => new URL(url).hostname)).toEqual([
      'files.oaiusercontent.com',
      'oaisdmntprnznorth.blob.core.windows.net',
    ]);

    const bad = fakeFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: 'https://169.254.169.254/latest' },
        }),
    );
    await expect(
      new OpenAiChatFileSource({
        fetchImplementation: bad.implementation,
      }).fetch(reference(), signal()),
    ).rejects.toMatchObject({
      details: { reason: 'file_download_host_not_allowed' },
    });
    expect(bad.calls).toHaveLength(1);
  });

  it('stops after three redirects', async () => {
    const { calls, implementation } = fakeFetch(
      () =>
        new Response(null, {
          status: 302,
          headers: { location: link },
        }),
    );
    await expect(
      new OpenAiChatFileSource({ fetchImplementation: implementation }).fetch(
        reference(),
        signal(),
      ),
    ).rejects.toMatchObject({
      code: 'provider_unavailable',
      details: { reason: 'file_download_failed' },
    });
    expect(calls).toHaveLength(4);
  });

  it('refuses over 20 MiB by header and by counted bytes', async () => {
    const declared = fakeFetch(
      () =>
        new Response('x', {
          headers: { 'content-length': String(20 * 1024 * 1024 + 1) },
        }),
    );
    await expect(
      new OpenAiChatFileSource({
        fetchImplementation: declared.implementation,
      }).fetch(reference(), signal()),
    ).rejects.toMatchObject({ details: { reason: 'file_too_large' } });

    const big = new Uint8Array(20 * 1024 * 1024 + 1);
    big.set(syntheticPngBytes);
    const counted = fakeFetch(
      () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(big);
              controller.close();
            },
          }),
        ),
    );
    await expect(
      new OpenAiChatFileSource({
        fetchImplementation: counted.implementation,
      }).fetch(reference(), signal()),
    ).rejects.toMatchObject({ details: { reason: 'file_too_large' } });
  });

  it('refuses empty files and other types', async () => {
    for (const [body, reason] of [
      [new Uint8Array(), 'file_empty'],
      [
        new TextEncoder().encode('<html>synthetic</html>'),
        'file_type_not_supported',
      ],
    ] as const) {
      const { implementation } = fakeFetch(() => new Response(body));
      await expect(
        new OpenAiChatFileSource({ fetchImplementation: implementation }).fetch(
          reference(),
          signal(),
        ),
      ).rejects.toMatchObject({ code: 'invalid_request', details: { reason } });
    }
  });

  it('reports an expired or failed link as retryable, without the link', async () => {
    const { implementation } = fakeFetch(
      () => new Response('denied', { status: 403 }),
    );
    const outcome = new OpenAiChatFileSource({
      fetchImplementation: implementation,
    }).fetch(reference(), signal());
    await expect(outcome).rejects.toMatchObject({
      code: 'provider_unavailable',
      retryable: true,
      details: { reason: 'file_download_failed', status: '403' },
    });
    const error: unknown = await outcome.catch((caught: unknown) => caught);
    expect(JSON.stringify(error)).not.toContain('SYNTHETICSECRET');
  });

  it('maps a network failure or timeout to retryable unavailability', async () => {
    const failing = (() =>
      Promise.reject(new TypeError('fetch failed'))) as typeof fetch;
    await expect(
      new OpenAiChatFileSource({ fetchImplementation: failing }).fetch(
        reference(),
        signal(),
      ),
    ).rejects.toMatchObject({
      code: 'provider_unavailable',
      details: { reason: 'file_download_failed' },
    });

    const hanging = ((_input: unknown, init?: RequestInit) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          reject(new DOMException('timed out', 'TimeoutError'));
        });
      })) as typeof fetch;
    await expect(
      new OpenAiChatFileSource({
        fetchImplementation: hanging,
        timeoutMs: 20,
      }).fetch(reference(), signal()),
    ).rejects.toMatchObject({ details: { reason: 'file_download_failed' } });
  });

  it('stays cancelled when the caller cancels', async () => {
    const controller = new AbortController();
    controller.abort();
    const { calls, implementation } = fakeFetch(() => new Response('x'));
    await expect(
      new OpenAiChatFileSource({ fetchImplementation: implementation }).fetch(
        reference(),
        controller.signal,
      ),
    ).rejects.toMatchObject({ name: 'AbortError' });
    expect(calls).toEqual([]);
  });
});
