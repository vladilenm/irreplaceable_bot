import type {
  PublishedDigest, PublishedDigestV3, PublishedDigestV4, PublishedEditorialEvent, PublishedEvent,
} from './published-digest.js';

export const RICH_MESSAGE_LIMIT_CHARACTERS = 32_768;
export const RICH_MESSAGE_LIMIT_BLOCKS = 500;

const CONFIDENCE_PRESENTATION: Record<
  PublishedEvent['confidence'],
  { marker: string; label: string }
> = {
  confirmed: { marker: '🟢', label: 'Подтверждено' },
  corroborated: { marker: '🔵', label: 'Несколько источников' },
  'single-source': { marker: '🟡', label: 'Один источник' },
  rumor: { marker: '🟠', label: 'Не подтверждено' },
};

const SOURCE_LINE_LIMIT = 3_800;
const QUOTE_LIMIT = 360;
const RICH_BLOCK_PATTERN = /<(?:h1|h2|h3|p|footer|hr|details|summary|blockquote|ul|ol|li|figure)\b/gi;

interface RichRenderProfile {
  includeLabels: boolean;
  quoteLimit: number;
  mainSourceLimit: number;
  radarSourceLimit: number;
  titleLimit: number;
  summaryLimit: number;
  whyImportantLimit: number;
  affectedLimit: number;
}

const FULL_FIELD_LIMITS = {
  titleLimit: 140,
  summaryLimit: 320,
  whyImportantLimit: 320,
  affectedLimit: 180,
};

const RICH_RENDER_PROFILES: readonly RichRenderProfile[] = [
  {
    ...FULL_FIELD_LIMITS,
    includeLabels: true,
    quoteLimit: QUOTE_LIMIT,
    mainSourceLimit: 3,
    radarSourceLimit: 1,
  },
  {
    ...FULL_FIELD_LIMITS,
    includeLabels: true,
    quoteLimit: QUOTE_LIMIT,
    mainSourceLimit: 1,
    radarSourceLimit: 1,
  },
  {
    ...FULL_FIELD_LIMITS,
    includeLabels: true,
    quoteLimit: QUOTE_LIMIT,
    mainSourceLimit: 0,
    radarSourceLimit: 0,
  },
  {
    ...FULL_FIELD_LIMITS,
    includeLabels: true,
    quoteLimit: 0,
    mainSourceLimit: 0,
    radarSourceLimit: 0,
  },
  {
    ...FULL_FIELD_LIMITS,
    includeLabels: false,
    quoteLimit: 0,
    mainSourceLimit: 0,
    radarSourceLimit: 0,
  },
  {
    includeLabels: false,
    quoteLimit: 0,
    mainSourceLimit: 0,
    radarSourceLimit: 0,
    titleLimit: 120,
    summaryLimit: 100,
    whyImportantLimit: 100,
    affectedLimit: 60,
  },
];

export function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function truncate(value: string, maximum: number): string {
  if (maximum <= 0) return '';
  const codePoints = [...value];
  return codePoints.length <= maximum
    ? value
    : `${codePoints.slice(0, maximum - 1).join('')}…`;
}

function uniqueLabels(labels: readonly string[]): string[] {
  const seen = new Set<string>();
  return labels.filter((label) => {
    const normalized = label.normalize('NFKC').toLocaleLowerCase();
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

const WORD_CHARACTER = /[\p{L}\p{N}]/u;

function titleContainsLabel(title: string, label: string): boolean {
  const normalizedTitle = title.normalize('NFKC').toLocaleLowerCase();
  const normalizedLabel = label.normalize('NFKC').toLocaleLowerCase();
  const startsWithWord = WORD_CHARACTER.test(normalizedLabel[0] ?? '');
  const endsWithWord = WORD_CHARACTER.test(normalizedLabel.at(-1) ?? '');
  let index = normalizedTitle.indexOf(normalizedLabel);

  while (index !== -1) {
    const before = normalizedTitle[index - 1];
    const after = normalizedTitle[index + normalizedLabel.length];
    const hasLeftBoundary = !startsWithWord || !before || !WORD_CHARACTER.test(before);
    const hasRightBoundary = !endsWithWord || !after || !WORD_CHARACTER.test(after);
    if (hasLeftBoundary && hasRightBoundary) return true;
    index = normalizedTitle.indexOf(normalizedLabel, index + normalizedLabel.length);
  }
  return false;
}

function eventLabels(event: PublishedEvent): string {
  return uniqueLabels([
    ...event.tags.map(({ label }) => label),
    ...event.entities
      .map(({ label }) => label)
      .filter((label) => !titleContainsLabel(event.title, label)),
  ]).map(escapeHtml).join(' · ');
}

function uniqueSources(event: PublishedEvent): PublishedEvent['sources'] {
  const seen = new Set<string>();
  return event.sources.filter((source) => {
    const normalized = new URL(source.url).toString();
    if (seen.has(normalized)) return false;
    seen.add(normalized);
    return true;
  });
}

function renderSourceLink(source: PublishedEvent['sources'][number]): string {
  const url = new URL(source.url).toString();
  return `<a href="${escapeHtml(url)}">${escapeHtml(truncate(source.label, 100))}</a>`;
}

function renderSources(event: PublishedEvent, maximumLinks: number): string | null {
  const links: string[] = [];
  for (const source of uniqueSources(event)) {
    if (links.length >= maximumLinks) break;
    const link = renderSourceLink(source);
    const candidate = `↗ ${[...links, link].join(' · ')}`;
    if ([...candidate].length <= SOURCE_LINE_LIMIT) links.push(link);
  }
  return links.length > 0 ? `↗ ${links.join(' · ')}` : null;
}

function renderQuote(event: PublishedEvent, limit: number): string {
  return `<blockquote>${escapeHtml(truncate(event.keyQuote.text, limit))}`
    + `<cite>${escapeHtml(truncate(event.keyQuote.sourceLabel, 100))}</cite></blockquote>`;
}

function renderDetailedEvent(
  event: PublishedEvent,
  index: number,
  profile: RichRenderProfile,
): string {
  const labels = profile.includeLabels ? eventLabels(event) : '';
  const sources = renderSources(event, profile.mainSourceLimit);
  const detailSummary = sources
    ? 'Подробнее · значение и источники'
    : profile.quoteLimit > 0
      ? 'Подробнее · значение и цитата'
      : 'Подробнее · значение';
  return [
    `<h3>${String(index + 1)}. ${escapeHtml(truncate(event.title, profile.titleLimit))}</h3>`,
    ...(labels ? [`<p><i>${labels}</i></p>`] : []),
    `<p><b>Суть:</b> ${escapeHtml(truncate(event.summary, profile.summaryLimit))}</p>`,
    `<details><summary>${detailSummary}</summary>`,
    `<p><b>Значение:</b> ${escapeHtml(truncate(event.whyImportant, profile.whyImportantLimit))}</p>`,
    `<p><b>Для кого:</b> ${escapeHtml(truncate(event.affected, profile.affectedLimit))}</p>`,
    ...(profile.quoteLimit > 0 ? [renderQuote(event, profile.quoteLimit)] : []),
    ...(sources ? [`<p>${sources}</p>`] : []),
    '</details>',
  ].join('\n');
}

function renderRadarEvent(event: PublishedEvent, profile: RichRenderProfile): string {
  const confidence = CONFIDENCE_PRESENTATION[event.confidence];
  const labels = profile.includeLabels ? eventLabels(event) : '';
  const metadata = [confidence.label, labels].filter(Boolean).join(' · ');
  const sources = renderSources(event, profile.radarSourceLimit);
  return `<p>${[
    `${confidence.marker} <b>${escapeHtml(truncate(event.title, profile.titleLimit))}</b>`,
    `<i>${metadata}</i>`,
    `<b>Зачем следить:</b> ${escapeHtml(truncate(
      event.whyImportant,
      profile.whyImportantLimit,
    ))}`,
    sources,
  ].filter((line): line is string => Boolean(line)).join('<br/>')}</p>`;
}

function renderFooter(digest: PublishedDigestV3, compacted: boolean): string {
  const date = new Intl.DateTimeFormat(digest.topic.language, {
    timeZone: digest.topic.timezone,
    day: 'numeric',
    month: 'short',
    year: 'numeric',
  }).format(new Date(digest.generatedAt));
  const total = digest.sourceStats.telegram.total + digest.sourceStats.web.total;
  const succeeded = digest.sourceStats.telegram.succeeded + digest.sourceStats.web.succeeded;
  return [
    `${escapeHtml(date)} · источники ${String(succeeded)}/${String(total)}`,
    ...(digest.status === 'partial' ? ['⚠️ Неполные данные'] : []),
    ...(compacted ? ['ℹ️ Часть деталей сокращена по лимиту Telegram'] : []),
  ].join('<br/>');
}

function renderDigestWithProfile(
  digest: PublishedDigestV3,
  profile: RichRenderProfile,
  compacted: boolean,
): string {
  const blocks = [
    `<h1>🗞 ${escapeHtml(digest.topic.title)}</h1>`,
    `<footer>${renderFooter(digest, compacted)}</footer>`,
    '<hr/>',
  ];

  if (digest.selectionMode === 'focus') {
    blocks.push(
      `<h2>🎯 В фокусе · ${String(digest.sections.focus.length)}</h2>`,
      '<p><i>Пояснение: информационный сигнал сегодня слабее обычного, поэтому выбраны самые релевантные проверенные события.</i></p>',
      ...digest.sections.focus.map((event, index) => renderDetailedEvent(event, index, profile)),
    );
    return blocks.join('\n');
  }

  if (digest.sections.main.length > 0) {
    blocks.push(
      `<h2>🔥 Главное · ${String(digest.sections.main.length)}</h2>`,
      ...digest.sections.main.map((event, index) => renderDetailedEvent(event, index, profile)),
    );
  }
  if (digest.sections.radar.length > 0) {
    if (digest.sections.main.length > 0) blocks.push('<hr/>');
    blocks.push(
      `<h2>📡 На радаре · ${String(digest.sections.radar.length)}</h2>`,
      ...digest.sections.radar.map((event) => renderRadarEvent(event, profile)),
    );
  }
  return blocks.join('\n');
}

export function countRichBlocks(html: string): number {
  return html.match(RICH_BLOCK_PATTERN)?.length ?? 0;
}

interface EditorialRenderProfile {
  titleLimit: number;
  bodyLimit: number;
  linkLimit: number;
  plain?: boolean;
}

const EDITORIAL_RENDER_PROFILES: readonly EditorialRenderProfile[] = [
  { titleLimit: 140, bodyLimit: 1100, linkLimit: 3 },
  { titleLimit: 140, bodyLimit: 650, linkLimit: 1 },
  { titleLimit: 120, bodyLimit: 360, linkLimit: 1 },
  { titleLimit: 100, bodyLimit: 160, linkLimit: 1 },
  { titleLimit: 60, bodyLimit: 60, linkLimit: 1, plain: true },
];

function renderEditorialEvent(
  event: PublishedEditorialEvent,
  profile: EditorialRenderProfile,
  includeMedia: boolean,
): string {
  let remaining = profile.bodyLimit;
  let links = 0;
  const renderSpans = (spans: Extract<PublishedEditorialEvent['body'][number], { type: 'paragraph' }>['spans']): string => spans.map((span) => {
    if (remaining <= 0) return '';
    const text = truncate(span.text, remaining);
    remaining -= [...text].length;
    let html = escapeHtml(text);
    if (span.bold && !profile.plain) html = `<b>${html}</b>`;
    if (span.url && links < profile.linkLimit) {
      html = `<a href="${escapeHtml(span.url)}">${html}</a>`;
      links += 1;
    }
    return html;
  }).join('');
  const blocks = [`<h3>${escapeHtml(truncate(event.title, profile.titleLimit))}</h3>`];
  for (const block of event.body) {
    if (block.type === 'paragraph') {
      const text = renderSpans(block.spans);
      if (text) blocks.push(`<p>${text}</p>`);
    } else {
      const items = block.items.map(renderSpans).filter(Boolean).map((text) => `<li>${text}</li>`);
      if (items.length > 0) blocks.push(`<ul>${items.join('')}</ul>`);
    }
  }
  // A link near the end may be outside the compacted text budget. Preserve
  // neutral attribution to the same grounded source in that case.
  if (links === 0) {
    const sourceUrl = event.body.flatMap((block) => block.type === 'paragraph' ? block.spans : block.items.flat())
      .find((span) => span.url)?.url ?? event.sources[0]!.url;
    blocks.push(`<p><a href="${escapeHtml(sourceUrl)}">Источник</a></p>`);
  }
  if (includeMedia && event.media) {
    const url = escapeHtml(event.media.url);
    blocks.push(event.media.type === 'photo'
      ? `<figure><img src="${url}"/></figure>`
      : `<figure><video src="${url}"></video></figure>`);
  }
  return blocks.join('\n');
}

function renderEditorialWithProfile(
  digest: PublishedDigestV4,
  profile: EditorialRenderProfile,
  compacted: boolean,
  includeMedia: boolean,
): string {
  const date = new Intl.DateTimeFormat(digest.topic.language, {
    timeZone: digest.topic.timezone, day: 'numeric', month: 'long', year: 'numeric',
  }).format(new Date(digest.generatedAt));
  const notes = [
    escapeHtml(date),
    ...(digest.status === 'partial' ? ['Часть источников временно недоступна.'] : []),
  ];
  return [
    `<h1>${escapeHtml(digest.topic.title)}</h1>`,
    `<footer>${notes.join('<br/>')}</footer>`,
    ...digest.items.flatMap((event) => ['<hr/>', renderEditorialEvent(event, profile, includeMedia)]),
    ...(compacted ? ['<footer>Часть текста сокращена по лимиту Telegram.</footer>'] : []),
  ].join('\n');
}

function fitsEditorialLimits(html: string): boolean {
  return Buffer.byteLength(html, 'utf8') <= RICH_MESSAGE_LIMIT_CHARACTERS
    && countRichBlocks(html) <= RICH_MESSAGE_LIMIT_BLOCKS;
}

function renderEditorialDigest(digest: PublishedDigestV4): string {
  const withMedia = renderEditorialWithProfile(digest, EDITORIAL_RENDER_PROFILES[0]!, false, true);
  if (fitsEditorialLimits(withMedia)) return withMedia;
  for (const [index, profile] of EDITORIAL_RENDER_PROFILES.entries()) {
    const html = renderEditorialWithProfile(digest, profile, index > 0, false);
    if (fitsEditorialLimits(html)) return html;
  }
  throw new Error('Telegram rich digest exceeds Rich Message limits after compaction');
}

export function renderDigestRichHtml(digest: PublishedDigest): string {
  if (digest.schemaVersion === 4) return renderEditorialDigest(digest);
  for (const [index, profile] of RICH_RENDER_PROFILES.entries()) {
    const html = renderDigestWithProfile(digest, profile, index > 0);
    if (
      [...html].length <= RICH_MESSAGE_LIMIT_CHARACTERS
      && countRichBlocks(html) <= RICH_MESSAGE_LIMIT_BLOCKS
    ) {
      return html;
    }
  }
  throw new Error('Telegram rich digest exceeds Rich Message limits after compaction');
}
