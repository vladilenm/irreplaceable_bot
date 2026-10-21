import { expect, it, vi } from 'vitest';
import { createKnowledgeProvider } from './knowledge.js';
const now = new Date('2026-10-21T10:00:00Z');
const config = { url: 'https://club.example/api/bot/materials', token: 'secret' };
const entry = { id: 'login', aliases: ['Как войти?'], question: 'Вход на платформу', answer: 'Войдите по ссылке.', path: '/login', verifiedAt: '2026-10-20T10:00:00Z', validUntil: '2026-10-22T10:00:00Z' };
const response = (entries: unknown[]) => new Response(JSON.stringify({ version: 1, entries }));
it('resolves exact normalized aliases using the same authenticated origin and a bounded cache', async () => {
  const fetcher = vi.fn().mockImplementation(async () => response([entry]));
  const provider = createKnowledgeProvider(config, { fetcher, now: () => now });
  expect(await provider.lookup('  КАК войти? ')).toMatchObject({ id: 'login', url: 'https://club.example/login' });
  expect(await provider.lookup('вход на платформу')).toMatchObject({ id: 'login' });
  expect(await provider.lookup('вход')).toBeNull();
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher).toHaveBeenCalledWith('https://club.example/api/bot/knowledge', expect.objectContaining({ redirect: 'error', signal: expect.any(AbortSignal), headers: { Authorization: 'Bearer secret' } }));
});
it('rejects stale, unverified, malformed and foreign-link catalogues without stale fallback', async () => {
  for (const invalid of [{ ...entry, validUntil: '2026-10-21T09:00:00Z' }, { ...entry, verifiedAt: '2026-10-23T10:00:00Z' }, { ...entry, path: '//evil.example/a' }]) {
    const provider = createKnowledgeProvider(config, { fetcher: vi.fn(async () => response([invalid])), now: () => now });
    expect(await provider.lookup('как войти')).toBeNull();
  }
  let current = now;
  const fetcher = vi.fn().mockResolvedValueOnce(response([entry])).mockRejectedValue(new Error('secret-network'));
  const provider = createKnowledgeProvider(config, { fetcher, now: () => current });
  expect(await provider.lookup('как войти')).not.toBeNull();
  current = new Date(+now + 6 * 60000);
  expect(await provider.lookup('как войти')).toBeNull();
});
it('fails closed on ambiguous exact aliases and oversized responses', async () => {
  const provider = createKnowledgeProvider(config, { fetcher: vi.fn(async () => response([entry, { ...entry, id: 'duplicate', question: 'Another' }])), now: () => now });
  expect(await provider.lookup('как войти')).toBeNull();
  const big = createKnowledgeProvider(config, { fetcher: vi.fn(async () => new Response(' '.repeat(65537))), now: () => now });
  expect(await big.lookup('как войти')).toBeNull();
});
