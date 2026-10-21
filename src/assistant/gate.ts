import type { Context } from 'grammy';
import { RUNTIME_DEFAULTS } from '../runtime-defaults.js';
export type RoutedAction = 'materials' | 'people' | 'history' | 'help' | 'faq' | 'menu';
export interface InvocationSettings {
    targetChatId: number;
    trackedThreadIds: ReadonlySet<number>;
    adminUserId: number | null;
    now?: () => Date;
}
export interface AssistantMessage {
    scope: {
        chatId: number;
        threadId: number | null;
        userId: number;
    };
    messageId: number;
    query: string;
    ownText: string;
    invoked: boolean;
    replyToMessageId: number | null;
    replyToBot: boolean;
    mentionsPerson: boolean;
    createdAt: Date;
}
/** Inspect only the new message. Database ownership checks are required for replies. */
export function extractAssistantMessage(ctx: Context, settings: InvocationSettings): AssistantMessage | null {
    const m = ctx.update.message;
    if (!m?.text || !m.from || m.from.is_bot || m.sender_chat || m.forward_origin || m.is_automatic_forward)
        return null;
    const privateChat = m.chat.type === 'private';
    if (privateChat) {
        if (!settings.adminUserId || m.from.id !== settings.adminUserId || m.chat.id !== settings.adminUserId)
            return null;
    }
    else if (m.chat.type !== 'supergroup' || m.chat.id !== settings.targetChatId || !m.is_topic_message || m.message_thread_id === undefined || !settings.trackedThreadIds.has(m.message_thread_id))
        return null;
    const now = settings.now?.() ?? new Date();
    const age = now.getTime() / 1000 - m.date;
    if (age > RUNTIME_DEFAULTS.materials.maxMessageAgeSeconds || age < -60)
        return null;
    const entities = m.entities ?? [];
    const entityText = (e: typeof entities[number]) => m.text!.slice(e.offset, e.offset + e.length).toLocaleLowerCase('ru-RU');
    if (entities.some(e => e.type === 'hashtag' && entityText(e) === '#запрос'))
        return null;
    const offset = m.text.length - m.text.trimStart().length;
    const text = m.text.slice(offset);
    let length = /^незаменимый(?=$|[\s,!:;?.—–-])/iu.exec(text)?.[0].length ?? 0;
    const trigger = entities.find(e => e.offset === offset && (e.type === 'mention' && entityText(e) === `@${ctx.me.username.toLowerCase()}` || e.type === 'hashtag' && entityText(e) === '#помоги'));
    if (trigger)
        length = trigger.length;
    const quoted = entities.filter(e => ['code', 'pre', 'blockquote', 'expandable_blockquote'].includes(e.type));
    if (quoted.some(e => e.offset < offset + length && e.offset + e.length > offset))
        length = 0;
    let ownText = m.text;
    for (const e of [...quoted].sort((a, b) => b.offset - a.offset))
        ownText = ownText.slice(0, e.offset) + ' '.repeat(e.length) + ownText.slice(e.offset + e.length);
    return {
        scope: { chatId: m.chat.id, threadId: privateChat ? null : m.message_thread_id!, userId: m.from.id },
        messageId: m.message_id, query: length ? text.slice(length).replace(/^[\s,!:;?.—–-]+/u, '').trim() : text.trim(),
        ownText, invoked: length > 0, replyToMessageId: m.reply_to_message?.message_id ?? null,
        replyToBot: m.reply_to_message?.from?.id === ctx.me.id,
        mentionsPerson: entities.some(e => e.type === 'text_mention' || e.type === 'mention' && entityText(e) !== `@${ctx.me.username.toLowerCase()}`),
        createdAt: new Date(m.date * 1000),
    };
}
export function isMenuRequest(query: string): boolean {
    return /^(?:что ты умеешь|что ты можешь|чем ты можешь помочь|меню)?[\s?!.,]*$/iu.test(query.trim());
}
export function routeAssistantQuery(query: string): RoutedAction {
    const text = query.trim().toLocaleLowerCase('ru-RU');
    if (isMenuRequest(text))
        return 'menu';
    const candidates: RoutedAction[] = [];
    if (/кто\s+(?:(?:у нас\s+)?в\s+клубе|разбирается|знаком|может\s+помочь)|най(?:ди|ти)\s+(?:мне\s+)?(?:человек|участник|специалист|эксперт)|ищу\s+(?:человек|участник|специалист|эксперт)|нужен\s+(?:человек|участник|специалист|эксперт)/u.test(text))
        candidates.push('people');
    if (/обсужда(?:л|ли|лось|ли\s+здесь)|обсуждени|в\s+переписке|в\s+чате\s+писал/u.test(text))
        candidates.push('history');
    if (/помоги\s+разобраться|разбери\s+(?:мою\s+)?задачу|не\s+понимаю.{0,35}с\s+чего\s+начать/u.test(text))
        candidates.push('help');
    if (/правила\s+клуба|как\s+(?:заполнить|изменить)\s+анкету|как\s+(?:войти|попасть)\s+на\s+платформу|справка\s+(?:по|о)\s+клуб/u.test(text))
        candidates.push('faq');
    if (/(?:найди|найти|ищу).{0,35}(?:материал|урок|инструкци)|где\s+(?:урок|запись)/u.test(text))
        candidates.push('materials');
    return candidates.length > 1 ? 'menu' : candidates[0] ?? 'materials';
}
export function isConversationClose(query: string): boolean {
    return /^(?:спасибо(?:\s+большое)?|благодарю|понятно|всё понятно|все понятно|закрыть|стоп|отмена)[\s.!👍🙏]*$/iu.test(query.trim());
}
export function isWeeklyHelpRequest(text: string): boolean {
    const value = text.toLocaleLowerCase('ru-RU');
    if (value.length < 25 || value.length > 4000)
        return false;
    if (/помощь\s+не\s+(?:нужна|требуется)|не\s+нужна\s+помощь|справ(?:ился|илась|люсь)\s+сам|публикуйте\s+(?:цели|итоги)|напишите\s+(?:цели|итоги)/u.test(value))
        return false;
    return /итоги\s+(?:этой\s+)?недели|цели\s+на\s+(?:эту\s+)?неделю|#(?:итоги(?:недели)?|целинедели|отч[её]т)/u.test(value)
        && /нужна\s+помощь|нужен\s+совет|помогите|подскажите|прошу\s+(?:помощи|совета)/u.test(value)
        && /(?:^|\s)(?:я|мне|мой|моя|хочу|планирую|сделал[аи]?|собрал[аи]?|застрял[аи]?|начал[аи]?)(?=\s|[,:.!?])/u.test(value);
}
