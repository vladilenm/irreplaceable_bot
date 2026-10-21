import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { readFileSync } from 'node:fs';
import { GrammyError, HttpError, InputFile, type Api } from 'grammy';

// Mock Telegram delivery and assert the structured log context.

const { mockSendMessage, mockSendRichMessage } = vi.hoisted(() => ({
  mockSendMessage: vi.fn(),
  mockSendRichMessage: vi.fn(),
}));

import {
  sendMessageOnce,
  sendMessageWithRetry,
  sendRichMessageOnce as sendRichMessageWithMedia,
  type SendRichMessageParams,
} from './telegram.js';
import { logger } from './logger.js';
import {
  renderDigestRichHtml,
  RICH_MESSAGE_LIMIT_BLOCKS,
  RICH_MESSAGE_LIMIT_CHARACTERS,
} from './rich-digest.renderer.js';
import { PublishedDigestV4Schema } from './published-digest.js';

const api = {
  sendMessage: mockSendMessage,
  raw: { sendRichMessage: mockSendRichMessage },
} as unknown as Api;

// Delivery tests isolate source acquisition; the downloader has its own bounded-I/O tests.
function sendRichMessageOnce(client: Api, params: SendRichMessageParams) {
  return sendRichMessageWithMedia(client, params, {
    downloadMedia: async () => ({ ok: true, data: Buffer.from('fixture-media'), filename: 'fixture.jpg' }),
  });
}

describe('sendMessageWithRetry log shape', () => {
  beforeEach(() => {
    mockSendMessage.mockReset();
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('C1: success path → logs neutral "Telegram sendMessage ok" (NOT "Digest message sent to Telegram")', async () => {
    const infoSpy = vi.spyOn(logger, 'info');
    mockSendMessage.mockResolvedValue({});
    await sendMessageWithRetry(api, {
      chatId: -100,
      threadId: 42,
      text: 'hi',
      parseMode: 'HTML',
      pipeline: 'digest',
    });

    const successCall = infoSpy.mock.calls.find((c) => c[1] === 'Telegram sendMessage ok');
    expect(successCall).toBeDefined();
    // Belt-and-braces: ensure NO log used the misleading old wording.
    const oldCall = infoSpy.mock.calls.find(
      (c) => typeof c[1] === 'string' && c[1].includes('Digest message sent to Telegram'),
    );
    expect(oldCall).toBeUndefined();
  });

  it('C2: success log binding includes pipeline + chatId + threadId', async () => {
    const infoSpy = vi.spyOn(logger, 'info');
    mockSendMessage.mockResolvedValue({});
    await sendMessageWithRetry(api, {
      chatId: -100,
      threadId: 42,
      text: 'hi',
      parseMode: 'HTML',
      pipeline: 'thread-summary',
    });

    const successCall = infoSpy.mock.calls.find((c) => c[1] === 'Telegram sendMessage ok');
    const binding = successCall?.[0] as { chatId: number; threadId: number; pipeline: string };
    expect(binding.chatId).toBe(-100);
    expect(binding.threadId).toBe(42);
    expect(binding.pipeline).toBe('thread-summary');
  });

  it('C3: failure-then-retry-success → first error log AND retry-success log both carry pipeline', async () => {
    const infoSpy = vi.spyOn(logger, 'info');
    const errorSpy = vi.spyOn(logger, 'error');
    vi.useFakeTimers();
    mockSendMessage
      .mockRejectedValueOnce(new Error('flaky'))
      .mockResolvedValueOnce({});

    const promise = sendMessageWithRetry(api, {
      chatId: -100,
      threadId: 42,
      text: 'hi',
      parseMode: 'HTML',
      pipeline: 'digest',
    });
    await vi.advanceTimersByTimeAsync(3500);
    await promise;

    const errorCall = errorSpy.mock.calls.find(
      (c) =>
        typeof c[1] === 'string' &&
        c[1].startsWith('Telegram sendMessage failed, retrying in 3s'),
    );
    expect(errorCall).toBeDefined();
    expect((errorCall?.[0] as { pipeline: string }).pipeline).toBe('digest');
    expect(errorCall?.[1]).toBe('Telegram sendMessage failed, retrying in 3s');
    expect(JSON.stringify(errorCall)).not.toContain('flaky');

    const retrySuccess = infoSpy.mock.calls.find(
      (c) => c[1] === 'Telegram sendMessage ok (after retry)',
    );
    expect(retrySuccess).toBeDefined();
    expect((retrySuccess?.[0] as { pipeline: string }).pipeline).toBe('digest');
  });

  it('C4: total failure → fatal log carries pipeline and message "Telegram sendMessage failed after retry"', async () => {
    const fatalSpy = vi.spyOn(logger, 'fatal');
    vi.useFakeTimers();
    mockSendMessage
      .mockRejectedValueOnce(new Error('flaky-1'))
      .mockRejectedValueOnce(new Error('flaky-2'));

    const promise = sendMessageWithRetry(api, {
      chatId: -100,
      threadId: 42,
      text: 'hi',
      parseMode: 'HTML',
      pipeline: 'thread-summary',
    });
    // Attach .rejects before timers fire so the rejection has a handler.
    const expectation = expect(promise).rejects.toThrow('flaky-2');
    await vi.advanceTimersByTimeAsync(3500);
    await expectation;

    const fatalCall = fatalSpy.mock.calls.find(
      (c) =>
        typeof c[1] === 'string' &&
        c[1].startsWith('Telegram sendMessage failed after retry'),
    );
    expect(fatalCall).toBeDefined();
    expect((fatalCall?.[0] as { pipeline: string }).pipeline).toBe('thread-summary');
    expect(fatalCall?.[1]).toBe('Telegram sendMessage failed after retry');
    expect(JSON.stringify(fatalCall)).not.toContain('flaky-2');
  });

  it('C5: pipeline is optional — omitted call still works and binding has pipeline:undefined', async () => {
    const infoSpy = vi.spyOn(logger, 'info');
    mockSendMessage.mockResolvedValue({});
    await sendMessageWithRetry(api, {
      chatId: -100,
      threadId: 42,
      text: 'hi',
      parseMode: 'HTML',
    });

    const successCall = infoSpy.mock.calls.find((c) => c[1] === 'Telegram sendMessage ok');
    const binding = successCall?.[0] as { pipeline?: string };
    expect(binding.pipeline).toBeUndefined();
  });

  it('returns sent message and attaches reply_parameters', async () => {
    mockSendMessage.mockResolvedValue({ message_id: 99 });

    const sent = await sendMessageWithRetry(api, {
      chatId: -100,
      threadId: 42,
      replyToMessageId: 77,
      text: 'hi',
      parseMode: 'HTML',
      pipeline: 'member-request',
    });

    expect(sent.message_id).toBe(99);
    expect(mockSendMessage).toHaveBeenCalledWith(-100, 'hi', expect.objectContaining({
      reply_parameters: { message_id: 77, allow_sending_without_reply: true },
    }));
  });
});

describe('sendMessageOnce', () => {
  beforeEach(() => {
    mockSendMessage.mockReset();
  });

  it('returns a retryable Telegram flood-control result including retry_after', async () => {
    mockSendMessage.mockRejectedValue(new GrammyError(
      'Too Many Requests',
      {
        ok: false,
        error_code: 429,
        description: 'Too Many Requests',
        parameters: { retry_after: 17 },
      },
      'sendMessage',
      {},
    ));

    await expect(sendMessageOnce(api, {
      chatId: -100,
      threadId: 42,
      text: 'hi',
      parseMode: 'HTML',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'telegram-429',
      retryable: true,
      retryAfterMs: 17_000,
      errorMetadata: { errorClass: 'GrammyError', status: 429 },
      durationMs: expect.any(Number),
    });
  });

  it('classifies transport errors as retryable without exposing their text', async () => {
    mockSendMessage.mockRejectedValue(new Error('socket reset with private details'));

    await expect(sendMessageOnce(api, {
      chatId: -100,
      threadId: 42,
      text: 'hi',
      parseMode: 'HTML',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'telegram-network',
      retryable: true,
      retryAfterMs: null,
      errorMetadata: { errorClass: 'Error' },
      durationMs: expect.any(Number),
    });
  });

  it('extracts only a safe system code from nested HttpError cause', async () => {
    const nested = Object.assign(new Error('connect to secret proxy URI failed'), {
      code: 'ETIMEDOUT',
    });
    mockSendMessage.mockRejectedValue(new HttpError('network failed', nested));

    await expect(sendMessageOnce(api, {
      chatId: -100,
      threadId: 42,
      text: 'hi',
      parseMode: 'HTML',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'telegram-network',
      retryable: true,
      retryAfterMs: null,
      errorMetadata: {
        errorClass: 'HttpError',
        causeClass: 'Error',
        code: 'ETIMEDOUT',
      },
      durationMs: expect.any(Number),
    });
  });

  it('never puts provider error text into retry logs', async () => {
    const errorSpy = vi.spyOn(logger, 'error');
    vi.useFakeTimers();
    mockSendMessage.mockRejectedValueOnce(
      new HttpError('network failed', new Error('vless' + '://secret-value')),
    ).mockResolvedValueOnce({ message_id: 1 });
    const sent = sendMessageWithRetry(api, {
      chatId: -100,
      threadId: 42,
      text: 'hi',
      parseMode: 'HTML',
    });
    await vi.advanceTimersByTimeAsync(3_100);
    await sent;
    expect(JSON.stringify(errorSpy.mock.calls)).not.toContain('vless' + '://secret-value');
  });
});

describe('sendRichMessageOnce', () => {
  beforeEach(() => {
    mockSendRichMessage.mockReset();
    mockSendMessage.mockReset();
  });

  it('registers persisted v4 photos/videos explicitly with Telegram media references', async () => {
    const digest = PublishedDigestV4Schema.parse(JSON.parse(readFileSync(
      new URL('../tests/fixtures/published-digest-v4.json', import.meta.url), 'utf8',
    )));
    digest.items[0]!.media!.url = 'https://example.com/1.jpg?x=1&y=2';
    const html = renderDigestRichHtml(digest);
    mockSendRichMessage.mockResolvedValue({ message_id: 708 });

    await expect(sendRichMessageOnce(api, {
      chatId: -100123, threadId: 77, html, pipeline: 'digest',
    })).resolves.toMatchObject({ ok: true, message: { message_id: 708 } });

    expect(mockSendRichMessage).toHaveBeenCalledWith({
      chat_id: -100123, message_thread_id: 77,
      rich_message: {
        html: html.replace('https://example.com/1.jpg?x=1&amp;y=2', 'tg://photo?id=media_0')
          .replace('https://example.com/media/2.mp4', 'tg://video?id=media_1'),
        media: [
          { id: 'media_0', media: { type: 'photo', media: expect.any(InputFile) } },
          { id: 'media_1', media: { type: 'video', media: expect.any(InputFile) } },
        ],
        skip_entity_detection: true,
      },
    });
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it('makes one text-only rich retry after a definitive API 400 media rejection', async () => {
    const html = '<h3>Event</h3><p><b>Body</b> <a href="https://example.com/source">Источник</a></p>'
      + '<figure><img src="https://example.com/1.jpg"/></figure>'
      + '<figure><video src="https://example.com/2.mp4"></video></figure>';
    mockSendRichMessage.mockRejectedValueOnce(new GrammyError(
      'Media rejected', { ok: false, error_code: 400, description: 'Bad Request: failed to get HTTP URL content' },
      'sendRichMessage', {},
    )).mockResolvedValueOnce({ message_id: 709 });

    await expect(sendRichMessageOnce(api, {
      chatId: -100123, threadId: 77, html, pipeline: 'digest',
    })).resolves.toMatchObject({ ok: true, message: { message_id: 709 } });

    expect(mockSendRichMessage).toHaveBeenCalledTimes(2);
    expect(mockSendRichMessage).toHaveBeenLastCalledWith({
      chat_id: -100123, message_thread_id: 77,
      rich_message: {
        html: '<h3>Event</h3><p><b>Body</b> <a href="https://example.com/source">Источник</a></p>',
        skip_entity_detection: true,
      },
    });
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it.each([
    ['network', new Error('socket reset after possible acceptance'), 'telegram-network', true],
    ['HTTP transport', new HttpError('transport', Object.assign(new Error('private'), { status: 400 })), 'telegram-network', true],
    ['flood control', new GrammyError('Flood', { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 17 } }, 'sendRichMessage', {}), 'telegram-429', true],
    ['server error', new GrammyError('Server', { ok: false, error_code: 500, description: 'Internal Server Error' }, 'sendRichMessage', {}), 'telegram-500', true],
    ['forbidden', new GrammyError('Forbidden', { ok: false, error_code: 403, description: 'Forbidden' }, 'sendRichMessage', {}), 'telegram-403', false],
    ['chat rejection', new GrammyError('Chat', { ok: false, error_code: 400, description: 'Bad Request: chat not found' }, 'sendRichMessage', {}), 'telegram-400', false],
    ['HTML rejection', new GrammyError('HTML', { ok: false, error_code: 400, description: "Bad Request: can't parse entities" }, 'sendRichMessage', {}), 'telegram-400', false],
  ])('does not use media fallback for %s', async (_name, error, errorCode, retryable) => {
    mockSendRichMessage.mockRejectedValue(error);

    await expect(sendRichMessageOnce(api, {
      chatId: -100123, threadId: 77,
      html: '<p>Body</p><figure><img src="https://example.com/1.jpg"/></figure>',
    })).resolves.toMatchObject({ ok: false, errorCode, retryable });
    expect(mockSendRichMessage).toHaveBeenCalledOnce();
    expect(mockSendMessage).not.toHaveBeenCalled();
  });

  it('returns the fallback error to durable retry classification without another immediate retry', async () => {
    mockSendRichMessage.mockRejectedValueOnce(new GrammyError(
      'Media rejected', { ok: false, error_code: 400, description: 'Bad Request: PHOTO_INVALID_DIMENSIONS' },
      'sendRichMessage', {},
    )).mockRejectedValueOnce(new GrammyError(
      'Flood', { ok: false, error_code: 429, description: 'Too Many Requests', parameters: { retry_after: 17 } },
      'sendRichMessage', {},
    ));
    await expect(sendRichMessageOnce(api, {
      chatId: -100123, threadId: 77,
      html: '<p>Body</p><figure><img src="https://example.com/1.jpg"/></figure>',
    })).resolves.toMatchObject({ ok: false, errorCode: 'telegram-429', retryable: true, retryAfterMs: 17_000 });
    expect(mockSendRichMessage).toHaveBeenCalledTimes(2);
  });

  it('does not retry a text-only media-related API 400', async () => {
    mockSendRichMessage.mockRejectedValue(new GrammyError(
      'Rejected', { ok: false, error_code: 400, description: 'Bad Request: wrong file identifier' },
      'sendRichMessage', {},
    ));
    await expect(sendRichMessageOnce(api, {
      chatId: -100123, threadId: 77, html: '<p>Body</p>',
    })).resolves.toMatchObject({ ok: false, errorCode: 'telegram-400', retryable: false });
    expect(mockSendRichMessage).toHaveBeenCalledOnce();
  });

  it('uses the proxy-aware grammY raw client with the exact Rich Message payload', async () => {
    mockSendRichMessage.mockResolvedValue({ message_id: 707 });

    await expect(sendRichMessageOnce(api, {
      chatId: -100123,
      threadId: 77,
      html: '<h1>Digest</h1>',
      pipeline: 'digest',
    })).resolves.toMatchObject({
      ok: true,
      message: { message_id: 707 },
      durationMs: expect.any(Number),
    });
    expect(mockSendRichMessage).toHaveBeenCalledWith({
      chat_id: -100123,
      message_thread_id: 77,
      rich_message: {
        html: '<h1>Digest</h1>',
        skip_entity_detection: true,
      },
    });
  });

  it.each([
    ['characters', '😀'.repeat(RICH_MESSAGE_LIMIT_CHARACTERS + 1)],
    ['blocks', '<p>x</p>'.repeat(RICH_MESSAGE_LIMIT_BLOCKS + 1)],
  ])('rejects an over-limit Rich Message by %s before the API call', async (_name, html) => {
    await expect(sendRichMessageOnce(api, {
      chatId: -100123,
      threadId: 77,
      html,
      pipeline: 'digest',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'telegram-rich-message-too-large',
      retryable: false,
      retryAfterMs: null,
      errorMetadata: { errorClass: 'RichMessageSizeError' },
    });
    expect(mockSendRichMessage).not.toHaveBeenCalled();
  });

  it('retains Telegram 429 classification and retry_after', async () => {
    mockSendRichMessage.mockRejectedValue(new GrammyError(
      'Too Many Requests',
      {
        ok: false,
        error_code: 429,
        description: 'Too Many Requests',
        parameters: { retry_after: 17 },
      },
      'sendRichMessage',
      {},
    ));

    await expect(sendRichMessageOnce(api, {
      chatId: -100123,
      threadId: 77,
      html: '<h1>Digest</h1>',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'telegram-429',
      retryable: true,
      retryAfterMs: 17_000,
    });
  });

  it('retains permanent 4xx and retryable network classification', async () => {
    mockSendRichMessage.mockRejectedValueOnce(new GrammyError(
      'Forbidden',
      { ok: false, error_code: 403, description: 'Forbidden' },
      'sendRichMessage',
      {},
    ));
    await expect(sendRichMessageOnce(api, {
      chatId: -100123,
      threadId: 77,
      html: '<h1>Digest</h1>',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'telegram-403',
      retryable: false,
    });

    mockSendRichMessage.mockRejectedValueOnce(new Error('private network detail'));
    await expect(sendRichMessageOnce(api, {
      chatId: -100123,
      threadId: 77,
      html: '<h1>Digest</h1>',
    })).resolves.toMatchObject({
      ok: false,
      errorCode: 'telegram-network',
      retryable: true,
      errorMetadata: { errorClass: 'Error' },
    });
  });
});
