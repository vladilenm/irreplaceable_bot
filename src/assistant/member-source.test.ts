import { expect, it, vi } from 'vitest';
vi.mock('pgvector/pg', () => ({ registerTypes: vi.fn(), toSql: () => '[vector]' }));
import { PgMemberRepository } from '../members.repository.js';
import type { Pool } from 'pg';
const vector = Array.from({ length: 1536 }, () => 0.1);
it('filters web source and current supported consent before the top20 limit', async () => {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const pool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as Pool;
  await new PgMemberRepository(pool).search(vector, 'model', 20, '10', 'web');
  const sql = query.mock.calls[0]?.[0];
  expect(sql.indexOf("m.source = 'web'")).toBeLessThan(sql.indexOf('LIMIT $5'));
  expect(sql).toContain('club.member_matching_source');
  expect(sql).toContain('consent_policy_version');
  expect(sql).toContain("date_trunc('milliseconds', s.source_updated_at) = m.source_updated_at");
});
it('revalidates only unchanged active web candidates with current source consent', async () => {
  const query = vi.fn().mockResolvedValue({ rows: [{ member_id: 'web:1', content_hash: 'hash', telegram_username: 'one_user', profile_text: 'Evidence' }] });
  const pool = { query } as unknown as Pool;
  const repo = new PgMemberRepository(pool);
  expect(await repo.revalidateWebMatches([{ memberId: 'web:1', contentHash: 'hash', telegramUsername: 'one_user', evidence: 'Evidence', embeddingModel: 'model' }], '10')).toEqual(['web:1']);
  expect(await repo.revalidateWebMatches([{ memberId: 'web:1', contentHash: 'old', telegramUsername: 'one_user', evidence: 'Evidence', embeddingModel: 'model' }], '10')).toEqual([]);
  expect(query.mock.calls[0]?.[0]).toContain('e.content_hash = m.content_hash');
  expect(query.mock.calls[0]?.[0]).toContain('club.member_matching_source');
});
it('matches the source projection normalization before shortlisting', async () => {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const pool = { connect: async () => ({ query, release: vi.fn() }) } as unknown as Pool;
  await new PgMemberRepository(pool).search(vector, 'model', 20, '10', 'web');
  const sql = query.mock.calls[0]?.[0];
  expect(sql).toContain("lower(regexp_replace(btrim(s.telegram_username), '^@', ''))");
  expect(sql).toContain("date_trunc('milliseconds', s.source_updated_at)");
});
