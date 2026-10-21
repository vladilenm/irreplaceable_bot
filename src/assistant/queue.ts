interface PendingWork {
    start(): void;
    cancel(error: Error): void;
    timer: ReturnType<typeof setTimeout>;
}
/** One assistant computation; an aborted provider must settle before the next starts. */
export class AssistantQueue {
    private pending: PendingWork[] = [];
    private active: Promise<void> | null = null;
    private controller: AbortController | null = null;
    private stopped = false;
    constructor(private readonly limits: {
        maxPending: number;
        waitMs: number;
        runMs: number;
    }) { }
    enqueue<T>(work: (signal: AbortSignal) => Promise<T>): Promise<T> {
        if (this.stopped)
            return Promise.reject(new Error('Assistant queue stopped'));
        if (this.active && this.pending.length >= this.limits.maxPending)
            return Promise.reject(new Error('Assistant queue busy'));
        return new Promise<T>((resolve, reject) => {
            const start = () => {
                const controller = new AbortController();
                this.controller = controller;
                const timer = setTimeout(() => controller.abort(new Error('Assistant computation deadline')), this.limits.runMs);
                this.active = Promise.resolve().then(() => { controller.signal.throwIfAborted(); return work(controller.signal); }).then(resolve, reject).finally(() => {
                    clearTimeout(timer);
                    this.controller = null;
                    this.active = null;
                    const next = this.pending.shift();
                    if (next && !this.stopped) {
                        clearTimeout(next.timer);
                        next.start();
                    }
                });
            };
            if (!this.active) {
                start();
                return;
            }
            const item: PendingWork = { start, cancel: reject, timer: setTimeout(() => {
                    this.pending = this.pending.filter(p => p !== item);
                    reject(new Error('Assistant waiting deadline'));
                }, this.limits.waitMs) };
            this.pending.push(item);
        });
    }
    async stop(): Promise<void> {
        this.stopped = true;
        for (const item of this.pending) {
            clearTimeout(item.timer);
            item.cancel(new Error('Assistant queue stopped'));
        }
        this.pending = [];
        this.controller?.abort(new Error('Assistant queue stopped'));
        await this.active;
    }
}
