import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestPool, resetPostgres } from '../test/postgres.js';
import { runMigrations } from '../db/migrations.js';
import { PgMaterialRequestRepository } from '../materials.repository.js';
import { PgAssistantRepository, type AssistantRequest } from './repository.js';

const pool = createTestPool();
const now = new Date('2026-10-21T09:00:00Z');
const scope = { chatId: -1001, threadId: 4, userId: 101 };
const input = { scope, messageId: 10, query: 'Как выложить приложение?', action: 'materials' as const, charged: true, now };
const later = (ms: number) => new Date(now.getTime() + ms);
beforeEach(async () => { await resetPostgres(pool); await runMigrations(pool); });
afterAll(async () => { await pool.end(); });

async function accepted(repo: PgAssistantRepository, overrides = {}): Promise<AssistantRequest> {
  const result = await repo.admitMessage({ ...input, ...overrides });
  expect(result.status).toBe('accepted');
  if (result.status !== 'accepted') throw new Error('Admission failed');
  return result.request;
}
async function deliver(repo: PgAssistantRepository, request: AssistantRequest, messageId = 900) {
  await repo.bindResponse(request.id, messageId, now);
  expect(await repo.saveResult(request.id, { html: '<b>Результат</b>', buttons: [
    { label: 'Материал', action: 'materials', charged: true },
    { label: 'Человек', action: 'people', charged: true },
    { label: 'Помогло', action: 'feedback-helpful' },
    { label: 'Не помогло', action: 'feedback-unhelpful' },
  ] }, now)).toBe(true);
  const delivery = await repo.claimDelivery(now, request.id);
  expect(delivery).not.toBeNull();
  await repo.finishDelivery(request.id, delivery!.leaseToken, now);
  return delivery!;
}

function pauseAfterQuery(marker: string) {
  let release!: () => void;
  let reached!: () => void;
  let paused = false;
  const block = new Promise<void>(resolve => { release = resolve; });
  const waiting = new Promise<void>(resolve => { reached = resolve; });
  const wrapped = new Proxy(pool, {
    get(target, key) {
      if (key === 'connect') return async () => {
        const client = await target.connect();
        return new Proxy(client, {
          get(connection, property) {
            if (property === 'query') return async (...args: unknown[]) => {
              const result = await Reflect.apply(connection.query, connection, args);
              if (!paused && typeof args[0] === 'string' && args[0].includes(marker)) {
                paused = true; reached(); await block;
              }
              return result;
            };
            const value = Reflect.get(connection, property);
            return typeof value === 'function' ? value.bind(connection) : value;
          },
        });
      };
      const value = Reflect.get(target, key);
      return typeof value === 'function' ? value.bind(target) : value;
    },
  });
  return { repository: new PgAssistantRepository(wrapped), waiting, release };
}

describe('durable assistant state', () => {
  it('atomically deduplicates admission and preserves existing material quotas', async () => {
    const repo = new PgAssistantRepository(pool);
    const results = await Promise.all([repo.admitMessage(input), repo.admitMessage(input)]);
    expect(results.map(r => r.status).sort()).toEqual(['accepted', 'duplicate']);
    const first = results.find(r => r.status === 'accepted')!;
    if (first.status === 'accepted') await repo.failRequest(first.request.id, now, 'test');
    const legacy = new PgMaterialRequestRepository(pool);
    for (let i = 0; i < 5; i++) expect(await legacy.reserve({ chatId: scope.chatId, authorId: scope.userId, messageId: 50 + i, now })).toBe('reserved');
    expect((await repo.admitMessage({ ...input, messageId: 99 })).status).toBe('user-limit');
    expect((await new PgAssistantRepository(pool).admitMessage({ ...input, messageId: 100, now: new Date('2026-10-21T21:01:00Z') })).status).toBe('accepted');
  });

  it('allows one sibling callback and verifies all callback bindings', async () => {
    const repo = new PgAssistantRepository(pool);
    const delivery = await deliver(repo, await accepted(repo));
    const callback = { scope, messageId: 900, token: delivery.buttons[0]!.callbackData, now };
    for (const changed of [
      { scope: { ...scope, userId: 102 } }, { scope: { ...scope, chatId: -1002 } },
      { scope: { ...scope, threadId: 5 } }, { messageId: 901 }, { token: 'a:forged' },
    ]) expect((await repo.admitCallback({ ...callback, ...changed })).status).toBe('forbidden');
    const results = await Promise.all([repo.admitCallback(callback), repo.admitCallback({ ...callback, token: delivery.buttons[1]!.callbackData })]);
    expect(results.map(r => r.status).sort()).toEqual(['accepted', 'duplicate']);
  });

  it('caps a fixed session at three charged steps and expires continuation', async () => {
    const repo = new PgAssistantRepository(pool);
    let request = await accepted(repo);
    for (let step = 1; step <= 3; step++) {
      const delivery = await deliver(repo, request, 900 + step);
      const result = await repo.admitCallback({ scope, messageId: 900 + step, token: delivery.buttons[0]!.callbackData, now });
      expect(result.status).toBe(step === 3 ? 'session-limit' : 'accepted');
      if (result.status === 'accepted') request = result.request;
    }
    expect((await repo.admitMessage({ ...input, messageId: 100, replyToMessageId: 903, now: later(31 * 60_000) })).status).toBe('expired');
  });

  it('persists owner-only feedback for 24 hours independently of the session', async () => {
    const repo = new PgAssistantRepository(pool);
    const delivery = await deliver(repo, await accepted(repo));
    const callback = { scope, messageId: 900, token: delivery.buttons[2]!.callbackData, now: later(60 * 60_000) };
    expect((await repo.admitCallback({ ...callback, scope: { ...scope, userId: 102 } })).status).toBe('forbidden');
    expect((await repo.admitCallback(callback)).status).toBe('feedback');
    expect((await repo.admitCallback({ ...callback, token: delivery.buttons[3]!.callbackData })).status).toBe('duplicate');
    expect((await pool.query('SELECT feedback FROM assistant_requests')).rows[0]?.feedback).toBe('helpful');
  });

  it('restores prepared delivery without rerunning generation and fences old leases', async () => {
    const repo = new PgAssistantRepository(pool);
    const request = await accepted(repo);
    await repo.bindResponse(request.id, 900, now);
    await repo.saveResult(request.id, { html: 'ready', buttons: [], payload: { source: 1 } }, now);
    const first = await repo.claimDelivery(now);
    const restarted = new PgAssistantRepository(pool);
    await restarted.interruptProcessing(now);
    expect(await restarted.claimDelivery(now)).toBeNull();
    const reclaimed = await restarted.claimDelivery(later(121_000));
    expect(reclaimed?.html).toBe('ready');
    expect(reclaimed?.payload).toEqual({ source: 1 });
    expect(await repo.finishDelivery(request.id, first!.leaseToken, now)).toBe(false);
    expect(await restarted.finishDelivery(request.id, reclaimed!.leaseToken, later(121_000))).toBe(true);
    const pending = await accepted(repo, { messageId: 11 });
    await restarted.interruptProcessing(now);
    expect(await repo.saveResult(pending.id, { html: 'late', buttons: [] }, now)).toBe(false);
  });

  it('explicit off cancels work and denies new calls; hints opt-out leaves explicit calls available', async () => {
    const repo = new PgAssistantRepository(pool);
    expect(await repo.getMode(scope.chatId, scope.threadId)).toBeNull();
    await repo.setOptOut(scope.chatId, scope.userId, true, now);
    const request = await accepted(repo);
    await repo.setMode(scope.chatId, scope.threadId, 'off', now);
    expect((await repo.admitMessage({ ...input, messageId: 20 })).status).toBe('off');
    expect(await repo.saveResult(request.id, { html: 'late', buttons: [] }, now)).toBe(false);
    await repo.setMode(scope.chatId, scope.threadId, 'invoked', now);
    expect((await repo.admitMessage({ ...input, messageId: 21 })).status).toBe('accepted');
  });

  it('throttles free responses by user and by topic without charging AI quotas', async () => {
    const repo = new PgAssistantRepository(pool);
    const free = { ...input, charged: false, action: 'faq' as const };
    const first = await accepted(repo, free);
    await repo.failRequest(first.id, now, 'test');
    expect((await repo.admitMessage({ ...free, messageId: 11, now: later(9_999) })).status).toBe('flood');
    for (let i = 1; i < 60; i++) {
      const request = await accepted(repo, { ...free, messageId: 100 + i, scope: { ...scope, userId: 200 + i } });
      await repo.failRequest(request.id, now, 'test');
    }
    expect((await repo.admitMessage({ ...free, messageId: 999, scope: { ...scope, userId: 999 } })).status).toBe('flood');
  });

  it('keeps repeated denial notices within the same durable free allowance', async () => {
    const repo = new PgAssistantRepository(pool);
    expect(await repo.allowNotice(scope, now)).toBe(true);
    expect(await new PgAssistantRepository(pool).allowNotice(scope, later(9_999))).toBe(false);
    expect((await repo.admitMessage({ ...input, charged: false, action: 'menu' })).status).toBe('flood');
    expect(await repo.allowNotice(scope, later(10_000))).toBe(true);
    expect((await pool.query('SELECT * FROM material_requests')).rowCount).toBe(0);
  });

  it('accepts an immediate owned free menu choice and charges only the later task text', async () => {
    const repo = new PgAssistantRepository(pool);
    const menu = await accepted(repo, { action: 'menu', query: '', charged: false });
    await repo.bindResponse(menu.id, 900, now);
    await repo.saveResult(menu.id, { html: 'Выбери действие', buttons: [{ label: 'Человек', action: 'people', charged: false }] }, now);
    const menuDelivery = (await repo.claimDelivery(now))!;
    await repo.finishDelivery(menu.id, menuDelivery.leaseToken, now);
    const choice = await repo.admitCallback({ scope, messageId: 900, token: menuDelivery.buttons[0]!.callbackData, now });
    expect(choice.status).toBe('accepted');
    if (choice.status !== 'accepted') return;
    expect(choice.request).toMatchObject({ action: 'people', query: '', charged: false, steps: 0 });
    expect((await pool.query('SELECT * FROM material_requests')).rowCount).toBe(0);
    expect((await pool.query('SELECT * FROM assistant_ai_attempts')).rowCount).toBe(0);
    await repo.bindResponse(choice.request.id, 901, now);
    await repo.saveResult(choice.request.id, { html: 'Опиши задачу', buttons: [] }, now);
    const prompt = (await repo.claimDelivery(now))!;
    await repo.finishDelivery(choice.request.id, prompt.leaseToken, now);
    const task = await accepted(repo, { messageId: 11, replyToMessageId: 901, query: 'Нужен специалист по продажам', action: 'people' });
    expect(task).toMatchObject({ action: 'people', charged: true, steps: 1 });
    expect((await pool.query('SELECT * FROM material_requests')).rowCount).toBe(1);
  });

  it('closes only an owned current session and preserves feedback', async () => {
    const repo = new PgAssistantRepository(pool);
    const delivery = await deliver(repo, await accepted(repo));
    expect(await repo.closeSession({ ...scope, userId: 102 }, 900, now)).toBe(false);
    expect(await repo.closeSession(scope, 900, later(1000))).toBe(true);
    expect(await repo.lookupContinuation(scope, 900, later(1000))).toBeNull();
    expect((await repo.admitCallback({ scope, messageId: 900, token: delivery.buttons[0]!.callbackData, now: later(1000) })).status).toBe('expired');
    expect((await repo.admitCallback({ scope, messageId: 900, token: delivery.buttons[2]!.callbackData, now: later(1000) })).status).toBe('feedback');
  });

  it('keeps 429 retry timing and expires delivery without generating again', async () => {
    const repo = new PgAssistantRepository(pool);
    const request = await accepted(repo);
    await repo.bindResponse(request.id, 900, now);
    await repo.saveResult(request.id, { html: 'ready', buttons: [] }, now);
    const first = await repo.claimDelivery(now);
    expect(await repo.retryDelivery(request.id, first!.leaseToken, now, 'telegram-rate-limit', 180_000)).toBe(true);
    expect(await repo.claimDelivery(later(179_999))).toBeNull();
    const retry = await repo.claimDelivery(later(180_000));
    expect(retry?.html).toBe('ready');
    expect(await repo.retryDelivery(request.id, retry!.leaseToken, later(180_000), 'telegram-rate-limit', 900_000)).toBe(true);
    expect(await repo.claimDelivery(later(600_000))).toBeNull();
    expect((await pool.query('SELECT state FROM assistant_requests')).rows[0]?.state).toBe('expired');
  });

  it('counts paid admissions atomically against the shared chat limit', async () => {
    const repo = new PgAssistantRepository(pool);
    const results = await Promise.all(Array.from({ length: 45 }, (_, i) => repo.admitMessage({ ...input, messageId: i + 100, scope: { ...scope, userId: i + 1000 } })));
    expect(results.filter(r => r.status === 'accepted')).toHaveLength(40);
    expect(results.filter(r => r.status === 'chat-limit')).toHaveLength(5);
  });

  it('schedules pilot offers after five minutes and keeps global and user cooldowns durable', async () => {
    const repo = new PgAssistantRepository(pool);
    await repo.setMode(scope.chatId, scope.threadId, 'pilot', now);
    expect(await repo.queueOffer({ scope, messageId: 10, query: 'Нужна помощь', createdAt: now, now })).toBe(true);
    expect(await repo.claimDueOffers(later(299_999))).toEqual([]);
    const offers = await repo.claimDueOffers(later(300_000));
    expect(offers).toHaveLength(1);
    await repo.failRequest(offers[0]!.id, later(300_000), 'test');
    await repo.queueOffer({ scope: { ...scope, userId: 102 }, messageId: 11, query: 'Нужна помощь', createdAt: later(300_000), now: later(300_000) });
    expect(await new PgAssistantRepository(pool).claimDueOffers(later(600_000))).toEqual([]);
    const tomorrow = later(24 * 60 * 60_000);
    await repo.queueOffer({ scope, messageId: 12, query: 'Нужна помощь', createdAt: tomorrow, now: tomorrow });
    expect(await repo.claimDueOffers(new Date(tomorrow.getTime() + 300_000))).toEqual([]);
  });

  it('reserves physical AI attempts once and rejects oversized, late and disabled work', async () => {
    const repo = new PgAssistantRepository(pool);
    const request = await accepted(repo);
    const chat = { kind: 'chat' as const, inputBytes: 1000, maxOutputTokens: 1200 };
    expect(await repo.reserveAttempt(request.id, { ...chat, inputBytes: 65_537 }, now)).toBe(false);
    expect(await repo.reserveAttempt(request.id, { ...chat, maxOutputTokens: 1201 }, now)).toBe(false);
    expect(await repo.reserveAttempt(request.id, { ...chat, inputBytes: -1 }, now)).toBe(false);
    const attempts = await Promise.all([repo.reserveAttempt(request.id, chat, now), repo.reserveAttempt(request.id, chat, now)]);
    expect(attempts.sort()).toEqual([false, true]);
    expect(await new PgAssistantRepository(pool).reserveAttempt(request.id, chat, now)).toBe(false);
    expect(await repo.reserveAttempt(request.id, { ...chat, kind: 'embedding' }, later(180_000))).toBe(false);
    await repo.setMode(scope.chatId, scope.threadId, 'off', now);
    expect(await repo.reserveAttempt(request.id, { ...chat, kind: 'embedding' }, now)).toBe(false);
  });

  it('enforces total physical input bytes across different admitted requests', async () => {
    const repo = new PgAssistantRepository(pool);
    for (let i = 0; i < 16; i++) {
      const request = await accepted(repo, { messageId: 100 + i, scope: { ...scope, userId: 1000 + i } });
      expect(await repo.reserveAttempt(request.id, { kind: 'chat', inputBytes: 65_536, maxOutputTokens: 1200 }, now)).toBe(true);
      expect(await repo.reserveAttempt(request.id, { kind: 'embedding', inputBytes: 65_536, maxOutputTokens: 0 }, now)).toBe(true);
    }
    const extra = await accepted(repo, { messageId: 999, scope: { ...scope, userId: 9999 } });
    expect(await repo.reserveAttempt(extra.id, { kind: 'chat', inputBytes: 1, maxOutputTokens: 1 }, now)).toBe(false);
  });

  it('rejects expired feedback and action callbacks and keeps original context across reply', async () => {
    const repo = new PgAssistantRepository(pool);
    const root = await accepted(repo);
    const delivery = await deliver(repo, root);
    expect((await repo.admitCallback({ scope, messageId: 900, token: delivery.buttons[0]!.callbackData, now: later(15 * 60_000) })).status).toBe('expired');
    expect((await repo.admitCallback({ scope, messageId: 900, token: delivery.buttons[2]!.callbackData, now: later(24 * 60 * 60_000) })).status).toBe('expired');
    const reply = await accepted(repo, { messageId: 11, query: 'Через Docker', replyToMessageId: 900, action: 'help' });
    expect(reply.originalQuery).toBe(input.query);
    expect(reply.priorQueries).toEqual([input.query]);
    expect(reply.action).toBe('materials');
    expect(await repo.lookupContinuation(scope, 900, now)).toBeNull();
  });

  it('cancels prepared initiative when the author opts out or the source gets a reply', async () => {
    const repo = new PgAssistantRepository(pool);
    await repo.setMode(scope.chatId, scope.threadId, 'pilot', now);
    await repo.queueOffer({ scope, messageId: 10, query: 'Нужна помощь', createdAt: now, now });
    const offer = (await repo.claimDueOffers(later(300_000)))[0]!;
    await repo.bindResponse(offer.id, 900, later(300_000));
    await repo.saveResult(offer.id, { html: 'Могу помочь', buttons: [] }, later(300_000));
    await repo.setOptOut(scope.chatId, scope.userId, true, later(301_000));
    expect(await repo.claimDelivery(later(301_000))).toBeNull();
  });

  it('suppresses edited, answered, opted-out, outside-window and stale offers', async () => {
    const repo = new PgAssistantRepository(pool);
    await repo.setMode(scope.chatId, scope.threadId, 'pilot', now);
    await repo.queueOffer({ scope, messageId: 10, query: 'Нужна помощь', createdAt: now, now });
    await repo.cancelOffer(scope.chatId, 10);
    expect(await repo.claimDueOffers(later(300_000))).toEqual([]);
    await repo.queueOffer({ scope, messageId: 11, query: 'Нужна помощь', createdAt: now, now });
    await pool.query(`INSERT INTO messages(chat_id,thread_id,tg_message_id,author_id,author_name,text,reply_to_message_id,created_at) VALUES(-1001,4,12,102,'Test','Ответ',11,$1)`, [now]);
    expect(await repo.claimDueOffers(later(300_000))).toEqual([]);
    await repo.setOptOut(scope.chatId, scope.userId, true, now);
    expect(await repo.queueOffer({ scope, messageId: 13, query: 'Нужна помощь', createdAt: now, now })).toBe(false);
    await repo.setOptOut(scope.chatId, scope.userId, false, now);
    await repo.queueOffer({ scope, messageId: 14, query: 'Нужна помощь', createdAt: now, now });
    expect(await repo.claimDueOffers(later(31 * 60_000))).toEqual([]);
    const night = new Date('2026-10-21T20:00:00Z');
    expect(await repo.queueOffer({ scope, messageId: 15, query: 'Нужна помощь', createdAt: night, now: night })).toBe(false);
  });

  it('clears payloads after 24 hours and metadata after seven days without dropping settings', async () => {
    const repo = new PgAssistantRepository(pool);
    await deliver(repo, await accepted(repo));
    await repo.setOptOut(scope.chatId, scope.userId, true, now);
    await repo.cleanup(later(25 * 60 * 60_000));
    const rows = await pool.query('SELECT query, result_html, payload FROM assistant_requests');
    expect(rows.rows).toEqual([{ query: null, result_html: null, payload: null }]);
    await repo.cleanup(later(8 * 24 * 60 * 60_000));
    expect((await pool.query('SELECT * FROM assistant_requests')).rowCount).toBe(0);
    expect((await pool.query('SELECT * FROM material_requests')).rowCount).toBe(0);
    expect((await pool.query('SELECT hints_enabled FROM assistant_preferences')).rows).toEqual([{ hints_enabled: false }]);
  });

  it('terminalizes expired processing before accepting a new request from the same author', async () => {
    const repo = new PgAssistantRepository(pool);
    const stale = await accepted(repo);
    const fresh = await repo.admitMessage({ ...input, messageId: 11, now: later(180_000) });
    expect(fresh.status).toBe('accepted');
    expect(await repo.saveResult(stale.id, { html: 'late', buttons: [] }, later(180_000))).toBe(false);
    expect((await pool.query('SELECT state FROM assistant_requests WHERE id=$1', [stale.id])).rows[0]?.state).toBe('interrupted');
  });

  it('keeps a claimed offer cooldown for seven days after its actual claim', async () => {
    const repo = new PgAssistantRepository(pool);
    await repo.setMode(scope.chatId, scope.threadId, 'pilot', now);
    await repo.queueOffer({ scope, messageId: 10, query: 'Нужна помощь', createdAt: now, now });
    const offer = (await repo.claimDueOffers(later(29 * 60_000)))[0]!;
    await repo.failRequest(offer.id, later(29 * 60_000), 'test');
    const almost = later(7 * 24 * 60 * 60_000 + 60_000);
    await repo.cleanup(almost);
    expect((await pool.query('SELECT * FROM assistant_offers')).rowCount).toBe(1);
    await repo.queueOffer({ scope, messageId: 11, query: 'Нужна помощь', createdAt: almost, now: almost });
    expect(await repo.claimDueOffers(new Date(+almost + 300_000))).toEqual([]);
  });

  it('invalidates a whole owned session and prepared delivery when its source is edited', async () => {
    const repo = new PgAssistantRepository(pool);
    const first = await accepted(repo);
    const delivery = await deliver(repo, first);
    const continued = await accepted(repo, { messageId: 11, replyToMessageId: 900, query: 'Уточнение' });
    await repo.bindResponse(continued.id, 901, now);
    await repo.saveResult(continued.id, { html: 'prepared', buttons: [] }, now);
    const claimed = await repo.claimDelivery(now, continued.id);
    expect(claimed).not.toBeNull();
    expect(await repo.isRequestActive(continued.id, now)).toBe(true);
    await repo.cancelSource(scope.chatId, 10, later(1));
    expect(await repo.isRequestActive(continued.id, later(1))).toBe(false);
    expect(await repo.finishDelivery(continued.id, claimed!.leaseToken, later(1))).toBe(false);
    expect(await repo.lookupContinuation(scope, 900, later(1))).toBeNull();
    expect((await repo.admitCallback({ scope, messageId: 900, token: delivery.buttons[0]!.callbackData, now: later(1) })).status).toBe('expired');
    expect((await repo.admitCallback({ scope, messageId: 900, token: delivery.buttons[2]!.callbackData, now: later(1) })).status).toBe('expired');
  });

  it('invalidates only the matching chat and also cancels edited followups and pending offers', async () => {
    const repo = new PgAssistantRepository(pool);
    const first = await accepted(repo);
    await deliver(repo, first);
    const continued = await accepted(repo, { messageId: 11, replyToMessageId: 900, query: 'Уточнение' });
    await repo.cancelSource(-1002, 11, now);
    expect(await repo.isRequestActive(continued.id, now)).toBe(true);
    await repo.cancelSource(scope.chatId, 11, now);
    expect(await repo.isRequestActive(continued.id, now)).toBe(false);
    await repo.setMode(scope.chatId, scope.threadId, 'pilot', now);
    await repo.queueOffer({ scope, messageId: 12, query: 'Нужна помощь', createdAt: now, now });
    await repo.cancelSource(scope.chatId, 12, now);
    expect(await repo.claimDueOffers(later(300_000))).toEqual([]);
  });

  it('repairs an interrupted placeholder after restart without running AI again', async () => {
    const repo = new PgAssistantRepository(pool);
    const request = await accepted(repo);
    await repo.bindResponse(request.id, 900, now);
    await new PgAssistantRepository(pool).interruptProcessing(later(10_000));
    expect(await repo.saveResult(request.id, { html: 'late AI', buttons: [] }, later(10_001))).toBe(false);
    expect(await repo.reserveAttempt(request.id, { kind: 'chat', inputBytes: 10, maxOutputTokens: 10 }, later(10_001))).toBe(false);
    const delivery = await repo.claimDelivery(later(10_001));
    expect(delivery?.html).toContain('Обработка прервалась');
    expect(delivery?.request.responseMessageId).toBe(900);
    expect(delivery?.buttons).toEqual([]);
    expect(delivery?.payload).toBeNull();
  });

  it('keeps delivery active past computation lifetime but rejects expired or superseded leases', async () => {
    const repo = new PgAssistantRepository(pool);
    const request = await accepted(repo);
    await repo.bindResponse(request.id, 900, now);
    await repo.saveResult(request.id, { html: 'prepared', buttons: [] }, now);
    const first = (await repo.claimDelivery(now))!;
    expect(await repo.isRequestActive(request.id, now, first.leaseToken)).toBe(true);
    expect(await repo.isRequestActive(request.id, later(121_000), first.leaseToken)).toBe(false);
    const retry = (await repo.claimDelivery(later(181_000)))!;
    expect(await repo.isRequestActive(request.id, later(181_000), retry.leaseToken)).toBe(true);
    expect(await repo.isRequestActive(request.id, later(181_000), first.leaseToken)).toBe(false);
    expect(await repo.isRequestActive(request.id, later(600_000))).toBe(false);
  });

  it('does not let a late permanent failure terminate a reclaimed delivery', async () => {
    const repo = new PgAssistantRepository(pool);
    const request = await accepted(repo);
    await repo.bindResponse(request.id, 900, now);
    await repo.saveResult(request.id, { html: 'prepared', buttons: [] }, now);
    const old = (await repo.claimDelivery(now))!;
    await repo.failRequest(request.id, later(120_000), 'late-permanent-error', old.leaseToken);
    expect((await pool.query('SELECT state FROM assistant_requests WHERE id=$1', [request.id])).rows[0]?.state).toBe('delivering');
    const current = (await repo.claimDelivery(later(121_000)))!;
    await repo.failRequest(request.id, later(121_000), 'late-permanent-error', old.leaseToken);
    expect(await repo.isRequestActive(request.id, later(121_000), current.leaseToken)).toBe(true);
    await repo.failRequest(request.id, later(121_000), 'current-permanent-error', current.leaseToken);
    expect(await repo.isRequestActive(request.id, later(121_000), current.leaseToken)).toBe(false);
    expect((await pool.query('SELECT error_code FROM assistant_requests WHERE id=$1', [request.id])).rows[0]?.error_code).toBe('current-permanent-error');
  });

  it.each(['save-fail', 'claim-fail', 'save-interrupt'] as const)('serializes %s so a terminal transition cannot be resurrected', async scenario => {
    const repo = new PgAssistantRepository(pool);
    const request = await accepted(repo);
    await repo.bindResponse(request.id, 900, now);
    if (scenario === 'claim-fail') await repo.saveResult(request.id, { html: 'prepared', buttons: [] }, now);
    const paused = pauseAfterQuery(scenario === 'claim-fail' ? 'ORDER BY r.created_at LIMIT 1' : "WHERE r.id=$1 AND r.state='processing'");
    const operation = scenario === 'claim-fail' ? paused.repository.claimDelivery(now) : paused.repository.saveResult(request.id, { html: 'prepared', buttons: [] }, now);
    await paused.waiting;
    let finished = false;
    const terminal = (scenario === 'save-interrupt' ? repo.interruptProcessing(now) : repo.failRequest(request.id, now, 'test')).then(() => { finished = true; });
    try {
      await new Promise(resolve => setTimeout(resolve, 25));
      expect(finished).toBe(false);
    } finally {
      paused.release();
      await Promise.all([operation, terminal]);
    }
    const row = (await pool.query('SELECT state,result_html FROM assistant_requests WHERE id=$1', [request.id])).rows[0];
    expect(row?.state).toBe(scenario === 'save-interrupt' ? 'ready' : 'failed');
    if (scenario === 'save-interrupt') expect(row?.result_html).toBe('prepared');
  });
});
