import { Bot, Context } from 'grammy';
import type { Update } from 'grammy/types';
import { describe, expect, it } from 'vitest';
import { extractAssistantMessage, routeAssistantQuery, isWeeklyHelpRequest, isConversationClose } from './gate.js';
const now = new Date('2026-10-21T12:00:00Z');
const settings = { targetChatId: -1001, trackedThreadIds: new Set([10]), adminUserId: 101, now: () => now };
const bot = new Bot('test');
bot.botInfo = { id: 999, is_bot: true, first_name: 'Bot', username: 'club_bot' } as Context['me'];
function message(text: string): Update {
    return { update_id: 1, message: { message_id: 5, date: now.getTime() / 1000, chat: { id: -1001, type: 'supergroup', title: 'Club' }, from: { id: 101, is_bot: false, first_name: 'Member' }, message_thread_id: 10, is_topic_message: true, text } };
}
const extract = (u: Update) => extractAssistantMessage(new Context(u, bot.api, bot.botInfo!), settings);
describe('assistant deterministic gate', () => {
    it('distinguishes invocation, owned-reply candidate and ordinary conversation without calling AI', () => {
        expect(extract(message('Незаменимый, кто в клубе знает n8n?'))).toMatchObject({ query: 'кто в клубе знает n8n?', invoked: true, scope: { chatId: -1001, threadId: 10, userId: 101 } });
        expect(extract(message('Обсуждаем незаменимого участника'))).toMatchObject({ invoked: false, replyToMessageId: null });
        const u = message('А без Vercel?');
        u.message!.reply_to_message = { ...message('Ответ').message!, message_id: 8, from: bot.botInfo, reply_to_message: undefined };
        expect(extract(u)).toMatchObject({ invoked: false, replyToMessageId: 8, replyToBot: true, query: 'А без Vercel?' });
    });
    it('respects exact entities, legacy precedence, quoting, allowed topics and owner-only private mode', () => {
        const mention = message('@club_bot помоги');
        mention.message!.entities = [{ type: 'mention', offset: 0, length: 9 }];
        expect(extract(mention)?.invoked).toBe(true);
        const legacy = message('Незаменимый #запрос нужен человек');
        legacy.message!.entities = [{ type: 'hashtag', offset: 12, length: 7 }];
        expect(extract(legacy)).toBeNull();
        const quote = message('Незаменимый помоги');
        quote.message!.entities = [{ type: 'blockquote', offset: 0, length: 21 }];
        expect(extract(quote)?.invoked).toBe(false);
        const other = message('Незаменимый помоги');
        other.message!.message_thread_id = 11;
        expect(extract(other)).toBeNull();
        const dm = message('Незаменимый помоги');
        dm.message!.chat = { id: 101, type: 'private', first_name: 'Owner' };
        expect(extract(dm)?.scope.threadId).toBeNull();
        dm.message!.from!.id = 102;
        expect(extract(dm)).toBeNull();
        for (const mutate of [(u: Update) => { u.message!.from!.is_bot = true; }, (u: Update) => { u.message!.date -= 301; }, (u: Update) => { u.message!.forward_origin = { type: 'hidden_user', date: 1, sender_user_name: 'X' }; }, (u: Update) => { u.edited_message = { ...u.message!, edit_date: 1 }; delete u.message; }]) {
            const u = message('Незаменимый помоги');
            mutate(u);
            expect(extract(u)).toBeNull();
        }
    });
});
describe('assistant intent routing', () => {
    it.each([
        ['кто в клубе поможет с оплатой?', 'people'], ['найди специалиста по продажам', 'people'],
        ['кто разбирается в n8n?', 'people'], ['кто может помочь с автоматизацией?', 'people'],
        ['что ты умеешь?', 'menu'],
        ['как опубликовать приложение?', 'materials'], ['где здесь обсуждали n8n?', 'history'],
        ['помоги разобраться, с чего начать автоматизацию', 'help'], ['правила клуба', 'faq'],
        ['найди человека и материал по оплате', 'menu'], ['', 'menu'],
    ])('%s → %s', (query, action) => expect(routeAssistantQuery(query)).toBe(action));
    it('closes thanks without paid work', () => { expect(isConversationClose('Спасибо!')).toBe(true); expect(isConversationClose('Спасибо, а что дальше?')).toBe(false); });
});
describe('conservative report initiative', () => {
    it('requires weekly report AND explicit help request, not just a blocker', () => {
        expect(isWeeklyHelpRequest('Итоги недели: собрал приложение, нужна помощь с публикацией.')).toBe(true);
        for (const text of ['Ребят, нужна помощь с публикацией', 'Итоги недели: собрал приложение, застрял с публикацией', 'Итоги недели: помощь не требуется, буду рад обратной связи', 'Публикуйте итоги недели, если нужна помощь — напишите', 'Цели на неделю: помогу вам с публикацией'])
            expect(isWeeklyHelpRequest(text)).toBe(false);
    });
});
