import { Bot, Context } from 'grammy';
import type { InlineKeyboardMarkup, Message, Update } from 'grammy/types';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runMigrations } from '../db/migrations.js';
import { createTestPool, resetPostgres } from '../test/postgres.js';
import { registerAssistantHandlers } from './handlers.js';
import { PgAssistantRepository } from './repository.js';
import type { AssistantRuntime } from './runtime.js';
import type { AssistantToolInput, AssistantToolResult } from './tools.js';

// Like the repository contract tests, this file uses only TEST_DATABASE_URL.
// Vitest runs files sequentially because resetPostgres resets the test schema.
const pool = createTestPool();
const initialTime = new Date('2026-10-21T09:00:00.000Z');
const chat = { id: -1001, type: 'supergroup' as const, title: 'Synthetic club' };
type TestMessage = Message.TextMessage & { chat: typeof chat; from: NonNullable<Message.TextMessage['from']> };
const threadId = 10;
const ownerId = 101;
const botInfo = { id: 999, is_bot: true, first_name: 'Test bot', username: 'club_bot' } as Context['me'];
const runtimes: AssistantRuntime[] = [];

beforeEach(async () => {
  await resetPostgres(pool);
  await runMigrations(pool);
});
afterEach(async () => {
  await Promise.all(runtimes.splice(0).map(runtime => runtime.stop()));
});
afterAll(async () => { await pool.end(); });

interface TelegramPayload {
  chat_id?: number;
  message_id?: number;
  message_thread_id?: number;
  text?: string;
  parse_mode?: string;
  reply_parameters?: { message_id: number };
  reply_markup?: InlineKeyboardMarkup;
}

async function harness() {
  let currentTime = new Date(initialTime);
  let updateId = 0;
  let sourceId = 0;
  let responseId = 10_000;
  const messages = new Map<number, TestMessage>();
  const calls: Array<{ method: string; payload: TelegramPayload }> = [];
  const bot = new Bot('synthetic-token');
  bot.botInfo = botInfo;
  const repository = new PgAssistantRepository(pool);
  const faq: AssistantToolResult = { action: 'faq', status: 'ok', html: 'Открой «Профиль» и сохрани анкету.', sources: [] };
  const tools = {
    lookupFaq: vi.fn(async (query: string) => query === 'как изменить анкету' ? faq : null),
    run: vi.fn(async (input: AssistantToolInput): Promise<AssistantToolResult> => {
      // Exercise real persisted attempt reservations without an external provider.
      if (input.action === 'people') {
        await input.beforeAttempt?.({ kind: 'embedding', inputBytes: 64, maxOutputTokens: 0 });
      }
      if (input.action !== 'history' && input.action !== 'faq') {
        await input.beforeAttempt?.({ kind: 'chat', inputBytes: 128, maxOutputTokens: 100 });
      }
      if (input.action === 'help' && !input.priorQueries?.length) {
        return { action: 'help', status: 'clarify', html: 'Какой результат нужен?', clarification: 'Какой результат нужен?', sources: [] };
      }
      return { action: input.action, status: 'ok', html: `<b>Результат: ${input.action}</b>`, sources: [] };
    }),
    revalidate: vi.fn(async (_input: AssistantToolInput, result: AssistantToolResult) => result),
  };
  // Replace grammY's transport entirely; never call its previous transformer.
  const transport = vi.fn(async (_previous: unknown, method: string, raw: unknown) => {
    const payload = raw as TelegramPayload;
    calls.push({ method, payload });
    if (method === 'getChatAdministrators') {
      return { ok: true, result: [{ status: 'administrator', user: { id: ownerId, is_bot: false, first_name: 'Owner' } }] };
    }
    if (method === 'answerCallbackQuery') return { ok: true, result: true };
    if (method === 'sendMessage') {
      const message: TestMessage = {
        message_id: ++responseId,
        from: botInfo,
        chat,
        date: Math.floor(+currentTime / 1000),
        is_topic_message: true,
        message_thread_id: payload.message_thread_id,
        text: payload.text!,
        ...(payload.reply_markup ? { reply_markup: payload.reply_markup } : {}),
      };
      messages.set(message.message_id, message);
      return { ok: true, result: message };
    }
    if (method === 'editMessageText') {
      const previous = messages.get(payload.message_id!);
      if (!previous) throw new Error('Attempted to edit an unknown test message');
      const message = { ...previous, text: payload.text!, reply_markup: payload.reply_markup };
      messages.set(message.message_id, message);
      return { ok: true, result: message };
    }
    throw new Error(`Unexpected Telegram method: ${method}`);
  });
  bot.api.config.use(transport as never);
  const runtime = registerAssistantHandlers(bot, {
    targetChatId: chat.id, trackedThreadIds: new Set([threadId]), adminUserId: ownerId,
    repository, tools, now: () => new Date(currentTime),
  });
  runtimes.push(runtime);
  await runtime.prepare();

  async function dispatch(update: Update) {
    await bot.handleUpdate(update);
    await runtime.idle();
  }
  async function send(text: string, options: { userId?: number; replyTo?: Message.TextMessage; command?: boolean } = {}) {
    const message: TestMessage = {
      message_id: ++sourceId, date: Math.floor(+currentTime / 1000), chat,
      from: { id: options.userId ?? ownerId, is_bot: false, first_name: 'Synthetic member' },
      is_topic_message: true, message_thread_id: threadId, text,
      ...(options.replyTo ? { reply_to_message: { ...options.replyTo, reply_to_message: undefined } } : {}),
      ...(options.command ? { entities: [{ type: 'bot_command' as const, offset: 0, length: text.split(' ')[0]!.length }] } : {}),
    };
    const update: Update = { update_id: ++updateId, message };
    await dispatch(update);
    return update;
  }
  async function callback(message: Message.TextMessage, token: string, userId = ownerId) {
    await dispatch({ update_id: ++updateId, callback_query: {
      id: `callback-${updateId}`, from: { id: userId, is_bot: false, first_name: 'Synthetic member' },
      chat_instance: 'synthetic-chat', message, data: token,
    } });
  }
  function button(message: Message.TextMessage, label: string) {
    const found = message.reply_markup?.inline_keyboard.flat().find(item => item.text === label);
    if (!found || !('callback_data' in found)) throw new Error(`Missing callback button: ${label}`);
    return found.callback_data;
  }
  function latestResponse() {
    const message = [...messages.values()].at(-1);
    if (!message) throw new Error('No Telegram response');
    return message;
  }
  return {
    bot, repository, tools, runtime, calls, dispatch, send, callback, button, latestResponse,
    advance: (milliseconds: number) => { currentTime = new Date(+currentTime + milliseconds); },
    now: () => new Date(currentTime),
  };
}

async function requests() {
  return (await pool.query(`SELECT action,charged,state,feedback,session_id,response_message_id,created_at
    FROM assistant_requests ORDER BY ordinal`)).rows;
}
async function chargedActions() {
  return (await pool.query('SELECT count(*)::integer AS count FROM material_requests')).rows[0]!.count as number;
}

describe('assistant scenarios with real persistence and Telegram middleware', () => {
  it.each([
    ['materials', 'найди материал по публикации приложения', 1],
    ['people', 'найди человека по автоматизации', 2],
    ['history', 'где здесь обсуждали n8n', 0],
    ['help', 'помоги разобраться с автоматизацией', 1],
  ] as const)('delivers %s by editing the persisted acknowledgement', async (action, query, attempts) => {
    const h = await harness();
    const update = await h.send(`Незаменимый, ${query}`);
    const response = h.latestResponse();
    expect(h.tools.run).toHaveBeenCalledOnce();
    expect(h.tools.run).toHaveBeenCalledWith(expect.objectContaining({ action, query, ownerId: String(ownerId), chatId: chat.id, threadId }));
    expect(h.calls.map(call => call.method)).toEqual(['sendMessage', 'editMessageText']);
    expect(h.calls[0]!.payload.reply_parameters).toEqual({ message_id: update.message!.message_id });
    expect(h.calls[1]!.payload).toMatchObject({ message_id: response.message_id, parse_mode: 'HTML' });
    expect(h.button(response, '👍 Помогло')).toMatch(/^a:[\w-]+$/);
    expect(h.button(response, '👎 Не помогло')).toMatch(/^a:[\w-]+$/);
    const rows = await requests();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ action, charged: true, state: 'delivered', response_message_id: String(response.message_id) });
    expect(await chargedActions()).toBe(1);
    expect((await pool.query('SELECT count(*)::integer AS count FROM assistant_ai_attempts')).rows[0]!.count).toBe(attempts);
    // Redelivering the same Telegram update must not charge or publish again.
    await h.dispatch(update);
    expect(h.tools.run).toHaveBeenCalledOnce();
    expect(h.calls).toHaveLength(2);
    if (action === 'help') {
      await h.send('Хочу автоматически собирать заявки', { replyTo: response });
      expect(h.tools.run).toHaveBeenLastCalledWith(expect.objectContaining({
        action: 'help', originalQuery: query,
        priorQueries: expect.arrayContaining(['Вопрос помощника: Какой результат нужен?']),
      }));
      expect(await chargedActions()).toBe(2);
    }
  });

  it('answers exact FAQ for free and publishes only feedback buttons', async () => {
    const h = await harness();
    await h.send('Незаменимый, как изменить анкету');
    const response = h.latestResponse();
    expect(response.text).toContain('Профиль');
    expect(response.reply_markup?.inline_keyboard.flat().map(button => button.text)).toEqual(['👍 Помогло', '👎 Не помогло']);
    expect(h.tools.run).not.toHaveBeenCalled();
    expect(await chargedActions()).toBe(0);
    expect(await requests()).toEqual([expect.objectContaining({ action: 'faq', charged: false, state: 'delivered' })]);
    expect((await pool.query('SELECT count(*)::integer AS count FROM assistant_ai_attempts')).rows[0]!.count).toBe(0);
  });

  it('accepts an immediate empty-menu choice for free, then charges owned follow-ups', async () => {
    const h = await harness();
    await h.send('Незаменимый');
    const menu = h.latestResponse();
    const choice = h.button(menu, '👤 Человек');
    const initialExpiry = (await pool.query('SELECT expires_at FROM assistant_sessions')).rows[0]!.expires_at;
    await h.callback(menu, choice); // Same clock instant: a menu choice is not a new free invocation.
    const prompt = h.latestResponse();
    expect(prompt.message_id).not.toBe(menu.message_id);
    expect(prompt.text).toContain('Опиши задачу');
    expect(h.tools.run).not.toHaveBeenCalled();
    expect(await chargedActions()).toBe(0);
    expect((await requests()).map(row => [row.action, row.charged, row.state])).toEqual([
      ['menu', false, 'delivered'], ['people', false, 'delivered'],
    ]);
    expect(h.calls.slice(2).map(call => call.method)).toEqual(['answerCallbackQuery', 'sendMessage', 'editMessageText']);
    // Sibling buttons from the old menu are consumed together with the selected choice.
    await h.callback(menu, h.button(menu, '📚 Материалы'));
    expect(await requests()).toHaveLength(2);

    const task = 'Нужна автоматизация сбора заявок';
    await h.send(task, { replyTo: prompt });
    const result = h.latestResponse();
    expect(h.tools.run).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'people', query: task }));
    expect(await chargedActions()).toBe(1);
    // A foreign user and a reply to the superseded menu cannot take over this session.
    await h.send('Помоги и мне', { replyTo: result, userId: 102 });
    await h.send('Ещё одна задача', { replyTo: menu });
    expect(h.tools.run).toHaveBeenCalledOnce();
    h.advance(60_000);
    await h.send('А с Docker?', { replyTo: result });
    expect(h.tools.run).toHaveBeenLastCalledWith(expect.objectContaining({ action: 'people', query: 'А с Docker?', priorQueries: expect.arrayContaining([task]) }));
    expect(await chargedActions()).toBe(2);
    const sessions = (await pool.query('SELECT charged_steps,expires_at FROM assistant_sessions')).rows;
    expect(sessions).toEqual([{ charged_steps: 2, expires_at: initialExpiry }]);
    expect(new Set((await requests()).map(row => row.session_id)).size).toBe(1);
  });

  it('waits five minutes for an opt-in report offer and only computes after its author clicks', async () => {
    const h = await harness();
    const report = 'Итоги недели: собрал приложение, нужна помощь с публикацией.';
    await h.send(report, { userId: 102 });
    expect((await pool.query('SELECT count(*)::integer AS count FROM assistant_offers')).rows[0]!.count).toBe(0);
    expect(h.tools.lookupFaq).not.toHaveBeenCalled();
    expect(h.calls).toEqual([]);
    await h.send('/assistant_mode pilot', { command: true });
    expect(await h.repository.getMode(chat.id, threadId)).toBe('pilot');
    await h.send(report, { userId: 102 });
    h.advance(299_999);
    await h.runtime.tick();
    expect(await requests()).toEqual([]);
    h.advance(1);
    await h.runtime.tick();
    await h.runtime.idle();
    const offer = h.latestResponse();
    expect(offer.text).toContain('Могу поискать материал');
    expect(offer.reply_markup?.inline_keyboard.flat().map(button => button.text)).toEqual(['📚 Материал', '👤 Человек', 'Не предлагать']);
    expect(h.tools.run).not.toHaveBeenCalled();
    expect(await chargedActions()).toBe(0);
    await h.callback(offer, h.button(offer, '📚 Материал'), 103);
    expect(h.tools.run).not.toHaveBeenCalled();
    await h.callback(offer, h.button(offer, '📚 Материал'), 102);
    expect(h.tools.run).toHaveBeenCalledWith(expect.objectContaining({ action: 'materials', query: report, ownerId: '102' }));
    expect(await chargedActions()).toBe(1);
    expect((await requests()).map(row => [row.action, row.charged, row.state])).toEqual([
      ['offer', false, 'delivered'], ['materials', true, 'delivered'],
    ]);
    await h.send(report, { userId: 103 });
    h.advance(300_000);
    await h.runtime.tick();
    await h.runtime.idle();
    expect((await requests()).filter(row => row.action === 'offer')).toHaveLength(1);
  });

  it('acknowledges forged feedback, stores only the owner vote and never charges feedback', async () => {
    const h = await harness();
    await h.send('Незаменимый, найди материал по публикации');
    const result = h.latestResponse();
    const helpful = h.button(result, '👍 Помогло');
    await h.callback(result, helpful, 102);
    await h.callback(result, 'a:forged');
    expect((await requests())[0]!.feedback).toBeNull();
    await h.callback(result, helpful);
    await h.callback(result, h.button(result, '👎 Не помогло'));
    expect((await requests())[0]!.feedback).toBe('helpful');
    expect(await requests()).toHaveLength(1);
    expect(await chargedActions()).toBe(1);
    expect(h.tools.run).toHaveBeenCalledOnce();
    expect(h.calls.filter(call => call.method === 'answerCallbackQuery')).toHaveLength(4);
  });
});
