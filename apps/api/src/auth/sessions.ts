import type { Db } from "../db/pool.js";
import { newToken, sha256 } from "./crypto.js";

export const SESSION_COOKIE = "asp_session";
const TTL_MS = 30 * 24 * 3600_000;

export class SessionService {
  constructor(private readonly db: Db, private readonly now: () => Date) {}

  async create(userId: string, userAgent?: string): Promise<{ token: string; expiresAt: Date }> {
    const token = newToken();
    const expiresAt = new Date(this.now().getTime() + TTL_MS);
    await this.db.query("INSERT INTO user_sessions (id_hash, user_id, user_agent, expires_at) VALUES ($1,$2,$3,$4)",
      [sha256(token), userId, userAgent ?? null, expiresAt]);
    return { token, expiresAt };
  }

  async resolve(token: string | undefined): Promise<string | null> {
    if (!token) return null;
    const { rows } = await this.db.query<{ user_id: string }>(
      `SELECT s.user_id FROM user_sessions s JOIN users u ON u.id = s.user_id
        WHERE s.id_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > $2 AND u.deleted_at IS NULL`, [sha256(token), this.now()]);
    return rows[0]?.user_id ?? null;
  }

  async revoke(token: string) {
    await this.db.query("UPDATE user_sessions SET revoked_at = $2 WHERE id_hash = $1", [sha256(token), this.now()]);
  }
}
