import type { Bot, Context } from 'grammy';
import { logger } from '../logger.js';
import { RUNTIME_DEFAULTS } from '../runtime-defaults.js';
import { extractAssistantMessage, isConversationClose, isMenuRequest, isWeeklyHelpRequest, routeAssistantQuery, type InvocationSettings } from './gate.js';
import type { AssistantAdmission, AssistantRepository, AssistantScope } from './repository.js';
import type { AssistantTools } from './tools.js';
import { AssistantRuntime } from './runtime.js';
export interface AssistantHandlerOptions extends InvocationSettings {
    repository: AssistantRepository;
    tools: AssistantTools;
}
const limitText: Record<string, string> = {
    'user-limit': 'Сегодня уже использованы все 6 обращений. Лимит обновится в полночь по Москве.',
    'chat-limit': 'Сегодня помощник уже выполнил 40 обращений в этом чате. Лимит обновится в полночь по Москве.',
    'session-limit': 'В этом диалоге уже три действия. Для новой задачи начни сообщение с «Незаменимый».',
    'busy': 'Предыдущий запрос ещё обрабатывается. Дождись ответа.',
    'expired': 'Время этого диалога истекло. Начни новое обращение с «Незаменимый».',
};
export function registerAssistantHandlers(bot: Bot, options: AssistantHandlerOptions): AssistantRuntime {
    const now = options.now ?? (() => new Date());
    const repo = options.repository;
    const runtime = new AssistantRuntime({ api: bot.api, repository: repo, tools: options.tools, botUserId: () => bot.botInfo.id, now });
    function groupScope(ctx: Context): AssistantScope | null {
        const m = ctx.msg;
        if (!m || !ctx.from || ctx.from.is_bot || m.sender_chat || ctx.chat?.type !== 'supergroup'
            || ctx.chat.id !== options.targetChatId || !m.is_topic_message || m.message_thread_id === undefined
            || !options.trackedThreadIds.has(m.message_thread_id))
            return null;
        return { chatId: ctx.chat.id, threadId: m.message_thread_id, userId: ctx.from.id };
    }
    function callbackScope(ctx: Context): AssistantScope | null {
        const message = ctx.callbackQuery?.message;
        if (!message || !ctx.from || ctx.from.is_bot)
            return null;
        if (message.chat.type === 'private')
            return options.adminUserId === ctx.from.id && message.chat.id === ctx.from.id
                ? { chatId: message.chat.id, threadId: null, userId: ctx.from.id } : null;
        if (message.chat.type !== 'supergroup' || message.chat.id !== options.targetChatId
            || !('message_thread_id' in message) || typeof message.message_thread_id !== 'number'
            || !options.trackedThreadIds.has(message.message_thread_id))
            return null;
        return { chatId: message.chat.id, threadId: message.message_thread_id, userId: ctx.from.id };
    }
    async function notice(scope: AssistantScope, messageId: number, text: string): Promise<void> {
        if (!await repo.allowNotice(scope, now()))
            return;
        await bot.api.sendMessage(scope.chatId, text, {
            ...(scope.threadId === null ? {} : { message_thread_id: scope.threadId }), reply_parameters: { message_id: messageId },
        });
    }
    async function denied(admission: AssistantAdmission, scope: AssistantScope, messageId: number): Promise<void> {
        const text = limitText[admission.status];
        if (text)
            await notice(scope, messageId, text);
    }
    const logError = (event: string, error: unknown) => logger.warn({ event, errorClass: error instanceof Error ? error.name : 'unknown' }, 'Assistant handler failed');
    bot.command('assistant_mode', async (ctx) => {
        const scope = groupScope(ctx);
        if (!scope)
            return;
        try {
            const admins = await ctx.api.getChatAdministrators(options.targetChatId);
            if (!admins.some(admin => admin.user.id === scope.userId)) {
                await notice(scope, ctx.msg!.message_id, 'Режим помощника меняет администратор клуба.');
                return;
            }
            const mode = ctx.match.trim();
            if (!['off', 'invoked', 'pilot'].includes(mode)) {
                await notice(scope, ctx.msg!.message_id, 'Использование: /assistant_mode invoked — обращения; pilot — обращения и редкие подсказки; off — выключить в этом топике.');
                return;
            }
            await repo.setMode(scope.chatId, scope.threadId, mode as 'off' | 'invoked' | 'pilot', now());
            await notice(scope, ctx.msg!.message_id, mode === 'off' ? 'Помощник выключен в этом топике.' : mode === 'pilot'
                ? 'Включены обращения и редкие подсказки под недельными отчётами: максимум одна в день на клуб.'
                : 'Включены обращения к помощнику. Инициативные подсказки выключены.');
        }
        catch (error) {
            logError('assistant-mode-failed', error);
        }
    });
    bot.command('assistant_hints', async (ctx) => {
        const scope = groupScope(ctx);
        if (!scope)
            return;
        try {
            if (ctx.match.trim() !== 'on' && ctx.match.trim() !== 'off') {
                await notice(scope, ctx.msg!.message_id, 'Использование: /assistant_hints on или /assistant_hints off. Настройка действует только для тебя.');
                return;
            }
            const off = ctx.match.trim() === 'off';
            await repo.setOptOut(scope.chatId, scope.userId, off, now());
            await notice(scope, ctx.msg!.message_id, off ? 'Больше не буду предлагать помощь под твоими отчётами.' : 'Предложения помощи под твоими отчётами снова разрешены в топиках с режимом pilot.');
        }
        catch (error) {
            logError('assistant-preference-failed', error);
        }
    });
    bot.on(['edited_message:text', 'edited_message:caption'], async (ctx, next) => {
        const scope = groupScope(ctx) ?? (ctx.chat?.type === 'private' && ctx.from?.id === options.adminUserId && ctx.chat.id === ctx.from.id
            ? { chatId: ctx.chat.id, threadId: null, userId: ctx.from.id } : null);
        if (scope)
            try {
                await repo.cancelSource(scope.chatId, ctx.msg!.message_id, now());
            }
            catch (error) {
                logError('assistant-edit-failed', error);
            }
        await next();
    });
    bot.on('callback_query:data', async (ctx, next) => {
        const token = ctx.callbackQuery.data;
        if (!token.startsWith('a:')) {
            await next();
            return;
        }
        try {
            // Telegram's spinner must stop before database or provider work.
            await ctx.answerCallbackQuery();
            const scope = callbackScope(ctx);
            if (!scope)
                return;
            const admission = await repo.admitCallback({ scope, messageId: ctx.callbackQuery.message!.message_id, token, now: now() });
            if (admission.status === 'accepted')
                await runtime.accept(admission.request);
            else if (admission.status === 'feedback')
                await notice(scope, ctx.callbackQuery.message!.message_id, 'Спасибо, обратная связь сохранена.');
            else if (admission.status === 'opted-out')
                await notice(scope, ctx.callbackQuery.message!.message_id, 'Больше не буду предлагать помощь под твоими отчётами.');
            else
                await denied(admission, scope, ctx.callbackQuery.message!.message_id);
        }
        catch (error) {
            logError('assistant-callback-failed', error);
        }
    });
    bot.on('message:text', async (ctx, next) => {
        try {
            const group = groupScope(ctx);
            if (group && ctx.msg?.reply_to_message?.message_id)
                await repo.cancelOffer(group.chatId, ctx.msg.reply_to_message.message_id);
            const input = extractAssistantMessage(ctx, options);
            if (!input)
                return;
            const mode = await repo.getMode(input.scope.chatId, input.scope.threadId) ?? 'invoked';
            if (mode === 'off')
                return;
            let continuation = null;
            if (!input.invoked && input.replyToBot && input.replyToMessageId !== null) {
                continuation = await repo.lookupContinuation(input.scope, input.replyToMessageId, now());
            }
            if (!input.invoked && !continuation) {
                if (mode === 'pilot' && input.scope.threadId !== null && !input.mentionsPerson && !input.replyToBot && isWeeklyHelpRequest(input.ownText)) {
                    await repo.queueOffer({ scope: input.scope, messageId: input.messageId, query: input.ownText, createdAt: input.createdAt, now: now() });
                }
                return;
            }
            if (isConversationClose(input.query)) {
                if (continuation && input.replyToMessageId !== null)
                    await repo.closeSession(input.scope, input.replyToMessageId, now());
                await notice(input.scope, input.messageId, 'Пожалуйста! Если понадобится помощь, обратись снова.');
                return;
            }
            if (Buffer.byteLength(input.query, 'utf8') > RUNTIME_DEFAULTS.assistant.maxQueryBytes) {
                await notice(input.scope, input.messageId, 'Сократи запрос: максимум 4 000 байт (примерно 2 000 русских букв).');
                return;
            }
            const exactFaq = input.query ? await options.tools.lookupFaq(input.query) : null;
            const action = exactFaq ? 'faq' : continuation && continuation.action !== 'menu' && continuation.action !== 'offer'
                ? continuation.action : routeAssistantQuery(input.query);
            const admission = await repo.admitMessage({
                scope: input.scope, messageId: input.messageId, query: action === 'menu' && isMenuRequest(input.query) ? '' : input.query, action,
                charged: !exactFaq && action !== 'menu' && action !== 'faq' && Boolean(input.query), now: now(),
                ...(continuation && input.replyToMessageId !== null ? { replyToMessageId: input.replyToMessageId } : {}),
            });
            if (admission.status === 'accepted')
                await runtime.accept(admission.request, exactFaq ?? undefined);
            else
                await denied(admission, input.scope, input.messageId);
        }
        catch (error) {
            logError('assistant-message-failed', error);
        }
        finally {
            await next();
        }
    });
    return runtime;
}
