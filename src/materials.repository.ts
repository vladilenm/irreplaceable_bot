import type { Pool } from 'pg';
import { withTransaction } from './db/pool.js';
import { RUNTIME_DEFAULTS } from './runtime-defaults.js';

export interface MaterialReservation {
  chatId: number;
  messageId: number;
  authorId: number;
  now: Date;
}
export type MaterialAllowance = 'reserved' | 'duplicate' | 'user-limit' | 'chat-limit';
export interface MaterialRequestRepository {
  reserve(input: MaterialReservation): Promise<MaterialAllowance>;
}

export class PgMaterialRequestRepository implements MaterialRequestRepository {
  constructor(private readonly pool: Pool) {}

  async reserve(input: MaterialReservation): Promise<MaterialAllowance> {
    return withTransaction(this.pool, async client => {
      // All counts and insertion see the committed result of the previous reservation.
      await client.query('SELECT pg_advisory_xact_lock($1)', [620260924]);
      const existing = await client.query(
        'SELECT 1 FROM material_requests WHERE chat_id=$1 AND tg_message_id=$2',
        [input.chatId, input.messageId],
      );
      if (existing.rowCount) return 'duplicate';
      const counts = await client.query<{ total: number; author: number }>(`
        SELECT COUNT(*)::integer AS total,
          COUNT(*) FILTER (WHERE author_id=$2)::integer AS author
        FROM material_requests
        WHERE chat_id=$1 AND day=($3::timestamptz AT TIME ZONE 'Europe/Moscow')::date
      `, [input.chatId, input.authorId, input.now]);
      if (counts.rows[0]!.author >= RUNTIME_DEFAULTS.materials.userDailyLimit) return 'user-limit';
      if (counts.rows[0]!.total >= RUNTIME_DEFAULTS.materials.chatDailyLimit) return 'chat-limit';
      await client.query(`
        INSERT INTO material_requests(chat_id,tg_message_id,author_id,day,created_at)
        VALUES ($1,$2,$3,($4::timestamptz AT TIME ZONE 'Europe/Moscow')::date,$4)
      `, [input.chatId, input.messageId, input.authorId, input.now]);
      await client.query('DELETE FROM material_requests WHERE created_at < $1::timestamptz - interval \'90 days\'', [input.now]);
      return 'reserved';
    });
  }
}
