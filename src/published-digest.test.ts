import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { PublishedDigestSchema, PublishedDigestV3Schema } from './published-digest.js';

const publishedEvent = {
  eventId: 'event-openai-agents',
  title: 'OpenAI представила платформу AI-агентов',
  claimKind: 'fact',
  confidence: 'confirmed',
  summary: 'Платформа объединяет инструменты для сборки и запуска агентов.',
  whyImportant: 'Команды смогут быстрее переносить агентные сценарии в production.',
  affected: 'Продуктовые и инженерные команды',
  keyQuote: {
    text: 'Agents can now use verified tools.',
    url: 'https://openai.com/index/agents/',
    sourceLabel: 'OpenAI',
  },
  tags: [{ id: 'agents', label: 'AI-агенты' }],
  entities: [{ id: 'openai', label: 'OpenAI' }],
  sources: [
    {
      url: 'https://openai.com/index/agents/',
      label: 'OpenAI',
      role: 'primary',
    },
  ],
  publishedAt: '2026-08-31T06:00:00.000Z',
} as const;

const publishedDigestV3 = {
  schemaVersion: 3,
  digestId: '11111111-1111-4111-8111-111111111111',
  topic: {
    id: 'ai',
    title: 'AI Radar',
    language: 'ru',
    timezone: 'Europe/Moscow',
  },
  publicationDate: '2026-08-31',
  generatedAt: '2026-08-31T06:30:00.000Z',
  status: 'complete',
  selectionMode: 'standard',
  sourceStats: {
    telegram: { total: 10, succeeded: 9, skipped: 1 },
    web: { total: 5, succeeded: 5, skipped: 0 },
  },
  sections: { main: [publishedEvent], radar: [], focus: [] },
} as const;

describe('PublishedDigest v3', () => {
  it('accepts the exact canonical fixture', () => {
    expect(PublishedDigestSchema.parse(publishedDigestV3)).toEqual(publishedDigestV3);
  });

  it('rejects unknown public fields at every boundary', () => {
    expect(() => PublishedDigestSchema.parse({ ...publishedDigestV3, score: 99 })).toThrow();
    expect(() => PublishedDigestSchema.parse({
      ...publishedDigestV3,
      sections: {
        ...publishedDigestV3.sections,
        main: [{ ...publishedEvent, prompt: 'hidden' }],
      },
    })).toThrow();
  });

  it.each([
    ['unsupported schema version', { schemaVersion: 2 }],
    ['non-UUID digest id', { digestId: 'digest-1' }],
    ['non-calendar date', { publicationDate: '2026-02-30' }],
    ['non-UTC generated timestamp', { generatedAt: '2026-08-31T09:30:00+03:00' }],
  ])('rejects %s', (_name, override) => {
    expect(() => PublishedDigestSchema.parse({ ...publishedDigestV3, ...override })).toThrow();
  });

  it.each([
    'ftp://example.com/report',
    'http://localhost/report',
    'http://127.0.0.1/report',
    'http://192.168.1.10/report',
  ])('rejects a non-public source URL: %s', (url) => {
    expect(() => PublishedDigestSchema.parse({
      ...publishedDigestV3,
      sections: {
        ...publishedDigestV3.sections,
        main: [{
          ...publishedEvent,
          keyQuote: { ...publishedEvent.keyQuote, url },
          sources: [{ ...publishedEvent.sources[0], url }],
        }],
      },
    })).toThrow();
  });

  it('requires standard issues to have main or radar and no focus events', () => {
    expect(() => PublishedDigestSchema.parse({
      ...publishedDigestV3,
      sections: { main: [], radar: [], focus: [] },
    })).toThrow();
    expect(() => PublishedDigestSchema.parse({
      ...publishedDigestV3,
      sections: { main: [publishedEvent], radar: [], focus: [publishedEvent] },
    })).toThrow();
  });

  it('requires focus issues to contain one to three focus events only', () => {
    for (const focus of [[], Array.from({ length: 4 }, () => publishedEvent)]) {
      expect(() => PublishedDigestSchema.parse({
        ...publishedDigestV3,
        selectionMode: 'focus',
        sections: { main: [], radar: [], focus },
      })).toThrow();
    }
    expect(PublishedDigestV3Schema.parse({
      ...publishedDigestV3,
      selectionMode: 'focus',
      sections: { main: [], radar: [], focus: [publishedEvent] },
    }).selectionMode).toBe('focus');
  });
});

const editorialFixture = JSON.parse(readFileSync(
  new URL('../tests/fixtures/published-digest-v4.json', import.meta.url), 'utf8',
));

describe('PublishedDigest v4', () => {
  it('accepts the exact shared canonical fixture and one to eight events', () => {
    expect(PublishedDigestSchema.parse(editorialFixture)).toEqual(editorialFixture);
    expect(PublishedDigestSchema.parse({
      ...editorialFixture, items: [editorialFixture.items[0]],
    })).toEqual({ ...editorialFixture, items: [editorialFixture.items[0]] });
    const items = Array.from({ length: 8 }, (_, index) => ({
      ...editorialFixture.items[0], eventId: `event-${index}`,
    }));
    expect(PublishedDigestSchema.parse({ ...editorialFixture, items })).toEqual({
      ...editorialFixture, items,
    });
  });

  it.each([
    ['empty feed', (digest: any) => { digest.items = []; }],
    ['too many events', (digest: any) => { digest.items = Array.from({ length: 9 }, (_, i) => ({ ...digest.items[0], eventId: `event-${i}` })); }],
    ['duplicate event IDs', (digest: any) => { digest.items[1].eventId = digest.items[0].eventId; }],
    ['legacy fields', (digest: any) => { digest.selectionMode = 'standard'; }],
    ['internal event fields', (digest: any) => { digest.items[0].score = 90; }],
    ['internal span fields', (digest: any) => { digest.items[0].body[0].spans[0].prompt = 'hidden'; }],
    ['invalid topic identifier', (digest: any) => { digest.topic.id = 'AI Radar'; }],
    ['unsupported timezone', (digest: any) => { digest.topic.timezone = 'Invalid/Timezone'; }],
    ['inconsistent source totals', (digest: any) => { digest.sourceStats.web.total = 2; }],
    ['impossible calendar date', (digest: any) => { digest.publicationDate = '2026-02-30'; }],
    ['invalid calendar month/day', (digest: any) => { digest.publicationDate = '2026-99-99'; }],
    ['long title', (digest: any) => { digest.items[0].title = 'x'.repeat(141); }],
    ['missing paragraph', (digest: any) => { digest.items[0].body = [{ type: 'list', items: [[{ text: 'Source', url: digest.items[0].sources[0].url }]] }]; }],
    ['too many body blocks', (digest: any) => { digest.items[0].body = Array.from({ length: 5 }, () => digest.items[0].body[0]); }],
    ['too many paragraph spans', (digest: any) => { digest.items[0].body[0].spans.push(...Array.from({ length: 9 }, () => ({ text: 'x' }))); }],
    ['too many list items', (digest: any) => { digest.items[2].body[1].items.push([{ text: 'Three' }], [{ text: 'Four' }]); }],
    ['too many list spans', (digest: any) => { digest.items[2].body[1].items[0] = Array.from({ length: 13 }, () => ({ text: 'x' })); }],
    ['oversized body', (digest: any) => { digest.items[0].body[0].spans[0].text = 'x'.repeat(1100); }],
    ['whitespace span', (digest: any) => { digest.items[0].body[0].spans[0].text = '   '; }],
    ['missing source link', (digest: any) => { delete digest.items[0].body[0].spans[3].url; }],
    ['too many source links', (digest: any) => { digest.items[0].body[0].spans = Array.from({ length: 4 }, () => ({ text: 'source', url: digest.items[0].sources[0].url })); }],
    ['foreign body URL', (digest: any) => { digest.items[0].body[0].spans[3].url = 'https://example.org/foreign'; }],
    ['foreign media provenance', (digest: any) => { digest.items[0].media.sourceUrl = 'https://example.org/foreign'; }],
    ['foreign quote URL', (digest: any) => { digest.items[0].keyQuote.url = 'https://example.org/foreign'; }],
    ['mismatched quote label', (digest: any) => { digest.items[0].keyQuote.sourceLabel = 'Other'; }],
    ['oversized URL', (digest: any) => { digest.items[0].media.url = `https://example.com/${'x'.repeat(2048)}`; }],
  ])('rejects %s', (_name, mutate) => {
    const digest = structuredClone(editorialFixture);
    mutate(digest);
    expect(PublishedDigestSchema.safeParse(digest).success).toBe(false);
  });

  it.each([
    'http://localhost/photo.jpg', 'http://127.0.0.1/photo.jpg',
    'http://192.168.1.1/photo.jpg', 'http://[::1]/photo.jpg',
    'http://2130706433/photo.jpg', 'http://host.local/photo.jpg',
    'ftp://example.com/photo.jpg', 'https://user:password@example.com/photo.jpg',
  ])('rejects non-public or credentialed URLs in every URL field: %s', (url) => {
    for (const field of ['body', 'source', 'quote', 'media', 'mediaSource']) {
      const digest = structuredClone(editorialFixture);
      const event = digest.items[0];
      if (field === 'body') event.body[0].spans[3].url = url;
      if (field === 'source') event.sources[0].url = url;
      if (field === 'quote') event.keyQuote.url = url;
      if (field === 'media') event.media.url = url;
      if (field === 'mediaSource') event.media.sourceUrl = url;
      expect(PublishedDigestSchema.safeParse(digest).success).toBe(false);
    }
  });
});
