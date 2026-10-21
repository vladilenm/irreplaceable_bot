import { expect, it, vi } from 'vitest';
import { requestJson } from './llm.js';
import { OpenAiEmbeddingProvider } from './embeddings.js';
const { create, construct } = vi.hoisted(() => ({ create: vi.fn(), construct: vi.fn() }));
vi.mock('openai', () => ({ default: construct.mockImplementation(() => ({ chat: { completions: { create } }, embeddings: { create } })) }));
const llm = { apiKey: 'test', model: 'test' };
const request = { system: 'system', user: 'user', maxTokens: 100, schemaName: 'test', schema: { type: 'object' } };
it('uses one bounded physical JSON call and records its allowance and usage', async () => {
  create.mockResolvedValueOnce({ choices: [{ message: { content: '{"ok":true}' } }], usage: { prompt_tokens: 10, completion_tokens: 3 } });
  const beforeAttempt = vi.fn(), afterAttempt = vi.fn();
  const signal = new AbortController().signal;
  await expect(requestJson(llm, { ...request, execution: { signal, beforeAttempt, afterAttempt } })).resolves.toEqual({ ok: true });
  expect(construct).toHaveBeenLastCalledWith(expect.objectContaining({ maxRetries: 0, timeout: 30000 }));
  expect(create).toHaveBeenLastCalledWith(expect.objectContaining({ response_format: { type: 'json_object' } }), { signal: expect.any(AbortSignal) });
  expect(beforeAttempt).toHaveBeenCalledWith(expect.objectContaining({ kind: 'chat', inputBytes: expect.any(Number), maxOutputTokens: 100 }));
  expect(afterAttempt).toHaveBeenCalledWith({ kind: 'chat', outcome: 'success', usage: { inputTokens: 10, outputTokens: 3 } });
});
it('rejects oversized input before constructing an HTTP client', async () => {
  construct.mockClear();
  await expect(requestJson(llm, { ...request, user: 'x'.repeat(65536), execution: {} })).rejects.toThrow('input-too-large');
  expect(construct).not.toHaveBeenCalled();
});
it('does not retry rejected formats or invalid JSON in bounded mode', async () => {
  create.mockReset().mockRejectedValueOnce(Object.assign(new Error('format'), { status: 400 }));
  await expect(requestJson(llm, { ...request, execution: {} })).rejects.toThrow('format');
  expect(create).toHaveBeenCalledTimes(1);
});
it('bounds embedding retries, input and time and reports a physical attempt', async () => {
  const clientCreate = vi.fn().mockResolvedValue({ data: [{ index: 0, embedding: [1, 0] }] });
  const beforeAttempt = vi.fn(), afterAttempt = vi.fn();
  const provider = new OpenAiEmbeddingProvider({ apiKey: 'test', baseUrl: 'https://example.com', model: 'test', dimensions: 2, client: { embeddings: { create: clientCreate } } });
  await expect(provider.embed(['query'], { beforeAttempt, afterAttempt })).resolves.toEqual([[1, 0]]);
  expect(clientCreate).toHaveBeenCalledWith(expect.any(Object), { signal: expect.any(AbortSignal), maxRetries: 0, timeout: 15000 });
  expect(beforeAttempt).toHaveBeenCalledWith(expect.objectContaining({ kind: 'embedding', inputBytes: expect.any(Number), maxOutputTokens: 0 }));
  expect(afterAttempt).toHaveBeenCalledWith({ kind: 'embedding', outcome: 'success' });
});
