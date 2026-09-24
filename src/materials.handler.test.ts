import { Bot, Context } from 'grammy';
import type { Update } from 'grammy/types';
import { describe, expect, it, vi } from 'vitest';
import { extractMaterialRequest, registerMaterialHandlers } from './materials.handler.js';
import { registerCaptureHandlers } from './capture.js';

const now = new Date('2026-09-24T12:00:00Z');
const settings = {targetChatId:-1001,trackedThreadIds:new Set([10]),now:()=>now};
function update(text='Незаменимый, где материал про VPN?'): Update {
  return {update_id:1,message:{message_id:5,date:now.getTime()/1000,chat:{id:-1001,type:'supergroup',title:'Club'},from:{id:101,is_bot:false,first_name:'Member'},message_thread_id:10,is_topic_message:true,text}};
}
const botInfo = {id:999,is_bot:true,first_name:'Bot',username:'club_bot'} as Context['me'];
function extract(value: Update) { return extractMaterialRequest(new Context(value, {} as never, botInfo),settings); }
function privateUpdate(userId = 101, text = 'Незаменимый, где материал про VPN?'): Update {
  const value = update(text);
  value.message!.chat = {id:userId,type:'private',first_name:'Owner'};
  value.message!.from!.id = userId;
  delete value.message!.message_thread_id;
  delete value.message!.is_topic_message;
  return value;
}

describe('material invocation gate', () => {
  it('accepts name, exact mention and hashtag without requiring topic keywords', () => {
    expect(extract(update())?.query).toBe('где материал про VPN?');
    expect(extract(update('незаменимый помоги с первой публикацией приложения'))?.query).toContain('публикацией');
    for (const [text,type,length] of [['@club_bot нужен VPN','mention',9],['#помоги найти VPN','hashtag',7]] as const) {
      const u=update(text); u.message!.entities=[{type,offset:0,length}];
      expect(extract(u)).not.toBeNull();
    }
    expect(extract(update('Незаменимый!'))?.query).toBe('');
  });
  it('ignores ordinary conversation, other identities, contexts and non-original messages', () => {
    for (const text of ['Ребят, подскажите про VPN','Клуб Незаменимый','Незаменимые, привет','незаменимый_клуб','@other_bot VPN','#помогите VPN','> Незаменимый, VPN']) expect(extract(update(text))).toBeNull();
    const mutations: Array<(u: Update)=>void> = [
      u=>{u.message!.chat.id=-1002;},
      u=>{u.message!.message_thread_id=11;},
      u=>{u.message!.from!.is_bot=true;},
      u=>{u.message!.sender_chat={id:-1001,type:'supergroup',title:'Club'};},
      u=>{u.message!.forward_origin={type:'hidden_user',sender_user_name:'Someone',date:1};},
      u=>{u.message!.entities=[{type:'code',offset:0,length:11}];},
      u=>{u.message!.date-=301;},
      u=>{u.edited_message={...u.message!,edit_date:now.getTime()/1000};delete u.message;},
      u=>{u.message!.text='Незаменимый #запрос нужен VPN';u.message!.entities=[{type:'hashtag',offset:12,length:7}];},
    ];
    for (const mutate of mutations) {const u=update();mutate(u);expect(extract(u)).toBeNull();}
  });
});

function harness(adminUserId?: number | null) {
  const bot = new Bot('test-token');bot.botInfo=botInfo;
  const reserve=vi.fn().mockResolvedValue('reserved');
  const fetchCards=vi.fn().mockResolvedValue([{id:'vpn',type:'video',title:'VPN',description:'Гайд',path:'/library/vpn'}]);
  const select=vi.fn(async (_query, cards)=>cards);
  const api=vi.fn(async (_previous,method,payload)=>({ok:true,result:method==='sendMessage'?{message_id:8,chat:{id:-1001,type:'supergroup'},date:1,text:payload.text}:true}));
  bot.api.config.use(api as never);
  const next=vi.fn();
  registerMaterialHandlers(bot, {...settings,adminUserId,repository:{reserve},source:{url:'https://club.test/api/bot/materials',token:'test-token'},ai:{apiKey:'test',model:'test'},fetchCards,select});
  bot.use(next);
  return {bot,reserve,fetchCards,select,api,next};
}
describe('material reply flow', () => {
  it('does nothing costly for ordinary messages and lets capture continue', async () => {
    const h=harness();await h.bot.handleUpdate(update('Ребята, как настроить VPN?'));
    expect(h.reserve).not.toHaveBeenCalled();expect(h.fetchCards).not.toHaveBeenCalled();expect(h.select).not.toHaveBeenCalled();expect(h.next).toHaveBeenCalled();
  });
  it('acknowledges the original topic, then edits the same message with trusted links', async () => {
    const h=harness();await h.bot.handleUpdate(update());
    expect(h.fetchCards).toHaveBeenCalledTimes(1);expect(h.select).toHaveBeenCalledTimes(1);
    expect(h.api.mock.calls[0]![1]).toBe('sendMessage');
    expect(h.api.mock.calls[0]![2]).toMatchObject({chat_id:-1001,message_thread_id:10,reply_parameters:{message_id:5}});
    expect(h.api.mock.calls[1]![1]).toBe('editMessageText');
    expect(h.api.mock.calls[1]![2]).toMatchObject({message_id:8,text:expect.stringContaining('https://club.test/library/vpn')});
    expect(h.next).toHaveBeenCalled();
  });
  it('never generates again for duplicates, exhausted allowance, empty or oversized queries', async () => {
    for (const outcome of ['duplicate','user-limit','chat-limit']) {
      const h=harness();h.reserve.mockResolvedValue(outcome);await h.bot.handleUpdate(update());
      expect(h.fetchCards).not.toHaveBeenCalled();expect(h.select).not.toHaveBeenCalled();
    }
    for (const text of ['Незаменимый','Незаменимый '+ 'а'.repeat(1501)]) {
      const h=harness();await h.bot.handleUpdate(update(text));expect(h.select).not.toHaveBeenCalled();
    }
  });
  it('does not pay for AI after acknowledgement or source failure', async () => {
    const h=harness();h.api.mockRejectedValueOnce(new Error('transport'));
    await h.bot.handleUpdate(update());expect(h.fetchCards).not.toHaveBeenCalled();expect(h.select).not.toHaveBeenCalled();
    const s=harness();s.fetchCards.mockRejectedValueOnce(new Error('offline'));
    await s.bot.handleUpdate(update());expect(s.select).not.toHaveBeenCalled();
    expect(s.api.mock.calls[1]![2].text).toContain('временно недоступен');
  });
});

describe('owner-only private material search', () => {
  it('uses the shared search flow, replies only in private and does not capture private text', async () => {
    const h=harness(101);
    h.next.mockImplementation(async (_ctx, next) => next());
    const upsert=vi.fn();
    registerCaptureHandlers(h.bot, {...settings,messages:{upsert} as never});
    await h.bot.handleUpdate(privateUpdate());
    expect(h.reserve).toHaveBeenCalledWith(expect.objectContaining({chatId:101,authorId:101,messageId:5}));
    expect(h.fetchCards).toHaveBeenCalledTimes(1);
    expect(h.select).toHaveBeenCalledWith('где материал про VPN?',await h.fetchCards.mock.results[0]!.value,expect.anything());
    expect(h.api).toHaveBeenCalledTimes(2);
    expect(h.api.mock.calls[0]![2]).toMatchObject({chat_id:101,reply_parameters:{message_id:5}});
    expect(h.api.mock.calls[0]![2]).not.toHaveProperty('message_thread_id');
    expect(h.api.mock.calls[1]![2]).toMatchObject({chat_id:101,message_id:8,text:expect.stringContaining('https://club.test/library/vpn')});
    expect(h.next).toHaveBeenCalled();
    expect(upsert).not.toHaveBeenCalled();
  });

  it('silently rejects other private users and missing configuration before reserving or calling providers', async () => {
    for (const [configured,userId] of [[101,102],[null,101],[undefined,101]] as const) {
      const h=harness(configured);
      await h.bot.handleUpdate(privateUpdate(userId));
      expect(h.reserve).not.toHaveBeenCalled();
      expect(h.fetchCards).not.toHaveBeenCalled();
      expect(h.select).not.toHaveBeenCalled();
      expect(h.api).not.toHaveBeenCalled();
    }
  });

  it('keeps the original-message and explicit-invocation gates for the private owner', async () => {
    const mutations: Array<(u: Update)=>void> = [
      u=>{u.message!.text='Где материал про VPN?';},
      u=>{u.message!.from!.is_bot=true;},
      u=>{u.message!.chat.id=102;},
      u=>{u.message!.date-=301;},
      u=>{u.message!.forward_origin={type:'hidden_user',sender_user_name:'Someone',date:1};},
      u=>{u.message!.entities=[{type:'code',offset:0,length:11}];},
      u=>{u.message!.entities=[{type:'blockquote',offset:0,length:11}];},
      u=>{u.edited_message={...u.message!,edit_date:now.getTime()/1000};delete u.message;},
      u=>{u.message!.text='Незаменимый #запрос нужен VPN';u.message!.entities=[{type:'hashtag',offset:12,length:7}];},
    ];
    for (const mutate of mutations) {
      const h=harness(101);const u=privateUpdate();mutate(u);await h.bot.handleUpdate(u);
      expect(h.reserve).not.toHaveBeenCalled();expect(h.fetchCards).not.toHaveBeenCalled();expect(h.select).not.toHaveBeenCalled();
    }
  });

  it('preserves private allowance, deduplication and empty-query handling before AI', async () => {
    for (const outcome of ['duplicate','user-limit','chat-limit']) {
      const h=harness(101);h.reserve.mockResolvedValue(outcome);
      await h.bot.handleUpdate(privateUpdate());
      expect(h.reserve).toHaveBeenCalledTimes(1);
      expect(h.fetchCards).not.toHaveBeenCalled();expect(h.select).not.toHaveBeenCalled();
      if (outcome==='duplicate') expect(h.api).not.toHaveBeenCalled();
      else expect(h.api.mock.calls[0]![2].chat_id).toBe(101);
    }
    const h=harness(101);await h.bot.handleUpdate(privateUpdate(101,'Незаменимый'));
    expect(h.api.mock.calls[0]![2]).toMatchObject({chat_id:101,text:expect.stringContaining('Например:')});
    expect(h.select).not.toHaveBeenCalled();
  });
});
