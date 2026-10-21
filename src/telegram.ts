import { GrammyError, HttpError, InputFile, type Api } from 'grammy';
import { logger, safeErrorMetadata } from './logger.js';
import { createMediaDownloader, type MediaDownloader, type MediaDownloadResult } from './media-download.js';
import { RUNTIME_DEFAULTS } from './runtime-defaults.js';
import {
  countRichBlocks,
  RICH_MESSAGE_LIMIT_BLOCKS,
  RICH_MESSAGE_LIMIT_CHARACTERS,
} from './rich-digest.renderer.js';

export type SendMessagePipeline = 'digest' | 'thread-summary' | 'member-request';

export interface SendMessageParams {
  chatId: number;
  threadId: number;
  text: string;
  parseMode: 'HTML';
  replyToMessageId?: number;
  /** Optional: tags structured log entries with the originating pipeline. */
  pipeline?: SendMessagePipeline;
}

export interface SendRichMessageParams {
  chatId: number;
  threadId: number;
  html: string;
  pipeline?: SendMessagePipeline;
  /** Persisted outbox attempt count bounds optional-media retries. */
  attemptCount?: number;
}

export interface RichDeliveryDependencies {
  downloadMedia: MediaDownloader;
}

export interface TelegramErrorMetadata {
  errorClass: string;
  causeClass?: string;
  status?: number;
  code?: string;
}

const RETRY_DELAY_MS = 3000;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

type SentMessage = Awaited<ReturnType<Api['sendMessage']>>;

interface RichMessage {
  html: string;
  skip_entity_detection: true;
  media?: Array<{ id: string; media: { type: 'photo' | 'video'; media: InputFile } }>;
}

type RichRawApi = {
  sendRichMessage(payload: {
    chat_id: number;
    message_thread_id: number;
    rich_message: RichMessage;
  }): Promise<SentMessage>;
};

class RichMessageSizeError extends Error {
  constructor() {
    super('Telegram Rich Message exceeds local limits');
    this.name = 'RichMessageSizeError';
  }
}

class MediaPreparationError extends Error {
  constructor() {
    super('Optional media is temporarily unavailable');
    this.name = 'MediaPreparationError';
  }
}

export type SendMessageOnceResult =
  | { ok: true; message: SentMessage; durationMs: number }
  | {
      ok: false;
      errorCode: string;
      retryable: boolean;
      retryAfterMs: number | null;
      errorMetadata: TelegramErrorMetadata;
      durationMs: number;
    };

async function attemptSend(api: Api, params: SendMessageParams): Promise<SentMessage> {
  return api.sendMessage(params.chatId, params.text, {
    message_thread_id: params.threadId,
    parse_mode: params.parseMode,
    link_preview_options: { is_disabled: true },
    ...(params.replyToMessageId === undefined ? {} : {
      reply_parameters: {
        message_id: params.replyToMessageId,
        allow_sending_without_reply: true,
      },
    }),
  });
}

async function attemptSendRich(
  api: Api,
  params: SendRichMessageParams,
  dependencies: RichDeliveryDependencies,
): Promise<SentMessage> {
  if (
    [...params.html].length > RICH_MESSAGE_LIMIT_CHARACTERS
    || countRichBlocks(params.html) > RICH_MESSAGE_LIMIT_BLOCKS
  ) {
    throw new RichMessageSizeError();
  }
  const raw = api.raw as unknown as RichRawApi;
  const richMessage = await prepareRichMessage(params, dependencies.downloadMedia);
  const send = (rich_message: RichMessage): Promise<SentMessage> => raw.sendRichMessage({
    chat_id: params.chatId,
    message_thread_id: params.threadId,
    rich_message,
  });
  try {
    return await send(richMessage);
  } catch (cause: unknown) {
    // Only a definitive media rejection can safely trigger a second immediate
    // request. Transport/5xx/429 results remain under the durable retry policy.
    if (!richMessage.media?.length || !isMediaRejection(cause)) throw cause;
    const html = params.html.replace(/<figure>\s*<(?:img|video)\b[^>]*>(?:<\/video>)?\s*<\/figure>/g, '');
    if (html === params.html) throw cause;
    logger.warn({
      event: 'digest-media-fallback', omittedCount: richMessage.media.length,
      reason: 'telegram-media-rejected',
    }, 'Rich Message media rejected; attempting text-only fallback');
    return send({ html, skip_entity_detection: true });
  }
}

async function prepareRichMessage(params: SendRichMessageParams, downloadMedia: MediaDownloader): Promise<RichMessage> {
  const richHtml = params.html;
  const entities: Record<string, string> = {
    '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'",
  };
  const figurePattern = /<figure><(img|video) src="([^"]+)"[^>]*>(?:<\/video>)?<\/figure>/g;
  const sources = [...richHtml.matchAll(figurePattern)].map((match, index) => ({
    id: `media_${index}`,
    type: match[1] === 'img' ? 'photo' as const : 'video' as const,
    url: match[2]!.replace(/&(?:amp|lt|gt|quot|#39);/g, (entity) => entities[entity]!),
  }));
  if (sources.length === 0) return { html: richHtml, skip_entity_detection: true };
  const limits = RUNTIME_DEFAULTS.telegram.media;
  const startedAt = Date.now();
  const controller = new AbortController();
  const results: Array<MediaDownloadResult | undefined> = new Array(sources.length);
  let next = 0;
  let downloadedBytes = 0;
  const consumeBytes = (count: number): boolean => {
    if (controller.signal.aborted || downloadedBytes + count > limits.totalMaxBytes) return false;
    downloadedBytes += count;
    return true;
  };
  const worker = async (): Promise<void> => {
    while (!controller.signal.aborted && next < sources.length) {
      const index = next++;
      let result: MediaDownloadResult;
      try {
        result = await downloadMedia(sources[index]!, { signal: controller.signal, consumeBytes });
      } catch {
        result = { ok: false, retryable: true, reason: 'network' };
      }
      if (!controller.signal.aborted) results[index] = result;
    }
  };
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.all(Array.from({ length: Math.min(limits.concurrency, sources.length) }, worker)),
      new Promise<void>((resolve) => {
        timeout = setTimeout(() => { controller.abort(); resolve(); }, limits.preparationTimeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timeout);
    controller.abort();
  }
  let transientCount = 0;
  let permanentCount = 0;
  const failureCounts: Record<string, number> = {};
  const media: NonNullable<RichMessage['media']> = [];
  let nextFigure = 0;
  const html = richHtml.replace(figurePattern, (figure: string) => {
    const index = nextFigure++;
    const result = results[index] ?? { ok: false as const, retryable: true, reason: 'timeout' };
    if (!result.ok) {
      if (result.retryable) transientCount += 1;
      else permanentCount += 1;
      failureCounts[result.reason] = (failureCounts[result.reason] ?? 0) + 1;
      return '';
    }
    const { id, type } = sources[index]!;
    media.push({ id, media: { type, media: new InputFile(result.data, result.filename) } });
    return figure.replace(/src="[^"]+"/, `src="tg://${type}?id=${id}"`);
  });
  logger.info({
    event: 'digest-media-prepared', requestedCount: sources.length, preparedCount: media.length,
    omittedCount: sources.length - media.length, transientCount, permanentCount, failureCounts,
    downloadedBytes, durationMs: Date.now() - startedAt,
  }, 'Rich Message media preparation finished');
  if (transientCount > 0 && (params.attemptCount ?? 1) < limits.maxPreparationAttempts) {
    throw new MediaPreparationError();
  }
  return { html, ...(media.length > 0 ? { media } : {}), skip_entity_detection: true };
}

function isMediaRejection(cause: unknown): boolean {
  return cause instanceof GrammyError
    && cause.error_code === 400
    && /media|photo|video|file|http[_ ]url|webpage|image_/i.test(cause.description);
}

function metadataFor(err: unknown): TelegramErrorMetadata {
  if (err instanceof GrammyError) {
    return { errorClass: 'GrammyError', status: err.error_code };
  }
  if (err instanceof HttpError) {
    const cause = safeErrorMetadata(err.error);
    return {
      errorClass: 'HttpError',
      causeClass: cause.errorClass,
      ...(cause.status === undefined ? {} : { status: cause.status }),
      ...(cause.code === undefined ? {} : { code: cause.code }),
    };
  }
  return safeErrorMetadata(err);
}

export function classifySendError(
  err: unknown,
): Omit<Extract<SendMessageOnceResult, { ok: false }>, 'ok' | 'durationMs'> {
  if (err instanceof MediaPreparationError) {
    return {
      errorCode: 'telegram-media-unavailable', retryable: true, retryAfterMs: null,
      errorMetadata: { errorClass: 'MediaPreparationError' },
    };
  }
  if (err instanceof RichMessageSizeError) {
    return {
      errorCode: 'telegram-rich-message-too-large',
      retryable: false,
      retryAfterMs: null,
      errorMetadata: { errorClass: 'RichMessageSizeError' },
    };
  }
  const errorMetadata = metadataFor(err);
  if (err instanceof GrammyError) {
    const errorCode = err.error_code;
    const retryAfter = err.parameters?.retry_after;
    if (errorCode === 429) {
      return {
        errorCode: 'telegram-429',
        retryable: true,
        retryAfterMs: typeof retryAfter === 'number' ? retryAfter * 1000 : null,
        errorMetadata,
      };
    }
    if (errorCode >= 400 && errorCode < 500) {
      return {
        errorCode: `telegram-${String(errorCode)}`,
        retryable: false,
        retryAfterMs: null,
        errorMetadata,
      };
    }
    return {
      errorCode: `telegram-${String(errorCode)}`,
      retryable: true,
      retryAfterMs: null,
      errorMetadata,
    };
  }
  return {
    errorCode: 'telegram-network',
    retryable: true,
    retryAfterMs: null,
    errorMetadata,
  };
}

/**
 * Sends one Telegram request without an in-memory retry. Durable publication
 * delivery persists this result before deciding whether to retry. Rich delivery
 * additionally permits one text-only request after a definitive media rejection.
 */
export async function sendMessageOnce(api: Api, params: SendMessageParams): Promise<SendMessageOnceResult> {
  return (await sendMessageOnceWithCause(api, params)).result;
}

export async function sendRichMessageOnce(
  api: Api,
  params: SendRichMessageParams,
  dependencies: RichDeliveryDependencies = { downloadMedia: createMediaDownloader() },
): Promise<SendMessageOnceResult> {
  const startedAt = Date.now();
  try {
    return {
      ok: true,
      message: await attemptSendRich(api, params, dependencies),
      durationMs: Date.now() - startedAt,
    };
  } catch (cause: unknown) {
    return {
      ok: false,
      ...classifySendError(cause),
      durationMs: Date.now() - startedAt,
    };
  }
}

async function sendMessageOnceWithCause(
  api: Api,
  params: SendMessageParams,
): Promise<{ result: SendMessageOnceResult; cause: unknown | null }> {
  const startedAt = Date.now();
  try {
    return {
      result: {
        ok: true,
        message: await attemptSend(api, params),
        durationMs: Date.now() - startedAt,
      },
      cause: null,
    };
  } catch (cause: unknown) {
    return {
      result: {
        ok: false,
        ...classifySendError(cause),
        durationMs: Date.now() - startedAt,
      },
      cause,
    };
  }
}

export async function sendMessageWithRetry(api: Api, params: SendMessageParams): Promise<SentMessage> {
  const logBinding = {
    chatId: params.chatId,
    threadId: params.threadId,
    pipeline: params.pipeline,
  };
  const firstAttempt = await sendMessageOnceWithCause(api, params);
  const first = firstAttempt.result;
  if (first.ok) {
    logger.info({ ...logBinding, durationMs: first.durationMs }, 'Telegram sendMessage ok');
    return first.message;
  }
  if (!first.retryable) {
    logger.fatal(
      {
        ...logBinding,
        ...first.errorMetadata,
        durationMs: first.durationMs,
        errorCode: first.errorCode,
      },
      'Telegram sendMessage failed without retry',
    );
    throw firstAttempt.cause;
  }
  logger.error(
    {
      ...logBinding,
      ...first.errorMetadata,
      durationMs: first.durationMs,
      errorCode: first.errorCode,
    },
    'Telegram sendMessage failed, retrying in 3s',
  );
  await delay(RETRY_DELAY_MS);
  const secondAttempt = await sendMessageOnceWithCause(api, params);
  const second = secondAttempt.result;
  if (second.ok) {
    logger.info({ ...logBinding, durationMs: second.durationMs }, 'Telegram sendMessage ok (after retry)');
    return second.message;
  }
  logger.fatal(
    {
      ...logBinding,
      ...second.errorMetadata,
      durationMs: second.durationMs,
      errorCode: second.errorCode,
    },
    'Telegram sendMessage failed after retry',
  );
  throw secondAttempt.cause;
}
