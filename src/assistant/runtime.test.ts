import { GrammyError, type Api } from 'grammy';
import { describe, expect, it, vi } from 'vitest';
import { AssistantRuntime } from './runtime.js';
import type { AssistantDelivery, AssistantRepository, AssistantRequest, AssistantResult } from './repository.js';
import type { AssistantToolResult, AssistantTools } from './tools.js';
const now = new Date('2026-10-21T12:00:00Z');
const scope = { chatId: -1001, threadId: 10, userId: 101 };
const request = (): AssistantRequest => ({ id: 'r1', sessionId: 's1', scope, sourceMessageId: 5,
    query: 'А без Vercel?', originalQuery: 'Как опубликовать приложение?', priorQueries: ['Нужен бесплатный вариант'],
    action: 'materials', charged: true, responseMessageId: 8, sessionStartedAt: now, steps: 2 });
const result: AssistantToolResult = { action: 'materials', status: 'ok', html: 'Проверенная ссылка', sources: [] };
function deferred<T>() { let resolve!: (value: T) => void; const promise = new Promise<T>(r => { resolve = r; }); return { promise, resolve }; }
function harness() {
    const r = request();
    let pending: AssistantDelivery | null = null;
    const repo = {
        interruptProcessing: vi.fn().mockResolvedValue(undefined), getMode: vi.fn().mockResolvedValue('invoked'),
        isRequestActive: vi.fn().mockResolvedValue(true),
        bindResponse: vi.fn().mockResolvedValue(true), failRequest: vi.fn(), reserveAttempt: vi.fn().mockResolvedValue(true),
        saveResult: vi.fn(async (_id: string, value: AssistantResult) => {
            pending = { request: r, html: value.html, payload: value.payload, buttons: [{ label: 'Помогло', callbackData: 'a:token' }], leaseToken: 'lease' };
            return true;
        }),
        claimDelivery: vi.fn(async () => { const d = pending; pending = null; return d; }),
        finishDelivery: vi.fn(), retryDelivery: vi.fn(), claimDueOffers: vi.fn().mockResolvedValue([]), cleanup: vi.fn(),
    };
    const tools = { run: vi.fn().mockResolvedValue(result), lookupFaq: vi.fn(), revalidate: vi.fn(async (_input, value) => value) };
    const api = { sendMessage: vi.fn().mockResolvedValue({ message_id: 8 }), editMessageText: vi.fn().mockResolvedValue(true) };
    const runtime = new AssistantRuntime({ api: api as unknown as Api, repository: repo as unknown as AssistantRepository,
        tools: tools as AssistantTools, botUserId: () => 999, now: () => now });
    return { r, repo, tools, api, runtime, setDelivery: (d: AssistantDelivery) => { pending = d; } };
}
describe('assistant durable execution and delivery', () => {
    it('drains other acknowledgements even if one fails together with its database cleanup', async () => {
        const h = harness();
        const first = deferred<{ message_id: number }>();
        const second = deferred<{ message_id: number }>();
        h.api.sendMessage.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
        h.repo.bindResponse.mockRejectedValueOnce(new Error('database unavailable'));
        h.repo.failRequest.mockRejectedValueOnce(new Error('database unavailable'));
        const accepts = [h.runtime.accept(h.r).catch(() => undefined), h.runtime.accept({ ...h.r, id: 'r2' })];
        await new Promise(resolve => setTimeout(resolve, 0));
        let settled = false;
        const stopping = h.runtime.stop().catch(() => undefined).then(() => { settled = true; });
        first.resolve({ message_id: 8 });
        await new Promise(resolve => setTimeout(resolve, 0));
        const settledBeforeOtherAck = settled;
        second.resolve({ message_id: 9 });
        await Promise.all(accepts); await stopping;
        expect(settledBeforeOtherAck).toBe(false);
    });
    it('preserves the original task, checks physical budget and revalidates before sending', async () => {
        const h = harness();
        h.tools.run.mockImplementation(async (input) => {
            await input.beforeAttempt({ kind: 'chat', inputBytes: 120, maxOutputTokens: 1200 });
            return result;
        });
        await h.runtime.accept(h.r);
        await h.runtime.idle();
        expect(h.tools.run).toHaveBeenCalledWith(expect.objectContaining({ originalQuery: h.r.originalQuery, priorQueries: h.r.priorQueries }));
        expect(h.repo.reserveAttempt).toHaveBeenCalledOnce();
        expect(h.tools.revalidate).toHaveBeenCalledOnce();
        expect(h.api.editMessageText).toHaveBeenCalledWith(-1001, 8, result.html, expect.objectContaining({ parse_mode: 'HTML' }));
        expect(h.repo.finishDelivery).toHaveBeenCalledWith('r1', 'lease', now);
        await h.runtime.stop();
    });
    it('resumes a saved result after restart without rerunning AI', async () => {
        const h = harness();
        h.setDelivery({ request: h.r, html: result.html, payload: { result }, buttons: [], leaseToken: 'lease' });
        await h.runtime.prepare();
        await h.runtime.start();
        expect(h.repo.interruptProcessing).toHaveBeenCalledOnce();
        expect(h.tools.run).not.toHaveBeenCalled();
        expect(h.api.sendMessage).not.toHaveBeenCalled();
        expect(h.api.editMessageText).toHaveBeenCalledOnce();
        await h.runtime.stop();
    });
    it.each([429, 500])('persists retry for Telegram %s with no extra model call', async (code) => {
        const h = harness();
        h.api.editMessageText.mockRejectedValue(new GrammyError('edit', { ok: false, error_code: code, description: 'temporary', parameters: { retry_after: 45 } }, 'editMessageText', {}));
        await h.runtime.accept(h.r);
        await h.runtime.idle();
        expect(h.repo.retryDelivery).toHaveBeenCalledOnce();
        if (code === 429)
            expect(h.repo.retryDelivery.mock.calls[0]?.[4]).toBe(45000);
        expect(h.tools.run).toHaveBeenCalledOnce();
        expect(h.repo.failRequest).not.toHaveBeenCalled();
        await h.runtime.stop();
    });
    it('treats an already applied edit as delivered and a permanent error as terminal', async () => {
        for (const description of ['Bad Request: message is not modified', 'Bad Request: message to edit not found']) {
            const h = harness();
            h.api.editMessageText.mockRejectedValue(new GrammyError('edit', { ok: false, error_code: 400, description }, 'editMessageText', {}));
            await h.runtime.accept(h.r);
            await h.runtime.idle();
            expect(description.includes('not modified') ? h.repo.finishDelivery : h.repo.failRequest).toHaveBeenCalledOnce();
            expect(h.repo.retryDelivery).not.toHaveBeenCalled();
            await h.runtime.stop();
        }
    });
    it('does not publish a source invalidated or topic disabled during revalidation', async () => {
        for (const reason of ['source', 'mode']) {
            const h = harness();
            h.tools.revalidate.mockImplementation(async (_input, value) => {
                if (reason === 'mode')
                    h.repo.getMode.mockResolvedValue('off');
                else
                    h.repo.isRequestActive.mockResolvedValue(false);
                return value;
            });
            await h.runtime.accept(h.r);
            await h.runtime.idle();
            expect(h.api.editMessageText).not.toHaveBeenCalled();
            await h.runtime.stop();
        }
    });
    it('sends a delayed offer and empty choice prompt without invoking AI', async () => {
        for (const action of ['offer', 'people'] as const) {
            const h = harness();
            h.r.action = action;
            h.r.query = '';
            h.r.charged = false;
            if (action === 'offer') {
                h.repo.claimDueOffers.mockResolvedValue([h.r]);
                await h.runtime.tick();
            }
            else
                await h.runtime.accept(h.r);
            await h.runtime.idle();
            expect(h.tools.run).not.toHaveBeenCalled();
            expect(h.repo.reserveAttempt).not.toHaveBeenCalled();
            expect(h.api.editMessageText).toHaveBeenCalledOnce();
            await h.runtime.stop();
        }
    });
    it('waits for an in-flight acknowledgement at shutdown without starting late work', async () => {
        const h = harness();
        const ack = deferred<{
            message_id: number;
        }>();
        h.api.sendMessage.mockReturnValue(ack.promise);
        const accepting = h.runtime.accept(h.r);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(h.api.sendMessage).toHaveBeenCalledOnce();
        let stopped = false;
        const stopping = h.runtime.stop().then(() => { stopped = true; });
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(stopped).toBe(false);
        ack.resolve({ message_id: 8 });
        await accepting;
        await stopping;
        expect(h.tools.run).not.toHaveBeenCalled();
        expect(h.api.editMessageText).not.toHaveBeenCalled();
    });
    it('does not attach paid repeat actions to a free exact FAQ answer', async () => {
        const h = harness();
        h.r.action = 'faq';
        h.r.charged = false;
        await h.runtime.accept(h.r, { ...result, action: 'faq' });
        await h.runtime.idle();
        expect(h.repo.saveResult.mock.calls[0]?.[1].buttons.every(button => !button.charged)).toBe(true);
        expect(h.tools.run).not.toHaveBeenCalled();
        await h.runtime.stop();
    });
});
