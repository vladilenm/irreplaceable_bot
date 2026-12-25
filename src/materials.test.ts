import { beforeEach, describe, expect, it, vi } from 'vitest';

const { construct, complete } = vi.hoisted(() => ({ construct: vi.fn(), complete: vi.fn() }));
vi.mock('openai', () => ({default: construct.mockImplementation(() => ({chat: {completions: {create: complete}}}))}));
import { fetchMaterials, formatMaterials, readMaterialsConfig, selectMaterials } from './materials.js';

const service = {url: 'https://club.test/api/bot/materials', token: 'test-only-materials-service-token-123456'};
const ai = {apiKey: 'test-key', model: 'test-model', baseUrl: 'https://ai.test/v1'};
const cards = [
  {id:'deploy',type:'lesson',title:'Деплой приложения',description:'Публикация приложения на сервере.',path:'/lesson/deploy'},
  {id:'vpn',type:'video',title:'Настройка VPN',description:'Видео и гайд по настройке.',path:'/library/vpn'},
] as const;
const response = (materials: unknown = cards) => Response.json({version: 1, materials});
beforeEach(() => { construct.mockClear(); complete.mockReset(); });

describe('material catalogue client', () => {
  it('stays disabled without both optional settings and rejects partial/unsafe configuration', () => {
    expect(readMaterialsConfig({})).toBeNull();
    for (const env of [
      {CLUB_MATERIALS_URL: service.url},
      {CLUB_MATERIALS_TOKEN: service.token},
      {CLUB_MATERIALS_URL:'http://club.test/api/bot/materials',CLUB_MATERIALS_TOKEN:service.token},
      {CLUB_MATERIALS_URL:'https://user:pass@club.test/api/bot/materials',CLUB_MATERIALS_TOKEN:service.token},
    ]) expect(() => readMaterialsConfig(env)).toThrow();
    expect(readMaterialsConfig({CLUB_MATERIALS_URL:service.url,CLUB_MATERIALS_TOKEN:service.token})).toEqual(service);
  });
  it('authenticates only to the configured endpoint, blocks redirects, and validates cards', async () => {
    const fetcher = vi.fn().mockResolvedValue(response());
    expect(await fetchMaterials(service, fetcher)).toEqual(cards);
    expect(fetcher).toHaveBeenCalledWith(service.url, expect.objectContaining({redirect:'error',headers:{Authorization:`Bearer ${service.token}`},signal:expect.any(AbortSignal)}));
    for (const materials of [
      [{...cards[0],path:'https://evil.test/lesson/deploy'}],
      [{...cards[0],path:'/library/deploy'}],
      [{...cards[0],id:'../secret'}],
      [cards[0], cards[0]],
      [{...cards[0],body:'private text'}],
    ]) await expect(fetchMaterials(service, vi.fn().mockResolvedValue(response(materials)))).rejects.toThrow();
  });
  it('accepts products alongside lessons and quests only at their canonical product paths', async () => {
    const product = { id: 'second-brain', type: 'product', title: 'Second Brain', description: 'Второй мозг', path: '/products/second-brain' };
    const catalogue = [...cards, { ...cards[0], type: 'quest', id: 'practice', path: '/lesson/practice' }, product];
    expect(await fetchMaterials(service, async () => response(catalogue))).toEqual(catalogue);
    for (const path of ['/lesson/second-brain', '/products/other', '/api/products/second-brain/download']) {
      await expect(fetchMaterials(service, async () => response([{ ...product, path }]))).rejects.toThrow();
    }
  });
  it('rejects oversized, unavailable and malformed responses instead of inventing an empty catalogue', async () => {
    for (const value of [
      new Response('x'.repeat(128*1024+1)),
      new Response('{}',{status:503}),
      Response.json({version:2,materials:cards}),
      response(Array.from({length:201},(_,i)=>({...cards[0],id:`id-${i}`,path:`/lesson/id-${i}`}))),
    ]) await expect(fetchMaterials(service,vi.fn().mockResolvedValue(value))).rejects.toThrow();
  });
});

describe('material selection', () => {
  it('makes one bounded AI call, ignores invented IDs, and preserves catalogue text', async () => {
    complete.mockResolvedValue({choices:[{message:{content:JSON.stringify({ids:['vpn','fake','vpn']})}}]});
    expect(await selectMaterials('Нужен VPN',cards,ai)).toEqual([cards[1]]);
    expect(complete).toHaveBeenCalledTimes(1);
    expect(construct).toHaveBeenCalledWith(expect.objectContaining({maxRetries:0,timeout:30_000}));
    expect(complete.mock.calls[0]![0]).toMatchObject({response_format:{type:'json_object'},max_completion_tokens:300});
    expect(complete.mock.calls[0]![1]).toMatchObject({signal:expect.any(AbortSignal)});
    const prompt = complete.mock.calls[0]![0].messages[1].content;
    expect(prompt).toContain('Настройка VPN');
    expect(prompt).not.toContain('/library/vpn');
  });
  it('returns no matches without repair and does not call AI for an empty catalogue', async () => {
    complete.mockResolvedValue({choices:[{message:{content:'{"ids":[]}'}}]});
    expect(await selectMaterials('Неизвестная тема',cards,ai)).toEqual([]);
    expect(await selectMaterials('Тема',[],ai)).toEqual([]);
    expect(complete).toHaveBeenCalledTimes(1);
  });
  it('rejects malformed output without retrying', async () => {
    complete.mockResolvedValue({choices:[{message:{content:'{"ids":"vpn"}'}}]});
    await expect(selectMaterials('VPN',cards,ai)).rejects.toThrow();
    expect(complete).toHaveBeenCalledTimes(1);
  });
  it('aborts a stalled response body after headers with the real SDK', async () => {
    const {default: RealOpenAI} = await vi.importActual<typeof import('openai')>('openai');
    const timeout = AbortSignal.timeout(20);
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockReturnValueOnce(timeout);
    const fetcher = vi.fn(async (_url: unknown, init: RequestInit | undefined) => new Response(new ReadableStream({
      start(controller) {
        const timer = setTimeout(() => {
          controller.enqueue(new TextEncoder().encode('{"choices":[{"message":{"content":"{\\"ids\\":[]}"}}]}'));
          controller.close();
        }, 150);
        init?.signal?.addEventListener('abort', () => {
          clearTimeout(timer);
          controller.error(new DOMException('Aborted', 'AbortError'));
        }, {once:true});
      },
    }), {headers:{'content-type':'application/json'}}));
    construct.mockImplementationOnce(options => new RealOpenAI({...options,fetch:fetcher}));
    try {
      await expect(selectMaterials('VPN',cards,ai)).rejects.toThrow();
      expect(fetcher).toHaveBeenCalledTimes(1);
      expect(timeoutSpy).toHaveBeenCalledWith(30_000);
    } finally {
      timeoutSpy.mockRestore();
    }
  });
  it('renders trusted descriptions and safe links within the Telegram limit', () => {
    const text = formatMaterials([{...cards[0],title:'<VPN> & server',description:'<b>не HTML</b>'}],service.url);
    expect(text).toContain('href="https://club.test/lesson/deploy"');
    expect(text).toContain('&lt;VPN&gt; &amp; server');
    expect(text).toContain('&lt;b&gt;не HTML&lt;/b&gt;');
    expect(formatMaterials(Array.from({length:3},()=>({...cards[0],title:'&'.repeat(160),description:'&'.repeat(400)})),service.url).length).toBeLessThanOrEqual(3500);
    expect(formatMaterials([],service.url)).toContain('Не нашёл');
  });
});
