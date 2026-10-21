import { GrammyError, type Api } from 'grammy';
import { logger } from '../logger.js';
import { RUNTIME_DEFAULTS } from '../runtime-defaults.js';
import { classifySendError } from '../telegram.js';
import type { AssistantButton, AssistantDelivery, AssistantRepository, AssistantRequest } from './repository.js';
import type { AssistantToolInput, AssistantToolResult, AssistantTools } from './tools.js';
import { AssistantQueue } from './queue.js';
const limits = RUNTIME_DEFAULTS.assistant;
const feedback: AssistantButton[] = [{ label: '👍 Помогло', action: 'feedback-helpful' }, { label: '👎 Не помогло', action: 'feedback-unhelpful' }];
const actionButtons = (charged: boolean): AssistantButton[] => [
    { label: '📚 Материалы', action: 'materials', charged },
    { label: '👤 Человек', action: 'people', charged },
    { label: '💬 Обсуждения', action: 'history', charged },
    { label: '🧩 Разобрать задачу', action: 'help', charged },
];
const failureText = 'Сейчас не удалось выполнить запрос. Попробуй позже или уточни задачу.';
function isToolResult(value: unknown): value is AssistantToolResult {
    if (!value || typeof value !== 'object')
        return false;
    const v = value as Record<string, unknown>;
    return typeof v.html === 'string' && Array.isArray(v.sources) && ['materials', 'people', 'history', 'help', 'faq'].includes(String(v.action));
}
function safeLog(event: string, error: unknown): void {
    logger.warn({ event, errorClass: error instanceof Error ? error.name : 'unknown' }, 'Assistant operation failed');
}
export interface AssistantRuntimeOptions {
    api: Api;
    repository: AssistantRepository;
    tools: AssistantTools;
    botUserId: () => number;
    now?: () => Date;
}
export class AssistantRuntime {
    private readonly queue = new AssistantQueue({ maxPending: limits.maxPending, waitMs: limits.queueWaitMs, runMs: limits.computationMs });
    private readonly tasks = new Set<Promise<void>>();
    private timer: ReturnType<typeof setInterval> | null = null;
    private ticking: Promise<void> | null = null;
    private stopped = false;
    private prepared: Promise<void> | null = null;
    private lastCleanup = 0;
    private readonly now: () => Date;
    constructor(private readonly options: AssistantRuntimeOptions) { this.now = options.now ?? (() => new Date()); }
    // Recovery must finish before long polling can admit new requests.
    async prepare(): Promise<void> {
        this.prepared ??= this.options.repository.interruptProcessing(this.now());
        await this.prepared;
    }
    async start(): Promise<void> {
        if (this.timer || this.stopped)
            return;
        await this.prepare();
        await this.tick();
        this.timer = setInterval(() => { void this.tick(); }, limits.tickMs);
        this.timer.unref();
    }
    async accept(request: AssistantRequest, exactFaq?: AssistantToolResult): Promise<void> {
        if (this.stopped)
            return;
        const task = this.acceptRequest(request, exactFaq);
        this.track(task);
        await task;
    }
    private track(task: Promise<void>): void {
        this.tasks.add(task);
        void task.then(() => this.tasks.delete(task), () => this.tasks.delete(task));
    }
    private async acceptRequest(request: AssistantRequest, exactFaq?: AssistantToolResult): Promise<void> {
        try {
            if (!await this.options.repository.isRequestActive(request.id, this.now()) || this.stopped)
                return;
            const ack = await this.options.api.sendMessage(request.scope.chatId, request.action === 'offer'
                ? 'Могу поискать материал или участника с подходящим опытом.'
                : '🔎 Принял, сейчас посмотрю…', {
                ...(request.scope.threadId === null ? {} : { message_thread_id: request.scope.threadId }),
                reply_parameters: { message_id: request.sourceMessageId },
            });
            const bound = await this.options.repository.bindResponse(request.id, ack.message_id, this.now());
            if (!bound || this.stopped)
                return;
            request = { ...request, responseMessageId: ack.message_id };
        }
        catch (error) {
            await this.options.repository.failRequest(request.id, this.now(), 'ack-failed');
            safeLog('assistant-ack-failed', error);
            return;
        }
        const accepted = request;
        const task = this.compute(accepted, exactFaq).catch(error => safeLog('assistant-compute-failed', error));
        this.track(task);
    }
    private input(request: AssistantRequest, signal?: AbortSignal): AssistantToolInput {
        if (request.action === 'menu' || request.action === 'offer')
            throw new Error('Assistant menu has no AI tool');
        return {
            action: request.action, query: request.query, ownerId: String(request.scope.userId),
            chatId: request.scope.chatId, threadId: request.scope.threadId, isPrivate: request.scope.threadId === null,
            originalQuery: request.originalQuery,
            priorQueries: [...request.priorQueries, ...(request.priorClarification ? [`Вопрос помощника: ${request.priorClarification}`] : [])].slice(-2),
            excludeMessageId: request.sourceMessageId, botUserId: this.options.botUserId(),
            ...(request.responseMessageId === null ? {} : { excludedMessageIds: [request.responseMessageId] }), signal,
            beforeAttempt: async (attempt) => {
                signal?.throwIfAborted();
                if (!await this.options.repository.reserveAttempt(request.id, attempt, this.now()))
                    throw new Error('Assistant budget exhausted');
            },
        };
    }
    private async compute(request: AssistantRequest, exactFaq?: AssistantToolResult): Promise<void> {
        try {
            if (request.action === 'offer') {
                await this.save(request, 'Могу поискать материал или участника с подходящим опытом.', [
                    { label: '📚 Материал', action: 'materials', charged: true },
                    { label: '👤 Человек', action: 'people', charged: true },
                    { label: 'Не предлагать', action: 'optout' },
                ]);
                return;
            }
            if (request.action === 'menu') {
                await this.save(request, 'Что нужно сделать? Выбери действие. Если задача ещё не описана, напиши её ответом на моё сообщение.', [
                    ...actionButtons(Boolean(request.query)), { label: 'ℹ️ О клубе и платформе', action: 'faq', charged: false },
                ]);
                return;
            }
            if (!request.query.trim()) {
                await this.save(request, 'Опиши задачу ответом на это сообщение — учту выбранное действие.', []);
                return;
            }
            const result = exactFaq ?? await this.queue.enqueue(signal => this.options.tools.run(this.input(request, signal)));
            if (this.stopped)
                return;
            const buttons = [...(result.action !== 'faq' && request.steps < limits.maxSessionSteps ? actionButtons(true) : []), ...feedback];
            await this.save(request, result.html, buttons, result);
        }
        catch (error) {
            if (this.stopped)
                return;
            safeLog('assistant-action-failed', error);
            await this.save(request, failureText, feedback);
        }
    }
    private async save(request: AssistantRequest, html: string, buttons: AssistantButton[], result?: AssistantToolResult): Promise<void> {
        if (this.stopped)
            return;
        if (html.length > 3500)
            throw new Error('Assistant rendered result too large');
        const saved = await this.options.repository.saveResult(request.id, { html, buttons, payload: result ? { result } : undefined }, this.now());
        if (saved)
            await this.deliver(request.id);
    }
    async deliver(requestId?: string): Promise<void> {
        if (this.stopped)
            return;
        const delivery = await this.options.repository.claimDelivery(this.now(), requestId);
        if (!delivery)
            return;
        await this.sendDelivery(delivery);
    }
    private async sendDelivery(delivery: AssistantDelivery): Promise<void> {
        const { request, leaseToken } = delivery;
        if (request.responseMessageId === null) {
            await this.options.repository.failRequest(request.id, this.now(), 'missing-placeholder', leaseToken);
            return;
        }
        try {
            const payload = delivery.payload as {
                result?: unknown;
            } | undefined;
            const result = isToolResult(payload?.result) ? payload.result : null;
            let html = delivery.html;
            if (result && request.action !== 'menu' && request.action !== 'offer')
                html = (await this.options.tools.revalidate(this.input(request), result)).html;
            if (this.stopped)
                return;
            // Recheck after source I/O: a moderator may have disabled the topic meanwhile.
            if (await this.options.repository.getMode(request.scope.chatId, request.scope.threadId) === 'off') {
                await this.options.repository.failRequest(request.id, this.now(), 'topic-disabled');
                return;
            }
            if (!await this.options.repository.isRequestActive(request.id, this.now(), leaseToken) || this.stopped)
                return;
            const rows: Array<Array<{
                text: string;
                callback_data: string;
            }>> = [];
            for (let i = 0; i < delivery.buttons.length; i += 2)
                rows.push(delivery.buttons.slice(i, i + 2).map(b => ({ text: b.label, callback_data: b.callbackData })));
            await this.options.api.editMessageText(request.scope.chatId, request.responseMessageId, html, {
                parse_mode: 'HTML', link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: rows },
            });
            await this.options.repository.finishDelivery(request.id, leaseToken, this.now());
        }
        catch (error) {
            if (error instanceof GrammyError && error.error_code === 400 && /message is not modified/i.test(error.description)) {
                await this.options.repository.finishDelivery(request.id, leaseToken, this.now());
                return;
            }
            const classification = classifySendError(error);
            if (classification.retryable)
                await this.options.repository.retryDelivery(request.id, leaseToken, this.now(), classification.errorCode, classification.retryAfterMs ?? undefined);
            else
                await this.options.repository.failRequest(request.id, this.now(), classification.errorCode, leaseToken);
            logger.warn({ event: 'assistant-delivery-failed', errorCode: classification.errorCode }, 'Assistant result delivery failed');
        }
    }
    async tick(): Promise<void> {
        if (this.stopped)
            return;
        if (this.ticking)
            return this.ticking;
        this.ticking = (async () => {
            const offers = await this.options.repository.claimDueOffers(this.now());
            for (const offer of offers) {
                if (this.stopped)
                    break;
                await this.accept(offer);
            }
            await this.deliver();
            if (this.now().getTime() - this.lastCleanup >= 60 * 60000) {
                await this.options.repository.cleanup(this.now());
                this.lastCleanup = this.now().getTime();
            }
        })().catch(error => safeLog('assistant-tick-failed', error)).finally(() => { this.ticking = null; });
        return this.ticking;
    }
    async idle(): Promise<void> { while (this.tasks.size)
            await Promise.allSettled([...this.tasks]); }
    async stop(): Promise<void> {
        this.stopped = true;
        if (this.timer)
            clearInterval(this.timer);
        this.timer = null;
        await this.queue.stop();
        await this.idle();
        await this.ticking;
    }
}
