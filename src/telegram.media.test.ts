import { afterEach, describe, expect, it, vi } from 'vitest';
import { Api, GrammyError, HttpError, InputFile } from 'grammy';
import { sendRichMessageOnce } from './telegram.js';
import { logger } from './logger.js';
import { RUNTIME_DEFAULTS } from './runtime-defaults.js';

const html = '<h3>News</h3><p><b>Text</b></p>'
  + '<figure><img src="https://example.com/missing.jpg"/></figure>'
  + '<figure><img src="https://example.com/good.jpg?x=1&amp;y=2"/></figure>'
  + '<figure><video src="https://example.com/good.mp4"></video></figure>';
const success = () => ({ ok: true as const, data: Buffer.from('TEST_MEDIA_BYTES'), filename: 'media.jpg' });
const params = { chatId: -1, threadId: 1, html, pipeline: 'digest' as const };

afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks(); });

describe('bounded Rich Message media preparation', () => {
  it('uploads two good files after an individual permanent 404 instead of losing all figures', async () => {
    const downloadMedia = vi.fn(async ({ url }: { url: string }) => url.includes('missing')
      ? { ok: false as const, retryable: false, reason: 'http_status' as const }
      : success());
    const send = vi.fn(async (_payload: unknown) => ({ message_id: 10 }));
    const api = { raw: { sendRichMessage: send } } as unknown as Api;
    const info = vi.spyOn(logger, 'info');

    expect(await sendRichMessageOnce(api, params, { downloadMedia })).toMatchObject({ ok: true });

    expect(downloadMedia).toHaveBeenCalledTimes(3);
    expect(downloadMedia.mock.calls[1]![0].url).toBe('https://example.com/good.jpg?x=1&y=2');
    expect(send).toHaveBeenCalledOnce();
    const sent = send.mock.calls[0]![0] as any;
    expect(sent.rich_message.html.match(/<figure>/g)).toHaveLength(2);
    expect(sent.rich_message.html).not.toContain('media_0');
    expect(sent.rich_message.media.map((item: any) => item.id)).toEqual(['media_1', 'media_2']);
    expect(sent.rich_message.media.every((item: any) => item.media.media instanceof InputFile)).toBe(true);
    expect(info).toHaveBeenCalledWith(expect.objectContaining({
      event: 'digest-media-prepared', requestedCount: 3, preparedCount: 2, omittedCount: 1,
      transientCount: 0, permanentCount: 1,
    }), expect.any(String));
    expect(JSON.stringify(info.mock.calls)).not.toMatch(/https:|missing\.jpg|TEST_MEDIA_BYTES/);
  });

  it('defers transient download failure before any Telegram send, then publishes good assets on the third attempt', async () => {
    const downloadMedia = vi.fn(async ({ url }: { url: string }) => url.includes('missing')
      ? { ok: false as const, retryable: true, reason: 'timeout' as const }
      : success());
    const send = vi.fn(async (_payload: unknown) => ({ message_id: 10 }));
    const api = { raw: { sendRichMessage: send } } as unknown as Api;
    for (const attemptCount of [1, 2]) {
      expect(await sendRichMessageOnce(api, { ...params, attemptCount }, { downloadMedia }))
        .toMatchObject({ ok: false, retryable: true, errorCode: 'telegram-media-unavailable' });
    }
    expect(send).not.toHaveBeenCalled();
    expect(await sendRichMessageOnce(api, { ...params, attemptCount: 3 }, { downloadMedia }))
      .toMatchObject({ ok: true });
    expect((send.mock.calls[0]![0] as any).rich_message.media).toHaveLength(2);
  });

  it('bounds preparation concurrency and total bytes across the issue', async () => {
    let active = 0;
    let peak = 0;
    let accepted = 0;
    const downloadMedia = vi.fn(async (_media: unknown, { consumeBytes }: any) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, 1));
      const allowed = consumeBytes(16 * 1024 * 1024);
      if (allowed) accepted += 1;
      active -= 1;
      return allowed ? success() : { ok: false as const, retryable: false, reason: 'too_large' as const };
    });
    const send = vi.fn(async (_payload: unknown) => ({ message_id: 10 }));
    const api = { raw: { sendRichMessage: send } } as unknown as Api;
    expect(await sendRichMessageOnce(api, params, { downloadMedia })).toMatchObject({ ok: true });
    expect(peak).toBe(2);
    expect(accepted).toBe(2);
    expect((send.mock.calls[0]![0] as any).rich_message.media).toHaveLength(2);
  });

  it('aborts the whole preparation even when a downloader never settles, within the delivery lease', async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    const downloadMedia = vi.fn(async (_media: unknown, { signal }: any) => {
      signals.push(signal);
      return await new Promise<ReturnType<typeof success>>(() => undefined);
    });
    const send = vi.fn();
    const api = { raw: { sendRichMessage: send } } as unknown as Api;
    const pending = sendRichMessageOnce(api, params, { downloadMedia });
    await vi.advanceTimersByTimeAsync(40_001);
    expect(await pending).toMatchObject({ ok: false, retryable: true, errorCode: 'telegram-media-unavailable' });
    expect(downloadMedia).toHaveBeenCalledTimes(2);
    expect(signals.every((signal) => signal.aborted)).toBe(true);
    expect(send).not.toHaveBeenCalled();
    expect(40_000 + 2 * RUNTIME_DEFAULTS.telegram.requestTimeoutSeconds * 1000)
      .toBeLessThan(RUNTIME_DEFAULTS.publications.deliveryLeaseMs);
  });

  it.each([
    new HttpError('request', new Error('unknown acceptance')),
    new GrammyError('Flood', { ok: false, error_code: 429, description: 'Too Many Requests' }, 'sendRichMessage', {}),
    new GrammyError('Server', { ok: false, error_code: 500, description: 'Internal Server Error' }, 'sendRichMessage', {}),
  ])('never retries a send with uncertain acceptance or retryable Telegram error', async (error) => {
    const send = vi.fn().mockRejectedValue(error);
    const api = { raw: { sendRichMessage: send } } as unknown as Api;
    expect(await sendRichMessageOnce(api, params, { downloadMedia: vi.fn(async () => success()) }))
      .toMatchObject({ ok: false, retryable: true });
    expect(send).toHaveBeenCalledOnce();
  });

  it('logs only counts and a safe category before definitive media rejection fallback', async () => {
    const warn = vi.spyOn(logger, 'warn');
    const send = vi.fn().mockRejectedValueOnce(new GrammyError('Media', {
      ok: false, error_code: 400, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS https://secret.invalid/token',
    }, 'sendRichMessage', {})).mockResolvedValueOnce({ message_id: 10 });
    const api = { raw: { sendRichMessage: send } } as unknown as Api;
    expect(await sendRichMessageOnce(api, params, { downloadMedia: vi.fn(async () => success()) }))
      .toMatchObject({ ok: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledWith(expect.objectContaining({
      event: 'digest-media-fallback', omittedCount: 3, reason: 'telegram-media-rejected',
    }), expect.any(String));
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/secret|https:|token|PHOTO_INVALID/);
    expect(send.mock.calls[1]![0].rich_message).toEqual({
      html: '<h3>News</h3><p><b>Text</b></p>', skip_entity_detection: true,
    });
  });

  it('serializes nested uploads as actual multipart through the configured grammY client', async () => {
    const agent = {} as never;
    let captured = '';
    const fetchMock = vi.fn(async (_url: any, options: any) => {
      expect(options.headers['content-type']).toContain('multipart/form-data');
      expect(options.agent).toBe(agent);
      const chunks = [];
      for await (const chunk of options.body) chunks.push(Buffer.from(chunk));
      captured = Buffer.concat(chunks).toString('utf8');
      return { json: async () => ({ ok: true, result: { message_id: 10 } }) };
    });
    const api = new Api('test-placeholder-token', { baseFetchConfig: { agent }, fetch: fetchMock as any });
    expect(await sendRichMessageOnce(api, params, { downloadMedia: vi.fn(async () => success()) }))
      .toMatchObject({ ok: true });
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(captured.match(/attach:\/\//g)).toHaveLength(3);
    expect(captured.match(/TEST_MEDIA_BYTES/g)).toHaveLength(3);
    expect(captured).not.toContain('https://example.com');
  });
});
