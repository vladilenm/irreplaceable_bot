import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createTestPool, resetPostgres } from './test/postgres.js';
import { runMigrations } from './db/migrations.js';
import { PgMaterialRequestRepository } from './materials.repository.js';

const pool = createTestPool();
beforeEach(async () => { await resetPostgres(pool); await runMigrations(pool); });
afterAll(async () => { await pool.end(); });
const input = {chatId:-1001,messageId:10,authorId:101,now:new Date('2026-09-24T20:00:00Z')};

describe('durable material request allowance', () => {
  it('keeps private owner tests separate from the same author in the club', async () => {
    const repo = new PgMaterialRequestRepository(pool);
    for (let i=0;i<6;i++) expect(await repo.reserve({...input,chatId:101,messageId:10+i})).toBe('reserved');
    expect(await repo.reserve({...input,chatId:101,messageId:20})).toBe('user-limit');
    for (let i=0;i<6;i++) expect(await repo.reserve({...input,messageId:10+i})).toBe('reserved');
    expect(await repo.reserve({...input,messageId:20})).toBe('user-limit');
    expect(await repo.reserve({...input,chatId:101})).toBe('duplicate');
  });
  it('reserves one concurrent delivery and does not reset allowance with a new repository', async () => {
    const repo = new PgMaterialRequestRepository(pool);
    expect((await Promise.all([repo.reserve(input),repo.reserve(input)])).sort()).toEqual(['duplicate','reserved']);
    for (let i=1;i<6;i++) expect(await repo.reserve({...input,messageId:10+i})).toBe('reserved');
    expect(await new PgMaterialRequestRepository(pool).reserve({...input,messageId:20})).toBe('user-limit');
    expect(await repo.reserve(input)).toBe('duplicate');
    expect(await repo.reserve({...input,messageId:21,now:new Date('2026-09-24T21:01:00Z')})).toBe('reserved');
  });
  it('enforces the shared club budget under concurrency and isolates other chats', async () => {
    const repo = new PgMaterialRequestRepository(pool);
    const results = await Promise.all(Array.from({length:45},(_,i)=>repo.reserve({...input,messageId:100+i,authorId:1000+i})));
    expect(results.filter(r=>r==='reserved')).toHaveLength(40);
    expect(results.filter(r=>r==='chat-limit')).toHaveLength(5);
    expect(await repo.reserve({...input,chatId:-1002})).toBe('reserved');
  });
});
