import { createHash, randomBytes, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../db/pool.js';
import { RUNTIME_DEFAULTS } from '../runtime-defaults.js';

export interface AssistantScope { chatId: number; threadId: number | null; userId: number }
export type AssistantMode = 'off' | 'invoked' | 'pilot';
export type AssistantAction = 'materials' | 'people' | 'history' | 'help' | 'faq' | 'menu' | 'offer';
export type AssistantButtonAction = AssistantAction | 'feedback-helpful' | 'feedback-unhelpful' | 'optout' | 'decline';
export interface AssistantButton { label: string; action: AssistantButtonAction; charged?: boolean }
export interface AssistantResult { html: string; buttons: AssistantButton[]; payload?: unknown }
export interface AssistantRequest {
  id: string; sessionId: string; scope: AssistantScope; sourceMessageId: number;
  query: string; originalQuery: string; priorQueries: string[]; previousQuery?: string;
  action: AssistantAction; charged: boolean; responseMessageId: number | null;
  sessionStartedAt: Date; steps: number; priorClarification?: string;
}
export type AssistantDenial = 'duplicate' | 'off' | 'expired' | 'forbidden' | 'session-limit' | 'user-limit' | 'chat-limit' | 'flood' | 'busy';
export type AssistantAdmission = { status: 'accepted'; request: AssistantRequest } | { status: AssistantDenial | 'feedback' | 'opted-out' | 'declined' };
export interface AssistantMessageInput { scope: AssistantScope; messageId: number; query: string; action: AssistantAction; charged: boolean; now: Date; replyToMessageId?: number }
export interface AssistantCallbackInput { scope: AssistantScope; messageId: number; token: string; now: Date }
export interface AssistantOfferInput { scope: AssistantScope; messageId: number; query: string; createdAt: Date; now: Date }
export interface AssistantDelivery {
  request: AssistantRequest; html: string; payload?: unknown;
  buttons: { label: string; callbackData: string }[]; leaseToken: string;
}
export interface AssistantAttempt { kind: 'chat' | 'embedding'; inputBytes: number; maxOutputTokens: number }
export interface AssistantRepository {
  getMode(chatId: number, threadId: number | null): Promise<AssistantMode | null>;
  setMode(chatId: number, threadId: number | null, mode: AssistantMode, now: Date): Promise<void>;
  setOptOut(chatId: number, userId: number, optOut: boolean, now: Date): Promise<void>;
  allowNotice(scope: AssistantScope, now: Date): Promise<boolean>;
  closeSession(scope: AssistantScope, responseMessageId: number, now: Date): Promise<boolean>;
  cancelSource(chatId: number, messageId: number, now: Date): Promise<void>;
  isRequestActive(requestId: string, now: Date, leaseToken?: string): Promise<boolean>;
  admitMessage(input: AssistantMessageInput): Promise<AssistantAdmission>;
  lookupContinuation(scope: AssistantScope, responseMessageId: number, now: Date): Promise<AssistantRequest | null>;
  admitCallback(input: AssistantCallbackInput): Promise<AssistantAdmission>;
  bindResponse(requestId: string, messageId: number, now: Date): Promise<boolean>;
  saveResult(requestId: string, result: AssistantResult, now: Date): Promise<boolean>;
  claimDelivery(now: Date, requestId?: string): Promise<AssistantDelivery | null>;
  finishDelivery(requestId: string, leaseToken: string, now: Date): Promise<boolean>;
  retryDelivery(requestId: string, leaseToken: string, now: Date, errorCode?: string, retryAfterMs?: number): Promise<boolean>;
  failRequest(requestId: string, now: Date, errorCode: string, leaseToken?: string): Promise<void>;
  interruptProcessing(now: Date): Promise<void>;
  reserveAttempt(requestId: string, attempt: AssistantAttempt, now: Date): Promise<boolean>;
  queueOffer(input: AssistantOfferInput): Promise<boolean>;
  cancelOffer(chatId: number, messageId: number): Promise<void>;
  claimDueOffers(now: Date): Promise<AssistantRequest[]>;
  cleanup(now: Date): Promise<void>;
}

// Same lock as the legacy material allowance, so old and new callers share one quota.
const LOCK_ID = 620260924;
const limits = RUNTIME_DEFAULTS.assistant;
const tokenHash = (token: string) => createHash('sha256').update(token).digest('hex');
const thread = (value: number | null) => value ?? 0;
type DbRow = Record<string, any>;
const selection = `SELECT r.*, s.original_query, s.started_at AS session_started_at,
  s.expires_at AS session_expires_at, s.charged_steps, s.version AS session_version
  FROM assistant_requests r JOIN assistant_sessions s ON s.id=r.session_id`;

export class PgAssistantRepository implements AssistantRepository {
  constructor(private readonly pool: Pool) {}

  async getMode(chatId: number, threadId: number | null): Promise<AssistantMode | null> {
    const result = await this.pool.query('SELECT mode FROM assistant_topic_settings WHERE chat_id=$1 AND thread_id=$2', [chatId, thread(threadId)]);
    return result.rows[0]?.mode ?? null;
  }

  async setMode(chatId: number, threadId: number | null, mode: AssistantMode, now: Date): Promise<void> {
    await this.locked(async client => {
      await client.query(`INSERT INTO assistant_topic_settings(chat_id,thread_id,mode,updated_at) VALUES($1,$2,$3,$4)
        ON CONFLICT(chat_id,thread_id) DO UPDATE SET mode=EXCLUDED.mode,updated_at=EXCLUDED.updated_at`, [chatId, thread(threadId), mode, now]);
      if (mode === 'off') {
        await client.query(`UPDATE assistant_requests SET state='cancelled',lease_token=NULL,updated_at=$3
          WHERE chat_id=$1 AND thread_id=$2 AND state IN ('processing','ready','delivering')`, [chatId, thread(threadId), now]);
        await client.query(`UPDATE assistant_offers SET state='cancelled' WHERE chat_id=$1 AND thread_id=$2 AND state='pending'`, [chatId, thread(threadId)]);
        await client.query('UPDATE assistant_sessions SET expires_at=LEAST(expires_at,$3) WHERE chat_id=$1 AND thread_id=$2', [chatId, thread(threadId), now]);
      }
    });
  }

  async setOptOut(chatId: number, userId: number, optOut: boolean, now: Date): Promise<void> {
    await this.locked(async client => { await this.preference(client, chatId, userId, optOut, now); });
  }

  async allowNotice(scope: AssistantScope, now: Date): Promise<boolean> {
    return this.locked(async client => {
      if (!await this.freeAllowance(client, scope, now)) return false;
      await client.query('INSERT INTO assistant_notices(chat_id,thread_id,user_id,created_at) VALUES($1,$2,$3,$4)', [scope.chatId, thread(scope.threadId), scope.userId, now]);
      return true;
    });
  }

  async closeSession(scope: AssistantScope, responseMessageId: number, now: Date): Promise<boolean> {
    return this.locked(async client => {
      const row = await this.continuation(client, scope, responseMessageId);
      if (!row || row.session_expires_at <= now) return false;
      await client.query('UPDATE assistant_sessions SET expires_at=$2 WHERE id=$1', [row.session_id, now]);
      return true;
    });
  }

  async cancelSource(chatId: number, messageId: number, now: Date): Promise<void> {
    await this.locked(async client => {
      const sessions = (await client.query('SELECT DISTINCT session_id FROM assistant_requests WHERE chat_id=$1 AND source_message_id=$2', [chatId, messageId])).rows.map(row => row.session_id);
      if (sessions.length) {
        await client.query(`UPDATE assistant_sessions SET expires_at=LEAST(expires_at,$2),version=version+1 WHERE id=ANY($1::uuid[])`, [sessions, now]);
        await client.query(`UPDATE assistant_requests SET state='cancelled',lease_token=NULL,updated_at=$2,error_code='source-edited'
          WHERE session_id=ANY($1::uuid[]) AND state IN ('processing','ready','delivering')`, [sessions, now]);
        await client.query(`UPDATE assistant_actions a SET expires_at=LEAST(a.expires_at,$2) FROM assistant_requests r
          WHERE a.request_id=r.id AND r.session_id=ANY($1::uuid[])`, [sessions, now]);
      }
      await client.query(`UPDATE assistant_offers SET state='cancelled' WHERE chat_id=$1 AND source_message_id=$2 AND state='pending'`, [chatId, messageId]);
    });
  }

  async isRequestActive(requestId: string, now: Date, leaseToken?: string): Promise<boolean> {
    const found = await this.pool.query(`SELECT 1 FROM assistant_requests r WHERE r.id=$1
      AND ($3::uuid IS NULL OR (r.state='delivering' AND r.lease_token=$3 AND r.lease_until>$2))
      AND ((r.state='processing' AND r.created_at>$2::timestamptz-interval '${limits.requestLifetimeMs} milliseconds')
        OR (r.state IN ('ready','delivering') AND r.delivery_expires_at>$2))
      AND NOT EXISTS(SELECT 1 FROM assistant_topic_settings t WHERE t.chat_id=r.chat_id AND t.thread_id=r.thread_id AND t.mode='off')
      AND (r.action<>'offer' OR (
        EXISTS(SELECT 1 FROM assistant_topic_settings t WHERE t.chat_id=r.chat_id AND t.thread_id=r.thread_id AND t.mode='pilot')
        AND NOT EXISTS(SELECT 1 FROM assistant_preferences p WHERE p.chat_id=r.chat_id AND p.user_id=r.user_id AND p.hints_enabled=false)))`, [requestId, now, leaseToken ?? null]);
    return Boolean(found.rowCount);
  }

  async admitMessage(input: AssistantMessageInput): Promise<AssistantAdmission> {
    return this.locked(async client => {
      if ((await client.query(`SELECT 1 FROM assistant_requests WHERE chat_id=$1 AND source_message_id=$2 AND origin IN ('message','offer')
        UNION ALL SELECT 1 FROM material_requests WHERE chat_id=$1 AND tg_message_id=$2 LIMIT 1`, [input.scope.chatId, input.messageId])).rowCount) return { status: 'duplicate' };
      if (await this.isOff(client, input.scope)) return { status: 'off' };
      let previous: DbRow | undefined;
      if (input.replyToMessageId !== undefined) {
        previous = await this.continuation(client, input.scope, input.replyToMessageId);
        if (!previous) return { status: 'forbidden' };
        if (previous.session_expires_at <= input.now) return { status: 'expired' };
      }
      return this.createRequest(client, input, previous);
    });
  }

  async lookupContinuation(scope: AssistantScope, responseMessageId: number, now: Date): Promise<AssistantRequest | null> {
    return withTransaction(this.pool, async client => {
      const row = await this.continuation(client, scope, responseMessageId);
      if (!row || row.session_expires_at <= now || await this.isOff(client, scope)) return null;
      return this.request(client, row);
    });
  }

  async admitCallback(input: AssistantCallbackInput): Promise<AssistantAdmission> {
    return this.locked(async client => {
      const found = await client.query(`${selection} JOIN assistant_actions a ON a.request_id=r.id
        WHERE a.token_hash=$1`, [tokenHash(input.token)]);
      const row = found.rows[0];
      if (!row) return { status: 'forbidden' };
      const actionResult = await client.query('SELECT * FROM assistant_actions WHERE token_hash=$1', [tokenHash(input.token)]);
      const button = actionResult.rows[0]!;
      if (!this.sameScope(row, input.scope) || Number(row.response_message_id) !== input.messageId) return { status: 'forbidden' };
      if (button.consumed_at) return { status: 'duplicate' };
      if (button.expires_at <= input.now) return { status: 'expired' };
      if (button.action.startsWith('feedback-')) {
        if (row.feedback) return { status: 'duplicate' };
        if (row.state !== 'delivered') return { status: 'forbidden' };
        await client.query('UPDATE assistant_requests SET feedback=$2,feedback_at=$3 WHERE id=$1', [row.id, button.action.slice(9), input.now]);
        await this.consumeGroup(client, row.id, 'feedback', input.now);
        return { status: 'feedback' };
      }
      if (button.action === 'optout') {
        await this.preference(client, input.scope.chatId, input.scope.userId, true, input.now);
        await this.consumeGroup(client, row.id, 'choice', input.now);
        return { status: 'opted-out' };
      }
      if (button.action === 'decline') {
        await this.consumeGroup(client, row.id, 'choice', input.now);
        return { status: 'declined' };
      }
      if (await this.isOff(client, input.scope)) return { status: 'off' };
      if (row.session_expires_at <= input.now) return { status: 'expired' };
      if (Number(button.step_version) !== Number(row.session_version)) return { status: 'duplicate' };
      const admitted = await this.createRequest(client, {
        scope: input.scope, messageId: Number(row.source_message_id), query: row.query ?? '',
        action: button.action, charged: button.charged, now: input.now,
      }, row, 'callback');
      if (admitted.status === 'accepted') await this.consumeGroup(client, row.id, 'choice', input.now);
      return admitted;
    });
  }

  async bindResponse(requestId: string, messageId: number, now: Date): Promise<boolean> {
    const result = await this.pool.query(`UPDATE assistant_requests SET response_message_id=$2,updated_at=$3
      WHERE id=$1 AND state IN ('processing','ready') AND response_message_id IS NULL`, [requestId, messageId, now]);
    return result.rowCount === 1;
  }

  async saveResult(requestId: string, result: AssistantResult, now: Date): Promise<boolean> {
    if (!result.html || result.html.length > 16_000 || result.buttons.length > 10) return false;
    return this.locked(async client => {
      await this.expireProcessing(client, now);
      const loaded = await client.query(`${selection} WHERE r.id=$1 AND r.state='processing' AND r.created_at > $2::timestamptz-interval '${limits.requestLifetimeMs} milliseconds'`, [requestId, now]);
      const row = loaded.rows[0];
      if (!row || await this.isOff(client, { chatId: Number(row.chat_id), threadId: Number(row.thread_id), userId: Number(row.user_id) })) return false;
      const buttons: AssistantDelivery['buttons'] = [];
      for (const button of result.buttons) {
        const token = `a:${randomBytes(16).toString('base64url')}`;
        const feedback = button.action.startsWith('feedback-');
        const expiresAt = new Date(now.getTime() + (feedback ? limits.feedbackMs : limits.callbackMs));
        await client.query(`INSERT INTO assistant_actions(token_hash,request_id,step_version,action,charged,action_group,expires_at)
          VALUES($1,$2,$3,$4,$5,$6,$7)`, [tokenHash(token), requestId, row.session_version, button.action, button.charged ?? false, feedback ? 'feedback' : 'choice', expiresAt]);
        buttons.push({ label: button.label, callbackData: token });
      }
      await client.query(`UPDATE assistant_requests SET state='ready',result_html=$2,result_buttons=$3,payload=$4,
        ready_at=$5,next_attempt_at=$5,delivery_expires_at=$5::timestamptz+interval '${limits.deliveryMs} milliseconds',updated_at=$5 WHERE id=$1 AND state='processing'`,
      [requestId, result.html, JSON.stringify(buttons), JSON.stringify(result.payload ?? null), now]);
      return true;
    });
  }

  async claimDelivery(now: Date, requestId?: string): Promise<AssistantDelivery | null> {
    return this.locked(async client => {
      await this.expireProcessing(client, now);
      // Initiative must remain eligible at dispatch, even after its result was prepared.
      await client.query(`UPDATE assistant_requests r SET state='cancelled',lease_token=NULL,updated_at=$1
        WHERE r.action='offer' AND r.state IN ('ready','delivering','processing') AND (
          NOT EXISTS(SELECT 1 FROM assistant_topic_settings t WHERE t.chat_id=r.chat_id AND t.thread_id=r.thread_id AND t.mode='pilot')
          OR EXISTS(SELECT 1 FROM assistant_preferences p WHERE p.chat_id=r.chat_id AND p.user_id=r.user_id AND p.hints_enabled=false)
          OR EXISTS(SELECT 1 FROM assistant_offers o WHERE o.chat_id=r.chat_id AND o.source_message_id=r.source_message_id AND o.created_at<$1::timestamptz-interval '${limits.offerMaxAgeMs} milliseconds')
          OR EXISTS(SELECT 1 FROM messages m WHERE m.chat_id=r.chat_id AND m.thread_id=r.thread_id AND
            ((m.tg_message_id=r.source_message_id AND m.edited_at IS NOT NULL) OR (m.reply_to_message_id=r.source_message_id AND m.author_id IS DISTINCT FROM r.user_id))))`, [now]);
      if (!this.offerWindow(now)) await client.query(`UPDATE assistant_requests SET state='cancelled',lease_token=NULL,updated_at=$1 WHERE action='offer' AND state IN ('ready','delivering','processing')`, [now]);
      await client.query(`UPDATE assistant_requests SET state='expired',lease_token=NULL,updated_at=$1 WHERE
        state IN ('ready','delivering') AND delivery_expires_at <= $1`, [now]);
      const found = await client.query(`${selection} WHERE ($2::uuid IS NULL OR r.id=$2)
        AND r.delivery_expires_at>$1 AND r.result_html IS NOT NULL AND r.next_attempt_at<=$1
        AND (r.state='ready' OR (r.state='delivering' AND r.lease_until<=$1))
        AND NOT EXISTS(SELECT 1 FROM assistant_topic_settings t WHERE t.chat_id=r.chat_id AND t.thread_id=r.thread_id AND t.mode='off')
        ORDER BY r.created_at LIMIT 1`, [now, requestId ?? null]);
      const row = found.rows[0];
      if (!row) return null;
      const leaseToken = randomUUID();
      await client.query(`UPDATE assistant_requests SET state='delivering',lease_token=$2,lease_until=$3::timestamptz+interval '120 seconds',
        delivery_attempts=delivery_attempts+1,updated_at=$3 WHERE id=$1 AND (state='ready' OR (state='delivering' AND lease_until<=$3))`, [row.id, leaseToken, now]);
      return { request: await this.request(client, row), html: row.result_html, buttons: row.result_buttons ?? [], payload: row.payload, leaseToken };
    });
  }

  async finishDelivery(requestId: string, leaseToken: string, now: Date): Promise<boolean> {
    const result = await this.pool.query(`UPDATE assistant_requests SET state='delivered',delivered_at=$3,updated_at=$3,lease_token=NULL
      WHERE id=$1 AND state='delivering' AND lease_token=$2 AND lease_until>$3 AND delivery_expires_at>$3`, [requestId, leaseToken, now]);
    return result.rowCount === 1;
  }

  async retryDelivery(requestId: string, leaseToken: string, now: Date, errorCode = 'delivery-failed', retryAfterMs?: number): Promise<boolean> {
    const result = await this.pool.query(`UPDATE assistant_requests SET state='ready',lease_token=NULL,
      next_attempt_at=$3::timestamptz+GREATEST(COALESCE($5::double precision,0),LEAST(120000,5000*power(2,LEAST(delivery_attempts,5)))) * interval '1 millisecond',updated_at=$3,error_code=$4
      WHERE id=$1 AND state='delivering' AND lease_token=$2 AND lease_until>$3`, [requestId, leaseToken, now, errorCode.slice(0, 64), Number.isFinite(retryAfterMs) ? Math.max(0, retryAfterMs!) : null]);
    return result.rowCount === 1;
  }

  async failRequest(requestId: string, now: Date, errorCode: string, leaseToken?: string): Promise<void> {
    await this.locked(async client => {
      await client.query(`UPDATE assistant_requests SET state='failed',updated_at=$2,error_code=$3,lease_token=NULL
        WHERE id=$1 AND state IN ('processing','ready','delivering')
          AND ($4::uuid IS NULL OR (state='delivering' AND lease_token=$4 AND lease_until>$2))`,
      [requestId, now, errorCode.slice(0, 64), leaseToken ?? null]);
    });
  }

  async interruptProcessing(now: Date): Promise<void> {
    await this.locked(async client => {
      // Already posted placeholders can be repaired by delivery alone after a restart.
      await client.query(`UPDATE assistant_requests SET state='ready',result_html=$2,result_buttons='[]'::jsonb,payload=NULL,
        ready_at=$1,next_attempt_at=$1,delivery_expires_at=$1::timestamptz+interval '${limits.deliveryMs} milliseconds',
        updated_at=$1,error_code='interrupted',lease_token=NULL
        WHERE state='processing' AND response_message_id IS NOT NULL`, [now, 'Обработка прервалась. Начни новое обращение, если помощь ещё нужна.']);
      await client.query(`UPDATE assistant_requests SET state='interrupted',updated_at=$1,error_code='interrupted' WHERE state='processing'`, [now]);
    });
  }

  async reserveAttempt(requestId: string, attempt: AssistantAttempt, now: Date): Promise<boolean> {
    if (!Number.isSafeInteger(attempt.inputBytes) || attempt.inputBytes < 0 || attempt.inputBytes > limits.maxInputBytes
      || !Number.isSafeInteger(attempt.maxOutputTokens) || attempt.maxOutputTokens < 0 || attempt.maxOutputTokens > limits.maxOutputTokens) return false;
    return this.locked(async client => {
      await this.expireProcessing(client, now);
      const found = await client.query(`${selection} WHERE r.id=$1 AND r.state='processing' AND r.charged=true
        AND r.created_at>$2::timestamptz-interval '${limits.requestLifetimeMs} milliseconds'`, [requestId, now]);
      const row = found.rows[0];
      if (!row || await this.isOff(client, { chatId: Number(row.chat_id), threadId: Number(row.thread_id), userId: Number(row.user_id) })) return false;
      if ((await client.query('SELECT 1 FROM assistant_ai_attempts WHERE request_id=$1 AND kind=$2', [requestId, attempt.kind])).rowCount) return false;
      const counts = await client.query(`SELECT count(*) FILTER(WHERE kind='chat')::integer AS chat,
        count(*) FILTER(WHERE kind='embedding')::integer AS embedding,COALESCE(sum(input_bytes),0)::integer AS bytes
        FROM assistant_ai_attempts WHERE chat_id=$1 AND day=($2::timestamptz AT TIME ZONE 'Europe/Moscow')::date`, [row.chat_id, now]);
      const count = counts.rows[0]!;
      if (count[attempt.kind] >= (attempt.kind === 'chat' ? limits.chatAttemptsDaily : limits.embeddingAttemptsDaily) || count.bytes + attempt.inputBytes > limits.inputBytesDaily) return false;
      await client.query(`INSERT INTO assistant_ai_attempts(request_id,chat_id,kind,input_bytes,max_output_tokens,day,created_at)
        VALUES($1,$2,$3,$4,$5,($6::timestamptz AT TIME ZONE 'Europe/Moscow')::date,$6)`, [requestId, row.chat_id, attempt.kind, attempt.inputBytes, attempt.maxOutputTokens, now]);
      return true;
    });
  }

  async queueOffer(input: AssistantOfferInput): Promise<boolean> {
    if (!this.offerWindow(input.now) || input.now.getTime() - input.createdAt.getTime() > limits.offerMaxAgeMs || input.createdAt > input.now) return false;
    return this.locked(async client => {
      if (!(await client.query(`SELECT 1 FROM assistant_topic_settings WHERE chat_id=$1 AND thread_id=$2 AND mode='pilot'`, [input.scope.chatId, thread(input.scope.threadId)])).rowCount) return false;
      if ((await client.query('SELECT 1 FROM assistant_preferences WHERE chat_id=$1 AND user_id=$2 AND hints_enabled=false', [input.scope.chatId, input.scope.userId])).rowCount) return false;
      const inserted = await client.query(`INSERT INTO assistant_offers(chat_id,thread_id,user_id,source_message_id,query,created_at,due_at,state)
        VALUES($1,$2,$3,$4,$5,$6,$6::timestamptz+interval '${limits.offerDelayMs} milliseconds','pending') ON CONFLICT(chat_id,source_message_id) DO NOTHING`,
      [input.scope.chatId, thread(input.scope.threadId), input.scope.userId, input.messageId, input.query, input.createdAt]);
      return inserted.rowCount === 1;
    });
  }

  async cancelOffer(chatId: number, messageId: number): Promise<void> {
    await this.locked(async client => {
      await client.query(`UPDATE assistant_offers SET state='cancelled' WHERE chat_id=$1 AND source_message_id=$2 AND state='pending'`, [chatId, messageId]);
      await client.query(`UPDATE assistant_requests SET state='cancelled',lease_token=NULL WHERE chat_id=$1 AND source_message_id=$2 AND action='offer' AND state IN ('processing','ready','delivering')`, [chatId, messageId]);
    });
  }

  async claimDueOffers(now: Date): Promise<AssistantRequest[]> {
    return this.locked(async client => {
      await client.query(`UPDATE assistant_offers SET state='expired' WHERE state='pending' AND created_at<$1::timestamptz-interval '${limits.offerMaxAgeMs} milliseconds'`, [now]);
      if (!this.offerWindow(now)) {
        await client.query(`UPDATE assistant_offers SET state='expired' WHERE state='pending' AND due_at<=$1`, [now]);
        return [];
      }
      const candidates = await client.query(`SELECT o.* FROM assistant_offers o WHERE o.state='pending' AND o.due_at<=$1 ORDER BY o.created_at LIMIT 100`, [now]);
      const requests: AssistantRequest[] = [];
      for (const row of candidates.rows) {
        const scope = { chatId: Number(row.chat_id), threadId: Number(row.thread_id) || null, userId: Number(row.user_id) };
        const eligible = await client.query(`SELECT 1 WHERE
          EXISTS(SELECT 1 FROM assistant_topic_settings WHERE chat_id=$1 AND thread_id=$2 AND mode='pilot')
          AND NOT EXISTS(SELECT 1 FROM assistant_preferences WHERE chat_id=$1 AND user_id=$3 AND hints_enabled=false)
          AND NOT EXISTS(SELECT 1 FROM messages WHERE chat_id=$1 AND thread_id=$2 AND ((tg_message_id=$4 AND edited_at IS NOT NULL) OR (reply_to_message_id=$4 AND author_id IS DISTINCT FROM $3)))
          AND NOT EXISTS(SELECT 1 FROM assistant_requests WHERE chat_id=$1 AND user_id=$3 AND state IN ('processing','ready','delivering'))
          AND NOT EXISTS(SELECT 1 FROM assistant_requests WHERE chat_id=$1 AND source_message_id=$4 AND origin IN ('message','offer'))
          AND NOT EXISTS(SELECT 1 FROM assistant_offers WHERE chat_id=$1 AND claimed_at IS NOT NULL AND
            ((claimed_at AT TIME ZONE 'Europe/Moscow')::date=($5::timestamptz AT TIME ZONE 'Europe/Moscow')::date OR (user_id=$3 AND claimed_at>$5::timestamptz-interval '${limits.offerUserCooldownMs} milliseconds')))`,
        [scope.chatId, thread(scope.threadId), scope.userId, row.source_message_id, now]);
        if (!eligible.rowCount) {
          await client.query(`UPDATE assistant_offers SET state='cancelled' WHERE id=$1`, [row.id]);
          continue;
        }
        const admitted = await this.createRequest(client, { scope, messageId: Number(row.source_message_id), query: row.query, action: 'offer', charged: false, now }, undefined, 'offer');
        if (admitted.status !== 'accepted') continue;
        await client.query(`UPDATE assistant_offers SET state='claimed',claimed_at=$2 WHERE id=$1`, [row.id, now]);
        requests.push(admitted.request);
      }
      return requests;
    });
  }

  async cleanup(now: Date): Promise<void> {
    await this.locked(async client => {
      await client.query(`UPDATE assistant_requests SET query=NULL,result_html=NULL,result_buttons=NULL,payload=NULL
        WHERE created_at<=$1::timestamptz-interval '24 hours'`, [now]);
      await client.query(`UPDATE assistant_sessions SET original_query=NULL WHERE started_at<=$1::timestamptz-interval '24 hours'`, [now]);
      await client.query(`UPDATE assistant_offers SET query=NULL WHERE created_at<=$1::timestamptz-interval '24 hours'`, [now]);
      // Assistant reservations share the legacy allowance but retain identifiers only seven days.
      await client.query(`DELETE FROM material_requests m USING assistant_requests r,assistant_sessions s
        WHERE r.session_id=s.id AND s.started_at<=$1::timestamptz-interval '7 days' AND m.chat_id=r.chat_id
        AND m.tg_message_id=CASE WHEN r.origin='callback' THEN -r.ordinal ELSE r.source_message_id END`, [now]);
      await client.query(`DELETE FROM assistant_sessions WHERE started_at<=$1::timestamptz-interval '7 days'`, [now]);
      await client.query(`DELETE FROM assistant_offers WHERE COALESCE(claimed_at,created_at)<=$1::timestamptz-interval '7 days'`, [now]);
      await client.query(`DELETE FROM assistant_notices WHERE created_at<=$1::timestamptz-interval '7 days'`, [now]);
    });
  }

  private async locked<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    return withTransaction(this.pool, async client => {
      await client.query('SELECT pg_advisory_xact_lock($1)', [LOCK_ID]);
      return work(client);
    });
  }

  private async isOff(client: PoolClient, scope: AssistantScope): Promise<boolean> {
    return Boolean((await client.query(`SELECT 1 FROM assistant_topic_settings WHERE chat_id=$1 AND thread_id=$2 AND mode='off'`, [scope.chatId, thread(scope.threadId)])).rowCount);
  }

  private sameScope(row: DbRow, scope: AssistantScope): boolean {
    return Number(row.chat_id) === scope.chatId && Number(row.thread_id) === thread(scope.threadId) && Number(row.user_id) === scope.userId;
  }

  private async continuation(client: PoolClient, scope: AssistantScope, responseMessageId: number): Promise<DbRow | undefined> {
    return (await client.query(`${selection} WHERE r.chat_id=$1 AND r.thread_id=$2 AND r.user_id=$3 AND r.response_message_id=$4
      AND r.state='delivered' AND r.step_version=s.version LIMIT 1`, [scope.chatId, thread(scope.threadId), scope.userId, responseMessageId])).rows[0];
  }

  private async request(client: PoolClient, row: DbRow): Promise<AssistantRequest> {
    const prior = await client.query(`SELECT query,payload FROM assistant_requests WHERE session_id=$1 AND id<>$2 AND ordinal<$3 AND query IS NOT NULL ORDER BY ordinal DESC LIMIT 2`, [row.session_id, row.id, row.ordinal]);
    const priorQueries = prior.rows.map(r => String(r.query)).reverse();
    const clarification = prior.rows[0]?.payload?.result?.clarification ?? prior.rows[0]?.payload?.clarification;
    return {
      id: row.id, sessionId: row.session_id,
      scope: { chatId: Number(row.chat_id), threadId: Number(row.thread_id) || null, userId: Number(row.user_id) },
      sourceMessageId: Number(row.source_message_id), query: row.query ?? '', originalQuery: row.original_query ?? '', priorQueries,
      ...(priorQueries.length ? { previousQuery: priorQueries.at(-1) } : {}),
      action: row.action, charged: row.charged, responseMessageId: row.response_message_id === null ? null : Number(row.response_message_id),
      sessionStartedAt: row.session_started_at, steps: row.charged_steps,
      ...(typeof clarification === 'string' ? { priorClarification: clarification } : {}),
    };
  }

  private async createRequest(client: PoolClient, input: AssistantMessageInput, previous?: DbRow, origin = 'message'): Promise<AssistantAdmission> {
    await this.expireProcessing(client, input.now);
    if (previous && input.charged && previous.charged_steps >= limits.maxSessionSteps) return { status: 'session-limit' };
    if ((await client.query(`SELECT 1 FROM assistant_requests WHERE chat_id=$1 AND user_id=$2 AND state IN ('processing','ready','delivering')`, [input.scope.chatId, input.scope.userId])).rowCount) return { status: 'busy' };
    if (input.charged) {
      const counts = await client.query(`SELECT count(*)::integer AS total,count(*) FILTER(WHERE author_id=$2)::integer AS author FROM material_requests
        WHERE chat_id=$1 AND day=($3::timestamptz AT TIME ZONE 'Europe/Moscow')::date`, [input.scope.chatId, input.scope.userId, input.now]);
      if (counts.rows[0]!.author >= limits.userDailyLimit) return { status: 'user-limit' };
      if (counts.rows[0]!.total >= limits.chatDailyLimit) return { status: 'chat-limit' };
    } else {
      // The owned, single-use choice continues the answer already admitted; it is not a new unsolicited reply.
      if (!await this.freeAllowance(client, input.scope, input.now, origin === 'callback')) return { status: 'flood' };
    }
    const sessionId: string = previous?.session_id ?? randomUUID();
    const version = previous ? Number(previous.session_version) + 1 : 1;
    if (previous) {
      await client.query(`UPDATE assistant_sessions SET version=$2,charged_steps=charged_steps+$3 WHERE id=$1`, [sessionId, version, input.charged ? 1 : 0]);
    } else {
      await client.query(`INSERT INTO assistant_sessions(id,chat_id,thread_id,user_id,original_query,started_at,expires_at,charged_steps,version)
        VALUES($1,$2,$3,$4,$5,$6,$6::timestamptz+interval '${limits.sessionMs} milliseconds',$7,1)`, [sessionId, input.scope.chatId, thread(input.scope.threadId), input.scope.userId, input.query, input.now, input.charged ? 1 : 0]);
    }
    const id = randomUUID();
    const inserted = await client.query(`INSERT INTO assistant_requests(id,session_id,chat_id,thread_id,user_id,source_message_id,origin,action,charged,query,step_version,state,created_at,updated_at)
      VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,'processing',$12,$12) RETURNING ordinal`,
    [id, sessionId, input.scope.chatId, thread(input.scope.threadId), input.scope.userId, input.messageId, origin,
      previous && input.replyToMessageId !== undefined && previous.action !== 'menu' && previous.action !== 'offer' ? previous.action : input.action, input.charged, input.query, version, input.now]);
    if (input.charged) await client.query(`INSERT INTO material_requests(chat_id,tg_message_id,author_id,day,created_at)
      VALUES($1,$2,$3,($4::timestamptz AT TIME ZONE 'Europe/Moscow')::date,$4)`,
    [input.scope.chatId, origin === 'callback' ? -Number(inserted.rows[0]!.ordinal) : input.messageId, input.scope.userId, input.now]);
    const row = (await client.query(`${selection} WHERE r.id=$1`, [id])).rows[0]!;
    return { status: 'accepted', request: await this.request(client, row) };
  }

  private async preference(client: PoolClient, chatId: number, userId: number, optOut: boolean, now: Date): Promise<void> {
    await client.query(`INSERT INTO assistant_preferences(chat_id,user_id,hints_enabled,updated_at) VALUES($1,$2,$3,$4)
      ON CONFLICT(chat_id,user_id) DO UPDATE SET hints_enabled=EXCLUDED.hints_enabled,updated_at=EXCLUDED.updated_at`, [chatId, userId, !optOut, now]);
    if (optOut) await client.query(`UPDATE assistant_offers SET state='cancelled' WHERE chat_id=$1 AND user_id=$2 AND state='pending'`, [chatId, userId]);
    if (optOut) await client.query(`UPDATE assistant_requests SET state='cancelled',lease_token=NULL,updated_at=$3 WHERE chat_id=$1 AND user_id=$2 AND action='offer' AND state IN ('processing','ready','delivering')`, [chatId, userId, now]);
  }

  private async freeAllowance(client: PoolClient, scope: AssistantScope, now: Date, skipUserCooldown = false): Promise<boolean> {
    const counts = await client.query(`SELECT count(*) FILTER(WHERE user_id=$3 AND created_at>$4::timestamptz-$5*interval '1 millisecond')::integer AS author,
      count(*) FILTER(WHERE thread_id=$2)::integer AS topic FROM (
        SELECT user_id,thread_id,created_at FROM assistant_requests WHERE chat_id=$1 AND charged=false AND created_at>$4::timestamptz-interval '1 hour'
        UNION ALL SELECT user_id,thread_id,created_at FROM assistant_notices WHERE chat_id=$1 AND created_at>$4::timestamptz-interval '1 hour'
      ) events`, [scope.chatId, thread(scope.threadId), scope.userId, now, limits.freeCooldownMs]);
    return (skipUserCooldown || counts.rows[0]!.author === 0) && counts.rows[0]!.topic < limits.freeHourlyLimit;
  }

  private async expireProcessing(client: PoolClient, now: Date): Promise<void> {
    await client.query(`UPDATE assistant_requests SET state='interrupted',lease_token=NULL,updated_at=$1,error_code='processing-expired'
      WHERE state='processing' AND created_at<=$1::timestamptz-interval '${limits.requestLifetimeMs} milliseconds'`, [now]);
  }

  private async consumeGroup(client: PoolClient, requestId: string, group: string, now: Date): Promise<void> {
    await client.query('UPDATE assistant_actions SET consumed_at=$3 WHERE request_id=$1 AND action_group=$2 AND consumed_at IS NULL', [requestId, group, now]);
  }

  private offerWindow(now: Date): boolean { const hour = (now.getUTCHours() + 3) % 24; return hour >= 10 && hour < 20; }
}
