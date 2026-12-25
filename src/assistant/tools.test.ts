import { expect, it, vi } from 'vitest';
import { createAssistantTools, type AssistantToolInput } from './tools.js';
import type { MemberRepository } from '../members.repository.js';
import type { MaterialCard } from '../materials.js';
const card: MaterialCard = { id: 'n8n', type: 'lesson', title: 'n8n <основы>', description: 'Сборка рабочих процессов n8n.', path: '/lesson/n8n' };
const materials = { url: 'https://club.example/api/bot/materials', token: 'secret' };
const input: AssistantToolInput = { action: 'materials', query: 'Найди материал n8n', ownerId: '123', chatId: -100987, threadId: 5, isPrivate: false };
function setup() {
  const complete = vi.fn().mockResolvedValue({ ids: ['material:n8n'] });
  const history = { search: vi.fn().mockResolvedValue([]), current: vi.fn().mockResolvedValue(true) };
  const members = { search: vi.fn().mockResolvedValue([{ member: { memberId: 'web:1', displayName: 'Анна', telegramUsername: 'anna_user', profileText: 'Автоматизация n8n' }, similarity: 0.9 }]), readSourceStatus: vi.fn().mockResolvedValue({ generation: 1 }), revalidateWebMatches: vi.fn().mockResolvedValue(['web:1']) } as unknown as MemberRepository;
  const embeddings = { model: 'model', embed: vi.fn().mockResolvedValue([[1, 0]]) };
  const fetchCards = vi.fn().mockResolvedValue([card]);
  const knowledge = { lookup: vi.fn().mockResolvedValue(null), current: vi.fn().mockResolvedValue(null) };
  const tools = createAssistantTools({ materials, llm: { apiKey: 'key', model: 'model' }, members, embeddings, history, knowledge, complete, fetchCards });
  return { tools, complete, history, members, embeddings, fetchCards, knowledge };
}
it('selects only known materials and renders source-owned metadata and links', async () => {
  const h = setup();
  h.complete.mockResolvedValue({ ids: ['invented', 'material:n8n'] });
  const result = await h.tools.run(input);
  expect(result.status).toBe('ok');
  expect(result.sources).toHaveLength(1);
  expect(result.html).toContain('https://club.example/lesson/n8n');
  expect(result.html).toContain('n8n &lt;основы&gt;');
  expect(result.html).not.toContain('invented');
  expect(h.complete).toHaveBeenCalledTimes(1);
  expect(h.complete.mock.calls[0]?.[1].execution).toEqual(expect.any(Object));
  expect(h.complete.mock.calls[0]?.[1].user).not.toContain('https://');
});
it('distinguishes a downloadable product from training on the same topic and rechecks its link', async () => {
  const h = setup();
  const product = { id: 'reels-studio', type: 'product', title: 'Reels Studio', description: 'Студия рилсов', path: '/products/reels-studio' };
  h.fetchCards.mockResolvedValue([{ ...card, title: 'Урок по Reels Studio' }, product]);
  h.complete.mockResolvedValue({ ids: ['material:reels-studio'] });
  const result = await h.tools.run({ ...input, query: 'Где скачать Reels Studio?' });
  const payload = JSON.parse(h.complete.mock.calls[0]![1].user);
  expect(payload.sources[1]).toMatchObject({ id: 'material:reels-studio', kind: 'product' });
  expect(result.html).toContain('https://club.example/products/reels-studio');
  expect((await h.tools.revalidate(input, result)).status).toBe('ok');
});
it('answers exact approved FAQ without AI and refuses unapproved personal entitlement claims', async () => {
  const h = setup();
  h.knowledge.lookup.mockResolvedValue({ id: 'login', question: 'Как войти', answer: 'Откройте платформу.', url: 'https://club.example/login', contentHash: 'hash', validUntil: '2099-01-01T00:00:00Z' });
  expect((await h.tools.lookupFaq('Как войти'))?.html).toContain('Откройте платформу.');
  expect(h.complete).not.toHaveBeenCalled();
  h.knowledge.lookup.mockResolvedValue(null);
  expect((await h.tools.run({ ...input, action: 'faq', query: 'Какой у меня тариф?' })).status).toBe('unavailable');
  expect(h.complete).not.toHaveBeenCalled();
});
it('never searches owner private history or mentions another topic as searched', async () => {
  const h = setup();
  const result = await h.tools.run({ ...input, action: 'history', chatId: 123, threadId: null, isPrivate: true });
  expect(result.status).toBe('unavailable');
  expect(h.history.search).not.toHaveBeenCalled();
  expect(h.complete).not.toHaveBeenCalled();
});
it('allows one web candidate, excludes the author and revalidates before rendering', async () => {
  const h = setup();
  h.complete.mockResolvedValue({ matches: [{ memberId: 'web:1', evidenceId: 'e0' }] });
  const result = await h.tools.run({ ...input, action: 'people' });
  expect(result.status).toBe('ok');
  expect(result.sources[0]).toMatchObject({ kind: 'member', id: 'web:1', evidenceId: 'e0', embeddingModel: 'model' });
  expect(h.members.search).toHaveBeenCalledWith([1, 0], 'model', 20, '123', 'web');
  expect(h.members.revalidateWebMatches).toHaveBeenCalledTimes(1);
  expect(result.html).toContain('Автоматизация n8n');
  expect(h.complete).toHaveBeenCalledTimes(1);
});
it('does not spend AI on an unready catalogue and drops revoked candidates', async () => {
  const h = setup();
  vi.mocked(h.members.readSourceStatus).mockResolvedValue(null);
  expect((await h.tools.run({ ...input, action: 'people' })).status).toBe('unavailable');
  expect(h.embeddings.embed).not.toHaveBeenCalled();
  vi.mocked(h.members.readSourceStatus).mockResolvedValue({ generation: 1 } as never);
  h.complete.mockResolvedValue({ matches: [{ memberId: 'web:1', evidenceId: 'e0' }] });
  vi.mocked(h.members.revalidateWebMatches!).mockResolvedValue([]);
  expect((await h.tools.run({ ...input, action: 'people' })).sources).toEqual([]);
});
it('labels help as proposals with actual sources and never calls matcher', async () => {
  const h = setup();
  h.complete.mockResolvedValue({ kind: 'suggestions', steps: ['Опишите входные данные.', 'Проверьте один рабочий процесс.'], ids: ['material:n8n'] });
  const result = await h.tools.run({ ...input, action: 'help' });
  expect(result.html).toContain('Предлагаю');
  expect(result.sources).toHaveLength(1);
  expect(h.embeddings.embed).not.toHaveBeenCalled();
  expect(h.complete).toHaveBeenCalledTimes(1);
});
it('permits one clarification and rejects model-supplied links, usernames and HTML', async () => {
  const h = setup();
  h.complete.mockResolvedValue({ kind: 'clarify', question: 'Что должно запускать процесс?' });
  expect((await h.tools.run({ ...input, action: 'help' })).clarification).toBe('Что должно запускать процесс?');
  for (const value of ['Откройте https://evil.example', 'Спросите @fake_user', '<b>text</b>']) {
    h.complete.mockResolvedValue({ kind: 'suggestions', steps: [value], ids: ['material:n8n'] });
    const result = await h.tools.run({ ...input, action: 'help' });
    expect(result.status).toBe('unavailable');
    expect(result.html).not.toContain(value);
  }
});
it('drops a changed source and its dependent help before retry delivery without new AI', async () => {
  const h = setup();
  h.complete.mockResolvedValue({ kind: 'suggestions', steps: ['Проверьте один шаг.'], ids: ['material:n8n'] });
  const result = await h.tools.run({ ...input, action: 'help' });
  h.fetchCards.mockResolvedValue([{ ...card, description: 'Изменено' }]);
  const revalidated = await h.tools.revalidate(input, result);
  expect(revalidated.status).toBe('unavailable');
  expect(revalidated.sources).toEqual([]);
  expect(revalidated.html).not.toContain('Проверьте');
  expect(h.complete).toHaveBeenCalledTimes(1);
});
it('rejects oversized input and contains failures without exposing provider content', async () => {
  const h = setup();
  expect((await h.tools.run({ ...input, query: 'я'.repeat(2100) })).status).toBe('clarify');
  expect(h.complete).not.toHaveBeenCalled();
  h.complete.mockRejectedValue(new Error('secret-provider-content'));
  expect((await h.tools.run(input)).html).not.toContain('secret-provider-content');
});
it('keeps semantic material queries eligible even without lexical card matches', async () => {
  const h = setup();
  const result = await h.tools.run({ ...input, query: 'Как автоматизировать рутину?' });
  expect(result.status).toBe('ok');
  expect(h.complete).toHaveBeenCalledTimes(1);
  expect(JSON.parse(h.complete.mock.calls[0]?.[1].user).sources[0].id).toBe('material:n8n');
});
it('passes original task through follow-up people and history retrieval', async () => {
  const h = setup();
  h.complete.mockResolvedValue({ matches: [] });
  await h.tools.run({ ...input, action: 'people', query: 'а без Vercel', originalQuery: 'Хочу развернуть приложение' });
  expect(h.embeddings.embed.mock.calls[0]?.[0][0]).toContain('Хочу развернуть приложение');
  await h.tools.run({ ...input, action: 'history', query: 'а без Vercel', originalQuery: 'Хочу развернуть приложение' });
  expect(h.history.search.mock.calls.at(-1)?.[0].query).toContain('Хочу развернуть приложение');
});
it('reports unavailable material fetch as unavailable rather than no results', async () => {
  const h = setup();
  h.fetchCards.mockRejectedValue(new Error('network'));
  expect((await h.tools.run(input)).status).toBe('unavailable');
  expect(h.complete).not.toHaveBeenCalled();
});
it('offers bounded general help when catalogue has no matching sources', async () => {
  const h = setup();
  h.fetchCards.mockResolvedValue([]);
  h.complete.mockResolvedValue({ kind: 'suggestions', steps: ['Опишите результат одним предложением.'], ids: [] });
  const result = await h.tools.run({ ...input, action: 'help', query: 'Как начать неизвестную задачу?' });
  expect(result.status).toBe('ok');
  expect(result.html).toContain('Предлагаю');
  expect(result.sources).toEqual([]);
});
it('keeps all bounded catalogue ids and compacts source excerpts within the model input ceiling', async () => {
  const h = setup();
  h.fetchCards.mockResolvedValue(Array.from({ length: 200 }, (_, i) => ({ ...card, id: `card${i}`, title: 'длинный заголовок '.repeat(8), description: 'описание '.repeat(65), path: `/lesson/card${i}` })));
  h.complete.mockResolvedValue({ ids: [] });
  await h.tools.run({ ...input, query: 'Помоги с рутиной' });
  const request = h.complete.mock.calls[0]?.[1];
  expect(JSON.parse(request.user).sources).toHaveLength(200);
  expect(Buffer.byteLength(request.user)).toBeLessThan(56 * 1024);
});
it('rejects model links with arbitrary domains and non-HTTP schemes', async () => {
  const h = setup();
  for (const value of ['Откройте evil.dev', 'Откройте ftp://files.example/path', 'Напишите tg:resolve?domain=name', 'Посетите пример.рф']) {
    h.complete.mockResolvedValue({ kind: 'suggestions', steps: [value], ids: [] });
    expect((await h.tools.run({ ...input, action: 'help' })).status).toBe('unavailable');
  }
});
it('does not revalidate a message outside this conversation and does not preserve its proposals', async () => {
  const h = setup();
  const result = await h.tools.revalidate(input, { action: 'help', status: 'ok', html: 'old', proposals: ['Шаг'], sources: [{ kind: 'message', id: 'message:9', title: 'История', url: 'https://t.me/c/1/9', excerpt: 'текст', chatId: -100111, threadId: 2, messageId: 9, textHash: 'x', createdAt: '2026-10-21T10:00:00Z' }] });
  expect(result.status).toBe('unavailable');
  expect(h.history.current).not.toHaveBeenCalled();
});
it('uses original history terms when the followup itself contains only a short clarification', async () => {
  const h = setup();
  await h.tools.run({ ...input, action: 'history', query: 'а?', originalQuery: 'Как деплоить приложение?' });
  expect(h.history.search).toHaveBeenCalledTimes(1);
});
it('never drops a proposal source silently when HTML escaping exceeds the message limit', async () => {
  const h = setup();
  h.fetchCards.mockResolvedValue([{ ...card, description: '&'.repeat(600) }]);
  h.complete.mockResolvedValue({ kind: 'suggestions', steps: ['x'.repeat(350), 'y'.repeat(350), 'z'.repeat(350)], ids: ['material:n8n'] });
  const result = await h.tools.run({ ...input, action: 'help' });
  expect(result.proposals?.length && result.sources.length === 0).toBeFalsy();
  expect(result.html.length).toBeLessThanOrEqual(3500);
});
it('bounds source-free proposals after HTML escaping as well as before it', async () => {
  const h = setup();
  h.fetchCards.mockResolvedValue([]);
  h.complete.mockResolvedValue({ kind: 'suggestions', steps: ['&'.repeat(350), '&'.repeat(350), '&'.repeat(350)], ids: [] });
  const result = await h.tools.run({ ...input, action: 'help' });
  expect(result.html.length).toBeLessThanOrEqual(3500);
});
