import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { MaterialsConfig } from '../materials.js';
const entrySchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9_-]{0,99}$/),
  aliases: z.array(z.string().trim().min(1).max(200)).max(20),
  question: z.string().trim().min(1).max(200),
  answer: z.string().trim().min(1).max(2000),
  path: z.string().min(1).max(250).refine(path => path.startsWith('/') && !path.startsWith('//') && !path.includes('\\')),
  verifiedAt: z.string().datetime({ offset: true }),
  validUntil: z.string().datetime({ offset: true }),
}).strict().refine(entry => Date.parse(entry.validUntil) > Date.parse(entry.verifiedAt));
const catalogueSchema = z.object({ version: z.literal(1), entries: z.array(entrySchema).max(100) }).strict()
  .refine(value => new Set(value.entries.map(entry => entry.id)).size === value.entries.length);
export type KnowledgeEntry = z.infer<typeof entrySchema> & {
  url: string;
  contentHash: string;
};
export interface KnowledgeProvider {
  lookup(query: string): Promise<KnowledgeEntry | null>;
  current(id: string): Promise<KnowledgeEntry | null>;
}
function normalize(value: string): string {
  return value.toLocaleLowerCase('ru').replace(/ё/g, 'е').replace(/[^\p{L}\p{N}\s]/gu, ' ').replace(/\s+/g, ' ').trim();
}
export function createKnowledgeProvider(config: MaterialsConfig, deps: {
  fetcher?: typeof fetch;
  now?: () => Date;
} = {}): KnowledgeProvider {
  const now = deps.now ?? (() => new Date());
  const fetcher = deps.fetcher ?? fetch;
  const origin = new URL(config.url).origin;
  const endpoint = new URL('/api/bot/knowledge', origin).href;
  let cache: KnowledgeEntry[] = [];
  let loadedAt: number | null = null;
  let loading: Promise<KnowledgeEntry[]> | undefined;
  const valid = (entry: KnowledgeEntry) => Date.parse(entry.verifiedAt) <= +now() && Date.parse(entry.validUntil) > +now();
  const read = async (force = false): Promise<KnowledgeEntry[]> => {
    if (!force && loadedAt !== null && +now() - loadedAt < 5 * 60000)
      return cache.filter(valid);
    if (loading)
      return loading;
    loading = (async () => {
      cache = [];
      loadedAt = +now();
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        const response = await fetcher(endpoint, { headers: { Authorization: `Bearer ${config.token}` }, redirect: 'error', signal: AbortSignal.timeout(10000) });
        if (!response.ok || !response.body) {
          await response.body?.cancel();
          return [];
        }
        reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let size = 0;
        while (true) {
          const part = await reader.read();
          if (part.done)
            break;
          size += part.value.byteLength;
          if (size > 64 * 1024)
            throw new Error('knowledge-too-large');
          chunks.push(part.value);
        }
        const parsed = catalogueSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        cache = parsed.entries.flatMap(entry => {
          const url = new URL(entry.path, origin);
          if (url.origin !== origin || url.protocol !== 'https:' || url.username || url.password)
            return [];
          const result = { ...entry, url: url.href, contentHash: createHash('sha256').update(JSON.stringify(entry)).digest('hex') };
          return valid(result) ? [result] : [];
        });
        return cache;
      }
      catch {
        cache = [];
        return [];
      }
      finally {
        await reader?.cancel().catch(() => undefined);
        reader?.releaseLock();
      }
    })();
    try {
      return await loading;
    }
    finally {
      loading = undefined;
    }
  };
  return {
    async lookup(query) {
      const key = normalize(query);
      if (!key)
        return null;
      const matches = (await read()).filter(entry => [entry.question, ...entry.aliases].some(alias => normalize(alias) === key));
      return matches.length === 1 ? matches[0]! : null;
    },
    async current(id) { return (await read(true)).find(entry => entry.id === id) ?? null; },
  };
}
