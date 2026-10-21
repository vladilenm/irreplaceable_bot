import { afterAll, beforeEach, expect, it } from 'vitest';
import { runMigrations } from '../db/migrations.js';
import { createTestPool, resetPostgres } from '../test/postgres.js';
import { PgMemberRepository } from '../members.repository.js';
import { memberContentHash, type MemberSourceRecord } from '../members.js';
import { PgAssistantHistoryRepository } from './history.js';

const pool = createTestPool();
const now = new Date('2026-10-21T10:00:00Z');
const chatId = -100123456;
const history = new PgAssistantHistoryRepository(pool);
const vector = (first: number, second = 0) => [first, second, ...Array.from({ length: 1534 }, () => 0)];

beforeEach(async () => {
  await resetPostgres(pool);
  await runMigrations(pool);
  await pool.query('DROP SCHEMA IF EXISTS club CASCADE');
  await pool.query('CREATE SCHEMA club');
  await pool.query(`CREATE TABLE club.member_matching_source (
    telegram_user_id bigint PRIMARY KEY, telegram_username text NOT NULL,
    source_updated_at timestamptz NOT NULL, consent_policy_version text NOT NULL
  )`);
});
afterAll(async () => {
  await pool.query('DROP SCHEMA IF EXISTS club CASCADE');
  await pool.end();
});

async function message(id: number, overrides: { chat?: number; thread?: number; author?: number; text?: string; at?: Date } = {}): Promise<void> {
  await pool.query(`INSERT INTO messages (chat_id, thread_id, tg_message_id, author_id, author_name, text, created_at)
    VALUES ($1,$2,$3,$4,'Synthetic author',$5,$6)`, [overrides.chat ?? chatId, overrides.thread ?? 5, id,
    overrides.author ?? 42, overrides.text ?? 'Деплой приложения с n8n.', overrides.at ?? new Date(+now - 1000)]);
}

it('searches only current topic retained user messages and excludes request, bots, commands and known output IDs', async () => {
  await message(1);
  await message(2, { chat: -100999 });
  await message(3, { thread: 6 });
  await message(4, { at: new Date(+now - 91 * 86400000) });
  await message(5, { author: 77 });
  await message(6, { text: '/status Деплой приложения' });
  await message(7, { text: '#запрос Деплой приложения' });
  await message(8);
  await message(9);
  await message(10, { at: new Date(+now + 1000) });
  const rows = await history.search({ chatId, threadId: 5, query: 'Найди публикацию приложения', now,
    excludeMessageId: 8, botUserId: 77, excludedMessageIds: [9] });
  expect(rows.map(row => row.messageId)).toEqual([1]);
  expect(rows[0]?.url).toBe('https://t.me/c/123456/1?thread=5');
});

it('uses Russian morphology and simple tool names and invalidates an edited or deleted excerpt', async () => {
  await message(1, { text: 'Автоматизация процессов в n8n.' });
  const rows = await history.search({ chatId, threadId: 5, query: 'n8n автоматизацией', now });
  expect(rows).toHaveLength(1);
  expect(await history.current(rows[0]!, now)).toBe(true);
  await pool.query('UPDATE messages SET text=$1 WHERE tg_message_id=1', ['Отредактированный текст']);
  expect(await history.current(rows[0]!, now)).toBe(false);
  await pool.query('DELETE FROM messages WHERE tg_message_id=1');
  expect(await history.current(rows[0]!, now)).toBe(false);
});

it('filters mocks and unsupported or revoked consent before top20 and revalidates the remaining web match', async () => {
  const members = new PgMemberRepository(pool);
  const mocks: MemberSourceRecord[] = Array.from({ length: 25 }, (_, i) => ({
    source: 'mock', externalId: String(i), telegramUserId: null, displayName: `Mock ${i}`,
    telegramUsername: `mock_user_${i}`, profileText: `Mock expertise ${i}`, sourceUpdatedAt: now.toISOString(), active: true,
  }));
  const web: MemberSourceRecord = { source: 'web', externalId: '42', telegramUserId: '42', displayName: 'Web member',
    telegramUsername: 'web_user', profileText: 'Автоматизация n8n', sourceUpdatedAt: '2026-10-21T09:00:00.123Z', active: true };
  const denied: MemberSourceRecord = { ...web, externalId: '43', telegramUserId: '43', telegramUsername: 'denied_user' };
  await members.upsertCards([...mocks, web, denied]);
  for (const row of [...mocks, web, denied]) {
    await members.upsertEmbedding(`${row.source}:${row.externalId}`, 'model', memberContentHash(row), row.source === 'mock' ? vector(1) : vector(0.8, 0.2));
  }
  await pool.query(`INSERT INTO club.member_matching_source VALUES
    (42, '@WEB_User', '2026-10-21T09:00:00.123456Z', 'member-matching-v1'),
    (43, 'denied_user', '2026-10-21T09:00:00.123Z', 'unsupported')`);
  expect((await members.search(vector(1), 'model', 20, '99')).every(row => row.member.memberId.startsWith('mock:'))).toBe(true);
  expect((await members.search(vector(1), 'model', 20, '99', 'web')).map(row => row.member.memberId)).toEqual(['web:42']);
  const proof = { memberId: 'web:42', contentHash: memberContentHash(web), telegramUsername: 'web_user', evidence: 'Автоматизация n8n', embeddingModel: 'model' };
  expect(await members.revalidateWebMatches([proof], '99')).toEqual(['web:42']);
  expect(await members.revalidateWebMatches([proof], '42')).toEqual([]);
  await pool.query('DELETE FROM club.member_matching_source WHERE telegram_user_id=42');
  expect(await members.revalidateWebMatches([proof], '99')).toEqual([]);
  expect(await members.search(vector(1), 'model', 20, '99', 'web')).toEqual([]);
});
