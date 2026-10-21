import { createHash } from 'node:crypto';
import type { Queryable } from '../db/types.js';
export interface HistorySearchInput {
  chatId: number;
  threadId: number;
  query: string;
  now: Date;
  excludeMessageId?: number;
  botUserId?: number;
  excludedMessageIds?: readonly number[];
}
export interface HistorySource {
  id: string;
  chatId: number;
  threadId: number;
  messageId: number;
  url: string;
  excerpt: string;
  textHash: string;
  createdAt: string;
}
export interface AssistantHistoryRepository {
  search(input: HistorySearchInput): Promise<HistorySource[]>;
  current(source: HistorySource, now: Date): Promise<boolean>;
}
const STOP = new Set('найди найти ищу поиск поищи мне пожалуйста помоги помощь где как что это тут там мы уже обсуждали обсуждение материал материалы запись записи кто может клуб в на о об с со из у и а или для про по эту этот такой такое нужна нужен нужно надо хочу хочу бы'.split(' '));
const DICTIONARY: Readonly<Record<string, readonly string[]>> = { публикация: ['развертывание', 'деплой'], публикацию: ['развертывание', 'деплой'], развертывание: ['публикация', 'деплой'], деплой: ['развертывание', 'публикация'], распознавание: ['транскрибация'], транскрибация: ['распознавание', 'речи'] };
export function historySearchTerms(query: string): {
  terms: string[];
  expanded: string[];
} {
  const terms = [...new Set((query.toLocaleLowerCase('ru').replace(/ё/g, 'е').match(/[\p{L}\p{N}][\p{L}\p{N}_+-]*/gu) ?? []).filter(term => term.length > 1 && !STOP.has(term)))].slice(0, 12);
  return { terms, expanded: [...new Set(terms.flatMap(term => DICTIONARY[term] ?? []))].filter(term => !terms.includes(term)).slice(0, 8) };
}
function scope(chatId: number, threadId: number): boolean {
  return Number.isSafeInteger(chatId) && /^-100[1-9]\d*$/.test(String(chatId)) && Number.isSafeInteger(threadId) && threadId > 0;
}
const hash = (text: string) => createHash('sha256').update(text).digest('hex');
export class PgAssistantHistoryRepository implements AssistantHistoryRepository {
  constructor(private readonly db: Queryable) { }
  async search(input: HistorySearchInput): Promise<HistorySource[]> {
    if (!scope(input.chatId, input.threadId))
      return [];
    const { terms, expanded } = historySearchTerms(input.query);
    if (!terms.length)
      return [];
    const excluded = [...new Set([...(input.excludeMessageId ? [input.excludeMessageId] : []), ...(input.excludedMessageIds ?? [])])].filter(Number.isSafeInteger).slice(0, 100);
    const sqlTerms = [...terms, ...expanded].map(term => term.replace(/[^\p{L}\p{N}_]/gu, '')).filter(Boolean).join(' | ');
    if (!sqlTerms)
      return [];
    const result = await this.db.query<{
      tg_message_id: string;
      text: string;
      created_at: Date;
    }>(`
  WITH scope AS (
   SELECT tg_message_id, text, created_at,
    (to_tsvector('russian', text) || to_tsvector('simple', text)) AS document
   FROM messages
   WHERE chat_id = $1 AND thread_id = $2 AND created_at >= $3 AND created_at <= $4
    AND NOT (tg_message_id = ANY($5::bigint[]))
    AND ($6::bigint IS NULL OR author_id IS DISTINCT FROM $6::bigint)
    AND text !~ '^\\s*/' AND text !~ '^\\s*#запрос'
  )
  SELECT tg_message_id, text, created_at FROM scope
  WHERE document @@ (to_tsquery('russian', $7) || to_tsquery('simple', $7))
  ORDER BY (document @@ (plainto_tsquery('russian', $8) || plainto_tsquery('simple', $8))) DESC,
   ts_rank(document, to_tsquery('russian', $7) || to_tsquery('simple', $7)) DESC,
   created_at DESC, tg_message_id DESC
  LIMIT 20
 `, [input.chatId, input.threadId, new Date(+input.now - 90 * 86400000), input.now, excluded, input.botUserId ?? null, sqlTerms, terms.join(' ')]);
    return result.rows.slice(0, 6).flatMap(row => {
      const messageId = Number(row.tg_message_id);
      if (!Number.isSafeInteger(messageId) || messageId < 1 || typeof row.text !== 'string' || !(row.created_at instanceof Date) || !Number.isFinite(+row.created_at))
        return [];
      const lower = row.text.toLocaleLowerCase('ru');
      const positions = [...terms, ...expanded].map(term => lower.indexOf(term)).filter(position => position >= 0);
      const start = Math.max(0, (positions.length ? Math.min(...positions) : 0) - 120);
      const excerpt = (start > 0 ? '…' : '') + row.text.slice(start, start + 998) + (row.text.length > start + 998 ? '…' : '');
      return [{ id: String(messageId), chatId: input.chatId, threadId: input.threadId, messageId, url: `https://t.me/c/${String(input.chatId).slice(4)}/${messageId}?thread=${input.threadId}`, excerpt, textHash: hash(row.text), createdAt: row.created_at.toISOString() }];
    });
  }
  async current(source: HistorySource, now: Date): Promise<boolean> {
    if (!scope(source.chatId, source.threadId))
      return false;
    const result = await this.db.query<{
      text: string;
      created_at: Date;
    }>(`SELECT text, created_at FROM messages WHERE chat_id=$1 AND thread_id=$2 AND tg_message_id=$3 AND created_at >= $4 AND created_at <= $5`, [source.chatId, source.threadId, source.messageId, new Date(+now - 90 * 86400000), now]);
    const row = result.rows[0];
    return !!row && hash(row.text) === source.textHash && row.created_at.toISOString() === source.createdAt;
  }
}
