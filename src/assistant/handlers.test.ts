import { Bot, Context } from 'grammy';
import type { Update } from 'grammy/types';
import { describe, expect, it, vi } from 'vitest';
import type { AssistantDelivery, AssistantRepository, AssistantRequest, AssistantResult } from './repository.js';
import type { AssistantToolResult, AssistantTools } from './tools.js';
import { registerAssistantHandlers } from './handlers.js';
const now = new Date('2026-10-21T12:00:00Z');
const info = { id: 999, is_bot: true, first_name: 'Bot', username: 'club_bot' } as Context['me'];
const settings = { targetChatId: -1001, trackedThreadIds: new Set([10]), adminUserId: 101, now: () => now };
const scope = { chatId: -1001, threadId: 10, userId: 101 };
function message(text = 'Незаменимый, найди человека по автоматизации'): Update { return { update_id: 1, message: { message_id: 5, date: +now / 1000, from: { id: 101, is_bot: false, first_name: 'Member' }, chat: { id: -1001, type: 'supergroup', title: 'Club' }, is_topic_message: true, message_thread_id: 10, text } }; }
function request(action: AssistantRequest['action'] = 'people'): AssistantRequest { return { id: 'r1', sessionId: 's1', scope, query: 'найди человека по автоматизации', originalQuery: 'найди человека по автоматизации', priorQueries: [], sourceMessageId: 5, action, charged: true, responseMessageId: null, sessionStartedAt: now, steps: 1 }; }
const toolResult: AssistantToolResult = { action: 'people', status: 'ok', html: 'Нашёл участника', sources: [] };
function harness() {
    const bot = new Bot('test');
    bot.botInfo = info;
    let current = request();
    let saved: AssistantResult | null = null;
    const repo = {
        getMode: vi.fn().mockResolvedValue(null), isRequestActive: vi.fn().mockResolvedValue(true), setMode: vi.fn(), setOptOut: vi.fn(), allowNotice: vi.fn().mockResolvedValue(true), closeSession: vi.fn().mockResolvedValue(true),
        admitMessage: vi.fn(async (input) => { current = { ...request(input.action), ...{ scope: input.scope, query: input.query, originalQuery: input.query, charged: input.charged } }; return { status: 'accepted', request: current }; }),
        lookupContinuation: vi.fn().mockResolvedValue(null), admitCallback: vi.fn().mockResolvedValue({ status: 'forbidden' }),
        bindResponse: vi.fn(async (_id, mid) => { current.responseMessageId = mid; return true; }),
        saveResult: vi.fn(async (_id, result) => { saved = result; return true; }),
        claimDelivery: vi.fn(async () => { if (!saved)
            return null; const result = saved; saved = null; return { request: current, html: result.html, payload: result.payload, buttons: [], leaseToken: 'lease' } satisfies AssistantDelivery; }),
        finishDelivery: vi.fn().mockResolvedValue(true), retryDelivery: vi.fn().mockResolvedValue(true), failRequest: vi.fn(), interruptProcessing: vi.fn(), reserveAttempt: vi.fn().mockResolvedValue(true),
        queueOffer: vi.fn().mockResolvedValue(true), cancelOffer: vi.fn(), cancelSource: vi.fn(), claimDueOffers: vi.fn().mockResolvedValue([]), cleanup: vi.fn(),
    };
    const tools = { run: vi.fn().mockResolvedValue(toolResult), lookupFaq: vi.fn().mockResolvedValue(null), revalidate: vi.fn(async (_input, result) => result) };
    const api = vi.fn(async (_prev, method, payload) => ({ ok: true, result: method === 'sendMessage' ? { message_id: 8, chat: { id: payload.chat_id, type: 'supergroup' }, date: 1, text: payload.text } : method === 'getChatAdministrators' ? [{ status: 'administrator', user: { id: 101, is_bot: false, first_name: 'Owner' } }] : true }));
    bot.api.config.use(api as never);
    const runtime = registerAssistantHandlers(bot, { ...settings, repository: repo as unknown as AssistantRepository, tools: tools as AssistantTools });
    const next = vi.fn();
    bot.use(next);
    return { bot, repo, tools, api, runtime, next };
}
describe('assistant Telegram scenarios', () => {
    it('routes people to existing bounded tools and persists feedback buttons before editing', async () => {
        const h = harness();
        await h.bot.handleUpdate(message());
        await h.runtime.idle();
        expect(h.tools.run).toHaveBeenCalledWith(expect.objectContaining({ action: 'people', ownerId: '101', query: 'найди человека по автоматизации', beforeAttempt: expect.any(Function) }));
        expect(h.repo.saveResult).toHaveBeenCalledWith('r1', expect.objectContaining({ buttons: expect.arrayContaining([expect.objectContaining({ action: 'feedback-helpful' }), expect.objectContaining({ action: 'feedback-unhelpful' })]) }), now);
        expect(h.api.mock.calls.map(c => c[1])).toEqual(['sendMessage', 'editMessageText']);
        expect(h.next).toHaveBeenCalled();
        await h.runtime.stop();
    });
    it('answers exact FAQ without a charged action or model call', async () => {
        const h = harness();
        h.tools.lookupFaq.mockResolvedValue({ ...toolResult, action: 'faq', html: 'Открой профиль' });
        await h.bot.handleUpdate(message('Незаменимый, как заполнить анкету?'));
        await h.runtime.idle();
        expect(h.repo.admitMessage).toHaveBeenCalledWith(expect.objectContaining({ action: 'faq', charged: false }));
        expect(h.tools.run).not.toHaveBeenCalled();
        expect(h.repo.saveResult.mock.calls[0]![1].html).toBe('Открой профиль');
        await h.runtime.stop();
    });
    it('does not call sources or AI for ordinary messages; report initiative is free and opt-in', async () => {
        const h = harness();
        await h.bot.handleUpdate(message('Как опубликовать приложение?'));
        expect(h.tools.lookupFaq).not.toHaveBeenCalled();
        expect(h.repo.admitMessage).not.toHaveBeenCalled();
        const report = message('Итоги недели: собрал приложение, нужна помощь с публикацией.');
        await h.bot.handleUpdate(report);
        expect(h.repo.queueOffer).not.toHaveBeenCalled();
        h.repo.getMode.mockResolvedValue('pilot');
        await h.bot.handleUpdate(report);
        expect(h.repo.queueOffer).toHaveBeenCalledTimes(1);
        expect(h.tools.run).not.toHaveBeenCalled();
        expect(h.api).not.toHaveBeenCalled();
        await h.runtime.stop();
    });
    it('uses only owned latest reply context and closes thanks for free', async () => {
        const h = harness();
        const u = message('А без Vercel?');
        u.message!.reply_to_message = { ...message().message!, message_id: 8, from: info, reply_to_message: undefined };
        await h.bot.handleUpdate(u);
        expect(h.repo.admitMessage).not.toHaveBeenCalled();
        h.repo.lookupContinuation.mockResolvedValue({ ...request('materials'), responseMessageId: 8, originalQuery: 'как опубликовать приложение' });
        await h.bot.handleUpdate(u);
        await h.runtime.idle();
        expect(h.repo.admitMessage).toHaveBeenCalledWith(expect.objectContaining({ replyToMessageId: 8, action: 'materials' }));
        u.message!.text = 'Спасибо!';
        await h.bot.handleUpdate(u);
        expect(h.repo.closeSession).toHaveBeenCalledWith(scope, 8, now);
        expect(h.tools.run).toHaveBeenCalledTimes(1);
        await h.runtime.stop();
    });
    it('acknowledges forged callbacks without running work and keeps legacy requests untouched', async () => {
        const h = harness();
        const u = message('Незаменимый #запрос нужен человек');
        u.message!.entities = [{ type: 'hashtag', offset: 12, length: 7 }];
        await h.bot.handleUpdate(u);
        expect(h.repo.admitMessage).not.toHaveBeenCalled();
        await h.bot.handleUpdate({ update_id: 2, callback_query: { id: 'cb', from: { id: 102, is_bot: false, first_name: 'Other' }, chat_instance: 'x', data: 'a:opaque', message: { ...message().message!, message_id: 8, from: info } } });
        expect(h.api.mock.calls[0]![1]).toBe('answerCallbackQuery');
        expect(h.tools.run).not.toHaveBeenCalled();
        await h.runtime.stop();
    });
    it('restricts private testing and supports administrator pilot mode only in target topics', async () => {
        const h = harness();
        const u = message();
        u.message!.chat = { id: 102, type: 'private', first_name: 'Other' };
        u.message!.from!.id = 102;
        await h.bot.handleUpdate(u);
        expect(h.tools.lookupFaq).not.toHaveBeenCalled();
        const command = message('/assistant_mode pilot');
        command.message!.entities = [{ type: 'bot_command', offset: 0, length: 15 }];
        await h.bot.handleUpdate(command);
        expect(h.repo.setMode).toHaveBeenCalledWith(-1001, 10, 'pilot', now);
        await h.runtime.stop();
    });
    it('applies administrator kill switch and personal opt-out even when confirmations are rate limited', async () => {
        const h = harness();
        h.repo.allowNotice.mockResolvedValue(false);
        for (const [text, length] of [['/assistant_mode off', 15], ['/assistant_hints off', 16]] as const) {
            const u = message(text);
            u.message!.entities = [{ type: 'bot_command', offset: 0, length }];
            await h.bot.handleUpdate(u);
        }
        expect(h.repo.setMode).toHaveBeenCalledWith(-1001, 10, 'off', now);
        expect(h.repo.setOptOut).toHaveBeenCalledWith(-1001, 101, true, now);
        expect(h.api.mock.calls.filter(c => c[1] === 'sendMessage')).toHaveLength(0);
        await h.runtime.stop();
    });
    it('invalidates edited tasks including owner private tests without starting another computation', async () => {
        const h = harness();
        const edited = { ...message().message!, edit_date: +now / 1000 };
        await h.bot.handleUpdate({ update_id: 2, edited_message: edited });
        expect(h.repo.cancelSource).toHaveBeenCalledWith(-1001, 5, now);
        edited.chat = { id: 101, type: 'private', first_name: 'Owner' };
        await h.bot.handleUpdate({ update_id: 3, edited_message: edited });
        expect(h.repo.cancelSource).toHaveBeenCalledWith(101, 5, now);
        expect(h.tools.run).not.toHaveBeenCalled();
        await h.runtime.stop();
    });
    it.each([
        ['Незаменимый, где это обсуждали про хостинг?', 'history'],
        ['Незаменимый, помоги разобраться с задачей: сделать приложение', 'help'],
    ] as const)('routes %s to %s', async (text, action) => {
        const h = harness();
        await h.bot.handleUpdate(message(text));
        await h.runtime.idle();
        expect(h.tools.run).toHaveBeenCalledWith(expect.objectContaining({ action }));
        await h.runtime.stop();
    });
});
