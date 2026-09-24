import type { Bot, Context } from 'grammy';
import type { LlmConfig } from './llm.js';
import { logger } from './logger.js';
import { fetchMaterials, formatMaterials, selectMaterials, type MaterialsConfig } from './materials.js';
import type { MaterialRequestRepository } from './materials.repository.js';
import { RUNTIME_DEFAULTS } from './runtime-defaults.js';

interface InvocationSettings {
  targetChatId: number;
  trackedThreadIds: ReadonlySet<number>;
  adminUserId?: number | null;
  now?: () => Date;
}

export function extractMaterialRequest(ctx: Context, settings: InvocationSettings) {
  const msg = ctx.update.message;
  if (!msg?.text || !msg.from || msg.from.is_bot || msg.sender_chat
    || msg.forward_origin || msg.is_automatic_forward) return null;
  if (msg.chat.type === 'private') {
    if (!settings.adminUserId || msg.from.id !== settings.adminUserId
      || msg.chat.id !== settings.adminUserId) return null;
  } else if (msg.chat.type !== 'supergroup' || msg.chat.id !== settings.targetChatId
    || !msg.is_topic_message || msg.message_thread_id === undefined
    || !settings.trackedThreadIds.has(msg.message_thread_id)) return null;
  const age = (settings.now?.() ?? new Date()).getTime() / 1000 - msg.date;
  if (age > RUNTIME_DEFAULTS.materials.maxMessageAgeSeconds || age < -60) return null;
  const entities = msg.entities ?? [];
  const entityText = (e: typeof entities[number]) => msg.text!.slice(e.offset, e.offset + e.length).toLocaleLowerCase('ru-RU');
  if (entities.some(e => e.type === 'hashtag' && entityText(e) === '#запрос')) return null;
  const offset = msg.text.length - msg.text.trimStart().length;
  const text = msg.text.slice(offset);
  let length = /^незаменимый(?=$|[\s,!:;?.—–-])/iu.exec(text)?.[0].length ?? 0;
  const entity = entities.find(e => e.offset === offset && (
    e.type === 'mention' && entityText(e) === `@${ctx.me.username.toLowerCase()}`
    || e.type === 'hashtag' && entityText(e) === '#помоги'
  ));
  if (entity) length = entity.length;
  if (!length || entities.some(e => ['code', 'pre', 'blockquote', 'expandable_blockquote'].includes(e.type)
    && e.offset < offset + length && e.offset + e.length > offset)) return null;
  return {
    chatId: msg.chat.id, messageId: msg.message_id, authorId: msg.from.id,
    threadId: msg.chat.type === 'private' ? undefined : msg.message_thread_id,
    query: text.slice(length).replace(/^[\s,!:;?.—–-]+/u, '').trim(),
  };
}

export interface MaterialHandlerOptions extends InvocationSettings {
  repository: MaterialRequestRepository;
  source: MaterialsConfig;
  ai: LlmConfig;
  fetchCards?: typeof fetchMaterials;
  select?: typeof selectMaterials;
}

export function registerMaterialHandlers(bot: Bot, options: MaterialHandlerOptions): void {
  bot.on('message:text', async (ctx, next) => {
    const request = extractMaterialRequest(ctx, options);
    if (!request) return next();
    let acknowledgement: number | undefined;
    const send = (text: string) => ctx.api.sendMessage(request.chatId, text, {
      ...(request.threadId === undefined ? {} : { message_thread_id: request.threadId }),
      reply_parameters: { message_id: request.messageId },
      link_preview_options: { is_disabled: true },
    });
    try {
      const allowance = await options.repository.reserve({ ...request, now: options.now?.() ?? new Date() });
      if (allowance === 'duplicate') return;
      if (allowance !== 'reserved') {
        await send(allowance === 'user-limit'
          ? 'Сегодня ты уже использовал все 6 обращений к поиску материалов. Лимит обновится в полночь по Москве.'
          : 'Дневной лимит поиска материалов исчерпан. Он обновится в полночь по Москве.');
        return;
      }
      if (!request.query) {
        await send('Помогу найти материал на платформе. Например: «Незаменимый, как опубликовать своё приложение?»');
        return;
      }
      if (request.query.length > RUNTIME_DEFAULTS.materials.maxQueryCharacters) {
        await send('Опиши тему или задачу короче — до 1500 символов.');
        return;
      }
      // Do not start a paid operation if the acknowledgement may not have arrived.
      acknowledgement = (await send('Ищу подходящие материалы на платформе…')).message_id;
      const cards = await (options.fetchCards ?? fetchMaterials)(options.source);
      const selected = await (options.select ?? selectMaterials)(request.query, cards, options.ai);
      await ctx.api.editMessageText(request.chatId, acknowledgement, formatMaterials(selected, options.source.url), {
        parse_mode: 'HTML', link_preview_options: { is_disabled: true },
      });
      logger.info({ event: 'material-search', matches: selected.length }, 'Material search completed');
    } catch {
      // Provider/Telegram exceptions can contain request bodies or service tokens.
      logger.warn({ event: 'material-search-failed' }, 'Material search failed');
      if (acknowledgement !== undefined) {
        await ctx.api.editMessageText(request.chatId, acknowledgement,
          'Поиск материалов временно недоступен. Попробуй позже.').catch(() => undefined);
      }
    } finally {
      await next();
    }
  });
}
