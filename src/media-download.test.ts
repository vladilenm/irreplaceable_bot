import { EventEmitter } from 'node:events';
import type { ClientRequest, IncomingMessage } from 'node:http';
import type { RequestOptions } from 'node:https';
import { PassThrough } from 'node:stream';
import type { DetailedPeerCertificate } from 'node:tls';
import { describe, expect, it, vi } from 'vitest';
import { createMediaDownloader } from './media-download.js';

const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4]);
const PNG = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10, 1]);
const MP4 = Buffer.from([0, 0, 0, 20, 102, 116, 121, 112, 105, 115, 111, 109]);
const descriptor = { type: 'photo' as const, url: 'https://cdn.example/image?secret=hidden' };
const options = () => ({ signal: new AbortController().signal });
const publicLookup = vi.fn(async () => [{ address: '149.154.167.99', family: 4 }]);

type Reply = { status?: number; headers?: Record<string, string>; chunks?: Buffer[]; stall?: boolean; error?: boolean };
function fakeTransport(replies: Reply[]) {
  const requests: Array<{ options: RequestOptions; destroyed: boolean; response?: PassThrough }> = [];
  const request = vi.fn((requestOptions: RequestOptions, callback: (response: IncomingMessage) => void) => {
    const reply = replies[requests.length] ?? {};
    const state: (typeof requests)[number] = { options: requestOptions, destroyed: false };
    requests.push(state);
    const emitter = new EventEmitter();
    const req = Object.assign(emitter, {
      destroy() { state.destroyed = true; return req; },
      end() {
        queueMicrotask(() => {
          if (state.destroyed) return;
          if (reply.error) { emitter.emit('error', new Error('sensitive transport detail')); return; }
          const response = Object.assign(new PassThrough(), {
            statusCode: reply.status ?? 200,
            headers: reply.headers ?? { 'content-type': 'image/jpeg' },
          });
          state.response = response;
          callback(response as unknown as IncomingMessage);
          if (reply.stall) return;
          for (const chunk of reply.chunks ?? [JPEG]) {
            if (!response.destroyed) response.write(chunk);
          }
          if (!response.destroyed) response.end();
        });
      },
    });
    return req as unknown as ClientRequest;
  });
  return { request, requests };
}

function makeDownloader(replies: Reply[], overrides: Parameters<typeof createMediaDownloader>[0] = {}) {
  const transport = fakeTransport(replies);
  return { ...transport, download: createMediaDownloader({ lookup: publicLookup, request: transport.request, ...overrides }) };
}

describe('bounded media downloader', () => {
  it('downloads a validated image while pinning the connection IP and preserving Host, TLS name and proxy agent', async () => {
    const agent = {} as never;
    const { download, requests } = makeDownloader([{ chunks: [JPEG.subarray(0, 2), JPEG.subarray(2)] }], { agent });
    expect(await download(descriptor, options())).toEqual({ ok: true, data: JPEG, filename: 'media.jpg' });
    expect(requests[0]!.options).toMatchObject({
      protocol: 'https:', hostname: '149.154.167.99', servername: 'cdn.example',
      path: '/image?secret=hidden', headers: { Host: 'cdn.example' }, agent,
    });
  });

  it.each([
    'file:///etc/passwd', 'https://user:password@cdn.example/a', 'https://localhost/a',
    'https://localhost./a', 'https://thing.localhost/a', 'https://10.1.2.3/a',
    'https://127.1/a', 'https://0x7f000001/a', 'https://2130706433/a',
    'https://0x959aa763/a', 'https://[::1]/a', 'https://[::ffff:149.154.167.99]/a',
    'https://[2002:959a:a763::]/a', 'https://192.0.2.5/a', 'https://[2001:db8::1]/a',
    'https://100.64.0.1/a', 'https://169.254.169.254/a', 'https://224.0.0.1/a',
  ])('rejects unsafe or encoded target %s before requesting it', async (url) => {
    const { download, request } = makeDownloader([]);
    expect(await download({ ...descriptor, url }, options())).toMatchObject({ ok: false, retryable: false, reason: 'unsafe_url' });
    expect(request).not.toHaveBeenCalled();
  });

  it('verifies the original IP certificate identity even when a SOCKS agent supplies its proxy hostname', async () => {
    const { download, requests } = makeDownloader([{}], { agent: {} as never });
    expect((await download({ ...descriptor, url: 'https://149.154.167.99/image' }, options())).ok).toBe(true);
    const checkIdentity = requests[0]!.options.checkServerIdentity;
    expect(checkIdentity).toBeTypeOf('function');
    expect(checkIdentity!('localhost', { subjectaltname: 'IP Address:149.154.167.99' } as DetailedPeerCertificate)).toBeUndefined();
    expect(checkIdentity!('localhost', { subjectaltname: 'DNS:localhost' } as DetailedPeerCertificate)).toBeInstanceOf(Error);
    expect(requests[0]!.options.servername).toBeUndefined();
  });

  it('resolves a configured agent callback with the original URL', async () => {
    const agent = {} as never;
    const agentForUrl = vi.fn(() => agent);
    const { download, requests } = makeDownloader([{}], { agent: agentForUrl });
    expect((await download(descriptor, options())).ok).toBe(true);
    expect(agentForUrl).toHaveBeenCalledWith(new URL(descriptor.url));
    expect(requests[0]!.options.agent).toBe(agent);
  });

  it.each(['https://0x959aa763/image', '//0x959aa763/image', 'https://%63dn.example/image'])('rejects encoded redirect targets before normalization: %s', async (location) => {
    const { download, requests } = makeDownloader([{ status: 302, headers: { location } }, {}]);
    expect(await download(descriptor, options())).toMatchObject({ ok: false, retryable: false, reason: 'unsafe_url' });
    expect(requests).toHaveLength(1);
  });

  it('classifies an empty DNS answer as a retryable lookup failure', async () => {
    const { download, request } = makeDownloader([], { lookup: async () => [] });
    expect(await download(descriptor, options())).toEqual({ ok: false, retryable: true, reason: 'dns' });
    expect(request).not.toHaveBeenCalled();
  });

  it('rejects a hostname when any DNS answer is private', async () => {
    const { download, request } = makeDownloader([], {
      lookup: async () => [{ address: '149.154.167.99', family: 4 }, { address: '10.0.0.1', family: 4 }],
    });
    expect(await download(descriptor, options())).toEqual({ ok: false, retryable: false, reason: 'unsafe_dns' });
    expect(request).not.toHaveBeenCalled();
  });

  it('prefers a validated IPv4 address when DNS lists IPv6 first', async () => {
    const { download, requests } = makeDownloader([{}], {
      lookup: async () => [{ address: '2606:4700:4700::1111', family: 6 }, { address: '149.154.167.99', family: 4 }],
    });
    expect((await download(descriptor, options())).ok).toBe(true);
    expect(requests[0]!.options.hostname).toBe('149.154.167.99');
    expect(requests[0]!.options.family).toBe(4);
  });

  it('pins a public IPv6 target and retains a nondefault Host port', async () => {
    const { download, requests } = makeDownloader([{}], {
      lookup: async () => [{ address: '2606:4700:4700::1111', family: 6 }],
    });
    expect((await download({ ...descriptor, url: 'https://cdn.example:8443/a' }, options())).ok).toBe(true);
    expect(requests[0]!.options).toMatchObject({ hostname: '2606:4700:4700::1111', port: 8443, headers: { Host: 'cdn.example:8443' } });
  });

  it('revalidates redirect DNS and never requests its unsafe destination', async () => {
    const lookup = vi.fn(async (hostname: string) => [{ address: hostname === 'cdn.example' ? '149.154.167.99' : '10.0.0.1', family: 4 }]);
    const { download, requests } = makeDownloader([{ status: 302, headers: { location: 'http://other.example/private' } }], { lookup });
    expect(await download(descriptor, options())).toMatchObject({ ok: false, reason: 'unsafe_dns' });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.response!.destroyed).toBe(true);
  });

  it('accepts relative redirects and bounds them to three hops', async () => {
    const { download, requests } = makeDownloader(Array.from({ length: 4 }, () => ({ status: 302, headers: { location: '/next' } })));
    expect(await download(descriptor, options())).toEqual({ ok: false, retryable: false, reason: 'redirects' });
    expect(requests).toHaveLength(4);
    expect(requests.every((request) => request.response!.destroyed)).toBe(true);
  });

  it.each([404, 410, 401, 403])('classifies HTTP %i as permanent', async (status) => {
    const { download } = makeDownloader([{ status }]);
    expect(await download(descriptor, options())).toEqual({ ok: false, retryable: false, reason: 'http_status' });
  });

  it.each([408, 429, 500, 503])('classifies HTTP %i as transient', async (status) => {
    const { download } = makeDownloader([{ status }]);
    expect(await download(descriptor, options())).toEqual({ ok: false, retryable: true, reason: 'http_status' });
  });

  it.each(['text/html', 'image/gif', 'video/mp4'])('rejects incorrect photo MIME %s', async (mime) => {
    const { download, requests } = makeDownloader([{ headers: { 'content-type': mime } }]);
    expect(await download(descriptor, options())).toMatchObject({ ok: false, retryable: false, reason: 'wrong_mime' });
    expect(requests[0]!.response!.destroyed).toBe(true);
  });

  it('accepts PNG MIME parameters and validates the signature', async () => {
    const { download } = makeDownloader([{ headers: { 'content-type': 'image/png; charset=binary' }, chunks: [PNG] }]);
    expect(await download(descriptor, options())).toEqual({ ok: true, filename: 'media.png', data: PNG });
  });

  it('accepts MP4 video bytes and filename', async () => {
    const { download } = makeDownloader([{ headers: { 'content-type': 'video/mp4' }, chunks: [MP4] }]);
    expect(await download({ ...descriptor, type: 'video' }, options())).toEqual({ ok: true, filename: 'media.mp4', data: MP4 });
  });

  it('accepts a WebP signature', async () => {
    const data = Buffer.from([82, 73, 70, 70, 12, 0, 0, 0, 87, 69, 66, 80]);
    const { download } = makeDownloader([{ headers: { 'content-type': 'image/webp' }, chunks: [data] }]);
    expect(await download(descriptor, options())).toEqual({ ok: true, filename: 'media.webp', data });
  });

  it('requires exact signature bytes without masking their high bits', async () => {
    const data = Buffer.from(MP4);
    for (let index = 4; index < 8; index += 1) data[index] = data[index]! | 0x80;
    const { download } = makeDownloader([{ headers: { 'content-type': 'video/mp4' }, chunks: [data] }]);
    expect(await download({ ...descriptor, type: 'video' }, options())).toEqual({ ok: false, retryable: false, reason: 'invalid_signature' });
  });

  it('rejects MIME spoofing', async () => {
    const { download } = makeDownloader([{ chunks: [Buffer.from('<html>secret</html>')] }]);
    expect(await download(descriptor, options())).toEqual({ ok: false, retryable: false, reason: 'invalid_signature' });
  });

  it('rejects empty responses', async () => {
    const { download } = makeDownloader([{ chunks: [] }]);
    expect(await download(descriptor, options())).toEqual({ ok: false, retryable: false, reason: 'empty_body' });
  });

  it.each([undefined, '1'])('enforces streamed size when Content-Length is %s', async (length) => {
    const headers: Record<string, string> = { 'content-type': 'image/jpeg' };
    if (length) headers['content-length'] = length;
    const { download, requests } = makeDownloader([{ headers, chunks: [JPEG, JPEG] }], { photoMaxBytes: JPEG.length });
    expect(await download(descriptor, options())).toEqual({ ok: false, retryable: false, reason: 'too_large' });
    expect(requests[0]!.destroyed).toBe(true);
    expect(requests[0]!.response!.destroyed).toBe(true);
  });

  it('rejects an oversized declared Content-Length before buffering', async () => {
    const consumeBytes = vi.fn(() => true);
    const { download } = makeDownloader([{ headers: { 'content-type': 'image/jpeg', 'content-length': '100' } }], { photoMaxBytes: 20 });
    expect(await download(descriptor, { ...options(), consumeBytes })).toMatchObject({ ok: false, reason: 'too_large' });
    expect(consumeBytes).not.toHaveBeenCalled();
  });

  it('enforces the issue budget callback for every chunk', async () => {
    const consumeBytes = vi.fn().mockReturnValueOnce(true).mockReturnValueOnce(false);
    const { download, requests } = makeDownloader([{ chunks: [JPEG, JPEG] }]);
    expect(await download(descriptor, { ...options(), consumeBytes })).toMatchObject({ ok: false, reason: 'too_large' });
    expect(consumeBytes.mock.calls).toEqual([[JPEG.length], [JPEG.length]]);
    expect(requests[0]!.destroyed).toBe(true);
  });

  it('times out an unresolved DNS lookup without requesting later', async () => {
    let resolveDns!: (value: { address: string; family: number }[]) => void;
    const { download, request } = makeDownloader([], { timeoutMs: 5, lookup: () => new Promise((resolve) => { resolveDns = resolve; }) });
    expect(await download(descriptor, options())).toEqual({ ok: false, retryable: true, reason: 'timeout' });
    resolveDns([{ address: '149.154.167.99', family: 4 }]);
    await new Promise((resolve) => setImmediate(resolve));
    expect(request).not.toHaveBeenCalled();
  });

  it('times out and destroys a stalled body', async () => {
    const { download, requests } = makeDownloader([{ stall: true }], { timeoutMs: 5 });
    expect(await download(descriptor, options())).toEqual({ ok: false, retryable: true, reason: 'timeout' });
    expect(requests[0]!.destroyed).toBe(true);
    expect(requests[0]!.response!.destroyed).toBe(true);
  });

  it('aborts and destroys an in-progress body', async () => {
    const controller = new AbortController();
    const { download, requests } = makeDownloader([{ stall: true }]);
    const pending = download(descriptor, { signal: controller.signal });
    await new Promise((resolve) => setImmediate(resolve));
    controller.abort();
    expect(await pending).toEqual({ ok: false, retryable: true, reason: 'aborted' });
    expect(requests[0]!.destroyed).toBe(true);
    expect(requests[0]!.response!.destroyed).toBe(true);
  });

  it('never starts a request when already aborted', async () => {
    const controller = new AbortController();
    controller.abort();
    const { download, request } = makeDownloader([]);
    expect(await download(descriptor, { signal: controller.signal })).toMatchObject({ ok: false, reason: 'aborted' });
    expect(request).not.toHaveBeenCalled();
  });

  it('classifies network errors without exposing their text', async () => {
    const { download, request } = makeDownloader([{ error: true }]);
    expect(await download(descriptor, options())).toEqual({ ok: false, retryable: true, reason: 'network' });
    expect(request).toHaveBeenCalledOnce();
  });
});
