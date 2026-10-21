import { expect, it, vi } from 'vitest';
import { PgAssistantHistoryRepository, historySearchTerms } from './history.js';
const now = new Date('2026-10-21T10:00:00Z');
it('keeps history inside its topic and retention window with bounded FTS data and code-owned links', async () => {
  const query = vi.fn().mockResolvedValue({ rows: [{ tg_message_id: '25', text: 'Деплой приложения на сервер.', created_at: new Date(+now - 1000) }] });
  const repository = new PgAssistantHistoryRepository({ query });
  const result = await repository.search({ chatId: -100123, threadId: 5, query: 'Найди публикацию приложения', now, excludeMessageId: 30, botUserId: 99, excludedMessageIds: [26] });
  expect(result[0]).toMatchObject({ id: '25', url: 'https://t.me/c/123/25?thread=5', excerpt: 'Деплой приложения на сервер.' });
  expect(query.mock.calls[0]?.[0]).toContain('chat_id = $1 AND thread_id = $2');
  expect(query.mock.calls[0]?.[0]).toContain('created_at >= $3');
  expect(query.mock.calls[0]?.[0]).toContain('LIMIT 20');
  expect(query.mock.calls[0]?.[0]).toContain("to_tsvector('russian'");
  expect(query.mock.calls[0]?.[1]).toEqual(expect.arrayContaining([-100123, 5, new Date(+now - 90 * 86400000), [30, 26], 99]));
  expect(result[0]?.textHash).toMatch(/^[a-f0-9]{64}$/);
});
it('does not query private chats, empty terms or invalid topic ids', async () => {
  const query = vi.fn();
  const repository = new PgAssistantHistoryRepository({ query });
  expect(await repository.search({ chatId: 123, threadId: 5, query: 'деплой', now })).toEqual([]);
  expect(await repository.search({ chatId: -100123, threadId: 0, query: 'деплой', now })).toEqual([]);
  expect(await repository.search({ chatId: -100123, threadId: 5, query: 'Найди мне пожалуйста', now })).toEqual([]);
  expect(query).not.toHaveBeenCalled();
});
it('limits lexemes and expands only a fixed dictionary while excluding bot-like source records', () => {
  expect(historySearchTerms('найди как публикация приложения')).toMatchObject({ terms: ['публикация', 'приложения'], expanded: expect.arrayContaining(['деплой']) });
  expect(historySearchTerms(Array.from({ length: 40 }, (_, i) => 'term' + i).join(' ')).terms).toHaveLength(12);
});
it('limits complete excerpts, including ellipses, to one thousand characters', async () => {
  const query = vi.fn().mockResolvedValue({ rows: [{ tg_message_id: '25', text: 'x'.repeat(200) + ' Деплой ' + 'x'.repeat(2000), created_at: now }] });
  const result = await new PgAssistantHistoryRepository({ query }).search({ chatId: -100123, threadId: 5, query: 'деплой', now });
  expect(result[0]?.excerpt.length).toBeLessThanOrEqual(1000);
});
