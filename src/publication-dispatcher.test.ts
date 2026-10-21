import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPublicationDispatcher,
  retryDelayMs,
} from './publication-dispatcher.js';
import type { JobStateRepository } from './job-state.repository.js';
import type {
  ClaimedPublication,
  ScheduledPublicationRepository,
} from './scheduled-publication.repository.js';
import type { SendMessageOnceResult } from './telegram.js';
import { RUNTIME_DEFAULTS } from './runtime-defaults.js';

const now = new Date('2030-08-23T06:00:00.000Z');
const claimed = (overrides: Partial<ClaimedPublication> = {}): ClaimedPublication => ({
  id: '1',
  pipeline: 'digest',
  messageFormat: 'regular-html',
  originDigestId: null,
  publicationDate: '2030-08-23',
  targetChatId: -100123,
  threadId: 6359,
  itemCount: 2,
  attemptCount: 1,
  expiresAt: new Date('2030-08-23T21:00:00.000Z'),
  chunk: { chunkIndex: 0, text: 'rendered post' },
  ...overrides,
});

function makeRepository(item: ClaimedPublication | null): ScheduledPublicationRepository {
  return {
    enqueue: vi.fn(),
    expireDue: vi.fn(async () => 0),
    claimDue: vi.fn()
      .mockResolvedValueOnce(item)
      .mockResolvedValue(null),
    recordChunkDelivered: vi.fn(async () => item && ({
      id: item.id,
      pipeline: item.pipeline,
      itemCount: item.itemCount,
      deliveredAt: now,
    })),
    scheduleRetry: vi.fn(),
    markFailed: vi.fn(),
    markExpired: vi.fn(),
    recover: vi.fn(),
    read: vi.fn(),
    getStatusCounts: vi.fn(),
    deleteExpiredPublications: vi.fn(),
  };
}

const jobs: JobStateRepository = {
  read: vi.fn(),
  recordDigest: vi.fn(),
  recordThreadSummary: vi.fn(),
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(now);
  for (const job of Object.values(jobs)) {
    vi.mocked(job).mockReset();
  }
});
afterEach(() => { vi.useRealTimers(); });

function sendResult(result: SendMessageOnceResult) {
  return vi.fn(async () => result);
}

describe('publication dispatcher', () => {
  it('refreshes leases and retry deadlines after long sequential media deliveries', async () => {
    const publications = makeRepository(null);
    vi.mocked(publications.claimDue).mockReset()
      .mockResolvedValueOnce(claimed({ id: '1', messageFormat: 'rich-html' }))
      .mockResolvedValueOnce(claimed({ id: '2', messageFormat: 'rich-html' }))
      .mockResolvedValueOnce(claimed({ id: '3', messageFormat: 'rich-html' }))
      .mockResolvedValue(null);
    let sends = 0;
    const send = vi.fn(async (): Promise<SendMessageOnceResult> => {
      vi.setSystemTime(new Date(Date.now() + 160_000));
      if (++sends < 3) return { ok: true, message: { message_id: sends } as never, durationMs: 160_000 };
      return {
        ok: false, retryable: true, errorCode: 'telegram-429', retryAfterMs: 17_000,
        errorMetadata: { errorClass: 'GrammyError', status: 429 }, durationMs: 160_000,
      };
    });
    const dispatcher = createPublicationDispatcher({ publications, jobs, sendMessageOnce: send, sendRichMessageOnce: send });
    await dispatcher.dispatchDue(now);
    expect(vi.mocked(publications.claimDue).mock.calls.slice(0, 3).map(([time]) => time.getTime()))
      .toEqual([0, 160_000, 320_000].map((elapsed) => now.getTime() + elapsed));
    expect(publications.recordChunkDelivered).toHaveBeenNthCalledWith(1, '1', 0, 1, new Date(now.getTime() + 160_000));
    expect(publications.recordChunkDelivered).toHaveBeenNthCalledWith(2, '2', 0, 2, new Date(now.getTime() + 320_000));
    expect(publications.scheduleRetry).toHaveBeenCalledWith('3', new Date(now.getTime() + 497_000), 'telegram-429');
  });

  it('persists a sent chunk then advances digest state only after final delivery', async () => {
    const publications = makeRepository(claimed());
    const send = sendResult({ ok: true, message: { message_id: 501 } as never, durationMs: 10 });
    const sendRich = sendResult({ ok: true, message: { message_id: 999 } as never, durationMs: 10 });
    const dispatcher = createPublicationDispatcher({
      publications,
      jobs,
      sendMessageOnce: send,
      sendRichMessageOnce: sendRich,
    });

    await dispatcher.dispatchDue(now);

    expect(send).toHaveBeenCalledWith(expect.objectContaining({
      chatId: -100123,
      threadId: 6359,
      text: 'rendered post',
      pipeline: 'digest',
    }));
    expect(publications.recordChunkDelivered).toHaveBeenCalledWith('1', 0, 501, now);
    expect(sendRich).not.toHaveBeenCalled();
    expect(jobs.recordDigest).toHaveBeenCalledWith(now, false, 2);
  });

  it('dispatches persisted rich-html through sendRichMessage and records its message id', async () => {
    const publications = makeRepository(claimed({
      messageFormat: 'rich-html',
      attemptCount: 3,
      originDigestId: '11111111-1111-4111-8111-111111111111',
      chunk: { chunkIndex: 0, text: '<h1>Digest</h1>' },
    }));
    const sendRegular = sendResult({
      ok: true,
      message: { message_id: 501 } as never,
      durationMs: 10,
    });
    const sendRich = sendResult({
      ok: true,
      message: { message_id: 707 } as never,
      durationMs: 10,
    });
    const dispatcher = createPublicationDispatcher({
      publications,
      jobs,
      sendMessageOnce: sendRegular,
      sendRichMessageOnce: sendRich,
    });

    await dispatcher.dispatchDue(now);

    expect(sendRegular).not.toHaveBeenCalled();
    expect(sendRich).toHaveBeenCalledWith({
      chatId: -100123,
      threadId: 6359,
      html: '<h1>Digest</h1>',
      pipeline: 'digest',
      attemptCount: 3,
    });
    expect(publications.recordChunkDelivered).toHaveBeenCalledWith('1', 0, 707, now);
  });

  it('persists bounded retry timing for retryable network errors', async () => {
    const publications = makeRepository(claimed({ attemptCount: 2 }));
    const send = sendResult({
      ok: false,
      errorCode: 'telegram-network',
      retryable: true,
      retryAfterMs: null,
      errorMetadata: { errorClass: 'Error' },
      durationMs: 10,
    });
    const dispatcher = createPublicationDispatcher({
      publications,
      jobs,
      sendMessageOnce: send,
      sendRichMessageOnce: send,
    });

    await dispatcher.dispatchDue(now);

    expect(publications.scheduleRetry).toHaveBeenCalledWith(
      '1',
      new Date('2030-08-23T06:00:15.000Z'),
      'telegram-network',
    );
    expect(jobs.recordDigest).not.toHaveBeenCalled();
  });

  it('marks permanent Telegram errors as failed without an in-memory retry', async () => {
    const publications = makeRepository(claimed());
    const send = sendResult({
      ok: false,
      errorCode: 'telegram-403',
      retryable: false,
      retryAfterMs: null,
      errorMetadata: { errorClass: 'GrammyError', status: 403 },
      durationMs: 10,
    });
    const dispatcher = createPublicationDispatcher({
      publications,
      jobs,
      sendMessageOnce: send,
      sendRichMessageOnce: send,
    });

    await dispatcher.dispatchDue(now);

    expect(publications.markFailed).toHaveBeenCalledWith('1', 'telegram-403');
    expect(publications.scheduleRetry).not.toHaveBeenCalled();
  });

  it('does not send after a retry would cross the Moscow-midnight expiry', async () => {
    const publications = makeRepository(claimed({
      expiresAt: new Date('2030-08-23T06:00:02.000Z'),
    }));
    const send = sendResult({
      ok: false,
      errorCode: 'telegram-network',
      retryable: true,
      retryAfterMs: null,
      errorMetadata: { errorClass: 'Error' },
      durationMs: 10,
    });
    const dispatcher = createPublicationDispatcher({
      publications,
      jobs,
      sendMessageOnce: send,
      sendRichMessageOnce: send,
    });

    await dispatcher.dispatchDue(now);

    expect(publications.markExpired).toHaveBeenCalledWith('1');
    expect(publications.scheduleRetry).not.toHaveBeenCalled();
  });

  it('uses the documented persisted retry backoff', () => {
    expect([1, 2, 3, 4, 5, 6, 99].map(retryDelayMs)).toEqual([
      3_000,
      15_000,
      60_000,
      5 * 60_000,
      15 * 60_000,
      30 * 60_000,
      30 * 60_000,
    ]);
  });

  it('keeps the durable lease at least three times longer than Telegram timeout', () => {
    expect(RUNTIME_DEFAULTS.publications.deliveryLeaseMs).toBeGreaterThanOrEqual(
      RUNTIME_DEFAULTS.telegram.requestTimeoutSeconds * 3_000,
    );
  });
});
