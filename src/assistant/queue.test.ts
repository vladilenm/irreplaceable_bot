import { afterEach, describe, expect, it, vi } from 'vitest';
import { AssistantQueue } from './queue.js';
afterEach(() => { vi.useRealTimers(); });
describe('bounded assistant computation queue', () => {
    it('serializes work and rejects an overflowing queue without starting it', async () => {
        const queue = new AssistantQueue({ maxPending: 1, waitMs: 1000, runMs: 1000 });
        let release!: () => void;
        const first = queue.enqueue(async () => { await new Promise<void>(r => { release = r; }); return 1; });
        const next = vi.fn(async () => 2);
        const second = queue.enqueue(next);
        const overflow = vi.fn(async () => 3);
        await expect(queue.enqueue(overflow)).rejects.toThrow('busy');
        expect(next).not.toHaveBeenCalled();
        expect(overflow).not.toHaveBeenCalled();
        release();
        expect(await first).toBe(1);
        expect(await second).toBe(2);
        await queue.stop();
    });
    it('expires waiting work and aborts active provider work on deadline', async () => {
        vi.useFakeTimers();
        const queue = new AssistantQueue({ maxPending: 1, waitMs: 30, runMs: 90 });
        let aborted = false;
        const active = queue.enqueue(async (signal) => new Promise<void>((_resolve, reject) => { signal.addEventListener('abort', () => { aborted = true; reject(signal.reason); }); }));
        const activeFailure = expect(active).rejects.toThrow();
        const pending = vi.fn(async () => 2);
        const wait = queue.enqueue(pending);
        const waitingFailure = expect(wait).rejects.toThrow('waiting');
        await vi.advanceTimersByTimeAsync(31);
        await waitingFailure;
        expect(pending).not.toHaveBeenCalled();
        await vi.advanceTimersByTimeAsync(60);
        await activeFailure;
        expect(aborted).toBe(true);
        await queue.stop();
    });
    it('stops admitting work and cancels queued work on shutdown', async () => {
        const queue = new AssistantQueue({ maxPending: 1, waitMs: 1000, runMs: 1000 });
        const active = queue.enqueue(async (signal) => new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve())));
        await Promise.resolve();
        const pending = queue.enqueue(async () => 2);
        const rejected = expect(pending).rejects.toThrow('stopped');
        await queue.stop();
        await active;
        await rejected;
        await expect(queue.enqueue(async () => 3)).rejects.toThrow('stopped');
    });
});
