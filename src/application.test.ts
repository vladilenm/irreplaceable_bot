import { expect, it, vi } from 'vitest';
import type { Bot } from 'grammy';
import type { Pool } from 'pg';
import {
  startApplication,
  type ApplicationDependencies,
} from './application.js';
import { logger } from './logger.js';
import type { Persistence } from './persistence.js';
import type { RequestMatchingRuntime } from './request.runtime.js';
import type { PublicationDispatcher } from './publication-dispatcher.js';
import type { TelegramTransportRuntime } from './telegram-transport.js';
import type { DigestImporter } from './digest-importer.js';
import * as mediaDownloads from './media-download.js';
import * as telegram from './telegram.js';
import type { AssistantRuntime } from './assistant/runtime.js';

function dependencies(
  events: string[],
  options: { migrationFailure?: boolean; startupSyncResult?: 'completed' | 'failed' | 'timed-out' } = {},
) {
  const migrationPool = {
    end: vi.fn(async () => {
      events.push('close-migration-pool');
    }),
  } as unknown as Pool;
  const runtimePool = {
    end: vi.fn(async () => {
      events.push('close-runtime-pool');
    }),
  } as unknown as Pool;
  const persistence = {} as Persistence;
  const requestMatching = {
    memberSync: {
      startupAttempt: vi.fn(async () => {
        events.push('sync-members');
        return options.startupSyncResult ?? 'completed';
      }),
      sync: vi.fn(async () => ({
        fetched: 0,
        accepted: 0,
        rejected: 0,
        deactivated: 0,
        indexed: 0,
        failed: 0,
      })),
    },
  } as unknown as RequestMatchingRuntime;
  const dispatcher: PublicationDispatcher = {
    dispatchDue: vi.fn(),
    start: vi.fn(() => {
      events.push('start-dispatcher');
    }),
    stop: vi.fn(() => {
      events.push('stop-dispatcher');
    }),
  };
  const importer: DigestImporter = {
    importDue: vi.fn(),
    start: vi.fn(() => {
      events.push('start-importer');
    }),
    stop: vi.fn(() => {
      events.push('stop-importer');
    }),
  };
  let completePolling!: () => void;
  const pollingCompleted = new Promise<void>(resolve => { completePolling = resolve; });
  const bot = {
    api: {},
    stop: vi.fn(async () => {
      events.push('stop-bot');
      completePolling();
    }),
  } as unknown as Bot;
  const telegramTransport: TelegramTransportRuntime = {
    clientOptions: { timeoutSeconds: 60 },
    completed: new Promise<void>(() => undefined),
    stop: vi.fn(async () => {
      events.push('stop-telegram-transport');
    }),
  };
  let poolCall = 0;
  const deps: ApplicationDependencies = {
    database: {
      url: 'postgresql://runtime',
      ssl: false,
      poolMax: 5,
      statementTimeoutMs: 10_000,
    },
    requestMatching: {
      embeddingApiKey: 'gateway-token',
      embeddingBaseUrl: 'https://api.timeweb.ai/v1',
      embeddingModel: 'openai/text-embedding-3-large',
      embeddingDimensions: 1536,
      memberSyncCron: '*/5 * * * *',
      memberSyncStartupTimeoutMs: 60_000,
      supportedConsentPolicyVersions: ['member-matching-v1'],
      concurrency: 2,
      queueLimit: 50,
      processingTimeoutMinutes: 10,
    },
    telegramProxy: null,
    digestImport: {
      enabled: true,
      targetChatId: -100123,
      threadId: 77,
      intervalMs: 30_000,
    },
    createPool: vi.fn(() => poolCall++ === 0 ? migrationPool : runtimePool),
    migrate: vi.fn(async () => {
      events.push('migrate');
      if (options.migrationFailure) throw new Error('migration failed');
    }),
    assertReady: vi.fn(async () => {
      events.push('connect');
    }),
    createPersistence: vi.fn(() => {
      events.push('create-persistence');
      return persistence;
    }),
    createRequestMatching: vi.fn(async () => requestMatching),
    createPublicationDispatcher: vi.fn(() => dispatcher),
    createDigestImporter: vi.fn(() => importer),
    startTelegramTransport: vi.fn(async () => {
      events.push('start-telegram-transport');
      return telegramTransport;
    }),
    createBot: vi.fn(() => {
      events.push('create-bot');
      return bot;
    }),
    startPolling: vi.fn(() => {
      events.push('start-bot');
      return {
        started: Promise.resolve(),
        completed: pollingCompleted,
      };
    }),
    startScheduler: vi.fn(() => {
      events.push('start-scheduler');
    }),
    stopScheduler: vi.fn(() => {
      events.push('stop-scheduler');
    }),
    runPreflight: vi.fn(async () => undefined),
  };
  return {
    deps,
    migrationPool,
    runtimePool,
    bot,
    telegramTransport,
    importer,
    dispatcher,
    persistence,
  };
}

it('does not construct or start the bot before migrations and PostgreSQL readiness', async () => {
  const events: string[] = [];
  const { deps, persistence, dispatcher } = dependencies(events);

  const running = await startApplication(deps);

  expect(deps.createPool).toHaveBeenNthCalledWith(1, deps.database);
  expect(deps.createPool).toHaveBeenNthCalledWith(2, deps.database);

  expect(events).toEqual([
    'migrate',
    'close-migration-pool',
    'connect',
    'create-persistence',
    'sync-members',
    'start-telegram-transport',
    'create-bot',
    'start-bot',
    'start-dispatcher',
    'start-importer',
    'start-scheduler',
  ]);
  expect(deps.createDigestImporter).toHaveBeenCalledWith(expect.objectContaining({
    publications: persistence.publications,
    source: persistence.digestSource,
    dispatcher,
    targetChatId: -100123,
    threadId: 77,
    intervalMs: 30_000,
    onError: expect.any(Function),
    logInvalid: expect.any(Function),
  }));
  await running.stop();
});

it('recovers interrupted assistant work before polling and drains it before closing resources', async () => {
  const events: string[] = [];
  const { deps, bot } = dependencies(events);
  const assistant = {
    prepare: vi.fn(async () => { events.push('prepare-assistant'); }),
    start: vi.fn(async () => { events.push('start-assistant'); }),
    stop: vi.fn(async () => { events.push('stop-assistant'); }),
  } as unknown as AssistantRuntime;
  deps.createBot = vi.fn(options => { options.onAssistantRuntime?.(assistant); return bot; });
  const running = await startApplication(deps);
  expect(events.indexOf('prepare-assistant')).toBeLessThan(events.indexOf('start-bot'));
  expect(events.indexOf('start-bot')).toBeLessThan(events.indexOf('start-assistant'));
  await running.stop();
  await running.stop();
  expect(events.indexOf('stop-bot')).toBeLessThan(events.indexOf('stop-assistant'));
  expect(events.indexOf('stop-assistant')).toBeLessThan(events.indexOf('close-runtime-pool'));
  expect(assistant.stop).toHaveBeenCalledTimes(1);
});

it('waits for middleware before draining assistant and closes resources even if draining fails', async () => {
  const events: string[] = [];
  const { deps, bot, runtimePool, telegramTransport } = dependencies(events);
  let finishMiddleware!: () => void;
  const completed = new Promise<void>(resolve => { finishMiddleware = resolve; });
  deps.startPolling = vi.fn(() => ({ started: Promise.resolve(), completed }));
  const assistant = { prepare: vi.fn(), start: vi.fn(), stop: vi.fn().mockRejectedValue(new Error('drain failed')) } as unknown as AssistantRuntime;
  deps.createBot = vi.fn(options => { options.onAssistantRuntime?.(assistant); return bot; });
  const running = await startApplication(deps);
  const stopping = running.stop();
  await new Promise(resolve => setTimeout(resolve, 0));
  const closedEarly = vi.mocked(runtimePool.end).mock.calls.length;
  const drainedEarly = vi.mocked(assistant.stop).mock.calls.length;
  finishMiddleware();
  await stopping;
  expect(closedEarly).toBe(0); expect(drainedEarly).toBe(0);
  expect(assistant.stop).toHaveBeenCalledOnce();
  expect(telegramTransport.stop).toHaveBeenCalledOnce();
  expect(runtimePool.end).toHaveBeenCalledOnce();
});

it('stops assistant resources when polling startup fails', async () => {
  const { deps, bot, runtimePool } = dependencies([]);
  const assistant = { prepare: vi.fn(), start: vi.fn(), stop: vi.fn() } as unknown as AssistantRuntime;
  deps.createBot = vi.fn(options => { options.onAssistantRuntime?.(assistant); return bot; });
  deps.startPolling = vi.fn(() => ({ started: Promise.reject(new Error('polling failed')), completed: new Promise(() => {}) }));
  await expect(startApplication(deps)).rejects.toThrow('polling failed');
  expect(assistant.prepare).toHaveBeenCalledOnce();
  expect(assistant.start).not.toHaveBeenCalled();
  expect(assistant.stop).toHaveBeenCalledOnce();
  expect(runtimePool.end).toHaveBeenCalledOnce();
});

it('continues to polling and logs only a safe outcome when startup sync fails', async () => {
  const events: string[] = [];
  const { deps } = dependencies(events, { startupSyncResult: 'failed' });
  const warnSpy = vi.spyOn(logger, 'warn');

  const running = await startApplication(deps);

  expect(events).toContain('start-bot');
  expect(warnSpy).toHaveBeenCalledWith(
    { event: 'member-sync-startup', outcome: 'failed' },
    'Initial member source sync attempt finished',
  );
  expect(JSON.stringify(warnSpy.mock.calls)).not.toContain('profile');
  warnSpy.mockRestore();
  await running.stop();
});

it('closes migration resources and never constructs the bot when migration fails', async () => {
  const events: string[] = [];
  const { deps } = dependencies(events, { migrationFailure: true });

  await expect(startApplication(deps)).rejects.toThrow('migration failed');
  expect(events).toEqual(['migrate', 'close-migration-pool']);
  expect(deps.createBot).not.toHaveBeenCalled();
});

it('shuts down scheduler, Telegram, then the runtime pool exactly once', async () => {
  const events: string[] = [];
  const { deps } = dependencies(events);
  const running = await startApplication(deps);
  events.length = 0;

  await running.stop();
  await running.stop();

  expect(events).toEqual([
    'stop-importer',
    'stop-dispatcher',
    'stop-scheduler',
    'stop-bot',
    'stop-telegram-transport',
    'close-runtime-pool',
  ]);
});

it('keeps digest importing disabled when the explicit kill switch is false', async () => {
  const events: string[] = [];
  const { deps } = dependencies(events);
  deps.digestImport.enabled = false;

  const running = await startApplication(deps);

  expect(deps.createDigestImporter).not.toHaveBeenCalled();
  expect(events).not.toContain('start-importer');
  await running.stop();
});

it('propagates a safe Telegram transport runtime failure', async () => {
  const events: string[] = [];
  const { deps, telegramTransport } = dependencies(events);
  const safeFailure = new Error('Telegram proxy exited: code=23');
  telegramTransport.completed = Promise.reject(safeFailure);

  const running = await startApplication(deps);
  await expect(running.pollingCompleted).rejects.toBe(safeFailure);
  await running.stop();
});

it('uses the existing Telegram proxy agent for media preparation and supplies it to rich delivery', async () => {
  const { deps, telegramTransport } = dependencies([]);
  const agent = {} as never;
  telegramTransport.clientOptions.baseFetchConfig = { agent };
  const downloadMedia: mediaDownloads.MediaDownloader = vi.fn();
  const createDownloader = vi.spyOn(mediaDownloads, 'createMediaDownloader').mockReturnValue(downloadMedia);
  const send = vi.spyOn(telegram, 'sendRichMessageOnce').mockResolvedValue({
    ok: true, message: { message_id: 42 } as never, durationMs: 0,
  });
  const running = await startApplication(deps);
  const delivery = vi.mocked(deps.createPublicationDispatcher).mock.calls[0]![0];
  const params = { chatId: -1, threadId: 1, html: '<p>Test</p>', attemptCount: 3 };
  await delivery.sendRichMessageOnce(params);
  expect(createDownloader).toHaveBeenCalledWith({ agent });
  expect(send).toHaveBeenCalledWith(running.bot.api, params, { downloadMedia });
  await running.stop();
  createDownloader.mockRestore();
  send.mockRestore();
});
