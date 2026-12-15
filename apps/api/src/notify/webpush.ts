import { sendNotification, setVapidDetails } from "web-push";
import type { Db } from "../db/pool.js";
import type { Notifier } from "../orders/engine.js";

export interface VapidConfig { publicKey: string; privateKey: string; subject: string }

/** Web Push to every device the user subscribed from (spec §5.3). Dead subscriptions are pruned. */
export class WebPushNotifier implements Notifier {
  constructor(private readonly db: Db, private readonly vapid: VapidConfig, private readonly baseUrl: string) {
    setVapidDetails(vapid.subject, vapid.publicKey, vapid.privateKey);
  }
  async approvalRequested(userId: string, a: { id: string; title: string; body: string }) {
    const { rows } = await this.db.query<{ id: string; endpoint: string; keys: { p256dh: string; auth: string } }>(
      "SELECT id, endpoint, keys FROM push_subscriptions WHERE user_id = $1", [userId]);
    const payload = JSON.stringify({ title: a.title, body: a.body, url: `${this.baseUrl}/app/approve/${a.id}` });
    await Promise.all(rows.map(async (s) => {
      try {
        await sendNotification({ endpoint: s.endpoint, keys: s.keys }, payload, { TTL: 120, urgency: "high" });
      } catch (e) {
        const code = (e as { statusCode?: number }).statusCode;
        if (code === 404 || code === 410) await this.db.query("DELETE FROM push_subscriptions WHERE id = $1", [s.id]);
      }
    }));
  }
}
