import { randomUUID } from 'node:crypto';
import { eq } from 'drizzle-orm';
import webpush from 'web-push';
import type { Database } from '../db/index.js';
import { pushSubscriptions } from '../db/schema.js';
import type { PushSubscriptionRow } from '../db/schema.js';

export interface PushSubscriptionInput {
  endpoint: string;
  p256dh: string;
  auth: string;
  userId?: string | null;
}

export interface PushSubscriptionRecord {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  userId: string | null;
  createdAt: string;
}

export interface PushNotificationPayload {
  title: string;
  body: string;
  url?: string;
  tag?: string;
  sessionId?: string;
  data?: Record<string, unknown>;
}

export interface SendPushResult {
  sent: number;
  failed: number;
  removed: number;
}

export interface PushSubscriptionStore {
  upsert(input: PushSubscriptionInput): Promise<PushSubscriptionRecord>;
  deleteByEndpoint(endpoint: string): Promise<boolean>;
  list(userId?: string): Promise<PushSubscriptionRecord[]>;
}

function rowToRecord(row: PushSubscriptionRow): PushSubscriptionRecord {
  return {
    id: row.id,
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    userId: row.userId ?? null,
    createdAt: row.createdAt.toISOString(),
  };
}

export class DrizzlePushSubscriptionStore implements PushSubscriptionStore {
  constructor(private readonly db: Database) {}

  async upsert(input: PushSubscriptionInput): Promise<PushSubscriptionRecord> {
    const rows = await this.db
      .insert(pushSubscriptions)
      .values({
        id: randomUUID(),
        endpoint: input.endpoint,
        p256dh: input.p256dh,
        auth: input.auth,
        userId: input.userId ?? null,
      })
      .onConflictDoUpdate({
        target: pushSubscriptions.endpoint,
        set: {
          p256dh: input.p256dh,
          auth: input.auth,
          userId: input.userId ?? null,
        },
      })
      .returning();

    const row = rows[0];
    if (!row) {
      throw new Error('Failed to save push subscription');
    }
    return rowToRecord(row);
  }

  async deleteByEndpoint(endpoint: string): Promise<boolean> {
    const deleted = await this.db
      .delete(pushSubscriptions)
      .where(eq(pushSubscriptions.endpoint, endpoint))
      .returning({ id: pushSubscriptions.id });
    return deleted.length > 0;
  }

  async list(userId?: string): Promise<PushSubscriptionRecord[]> {
    const rows = userId
      ? await this.db
          .select()
          .from(pushSubscriptions)
          .where(eq(pushSubscriptions.userId, userId))
      : await this.db.select().from(pushSubscriptions);
    return rows.map(rowToRecord);
  }
}

export class InMemoryPushSubscriptionStore implements PushSubscriptionStore {
  private readonly byEndpoint = new Map<string, PushSubscriptionRecord>();

  async upsert(input: PushSubscriptionInput): Promise<PushSubscriptionRecord> {
    const existing = this.byEndpoint.get(input.endpoint);
    const record: PushSubscriptionRecord = {
      id: existing?.id ?? randomUUID(),
      endpoint: input.endpoint,
      p256dh: input.p256dh,
      auth: input.auth,
      userId: input.userId ?? null,
      createdAt: existing?.createdAt ?? new Date().toISOString(),
    };
    this.byEndpoint.set(input.endpoint, record);
    return record;
  }

  async deleteByEndpoint(endpoint: string): Promise<boolean> {
    return this.byEndpoint.delete(endpoint);
  }

  async list(userId?: string): Promise<PushSubscriptionRecord[]> {
    const all = Array.from(this.byEndpoint.values());
    return userId ? all.filter((r) => r.userId === userId) : all;
  }
}

export interface WebPushServiceOptions {
  vapidPublicKey?: string;
  vapidPrivateKey?: string;
  vapidSubject?: string;
  store: PushSubscriptionStore;
  /** Optional custom sender for unit tests. */
  sendFn?: typeof webpush.sendNotification;
}

export class WebPushService {
  readonly isConfigured: boolean;
  private readonly vapidPublicKey?: string;
  private readonly store: PushSubscriptionStore;
  private readonly sendFn: typeof webpush.sendNotification;

  constructor(options: WebPushServiceOptions) {
    this.store = options.store;
    this.sendFn = options.sendFn ?? webpush.sendNotification.bind(webpush);
    this.vapidPublicKey = options.vapidPublicKey;

    if (options.vapidPublicKey && options.vapidPrivateKey) {
      webpush.setVapidDetails(
        options.vapidSubject ?? 'mailto:admin@agentmesh.local',
        options.vapidPublicKey,
        options.vapidPrivateKey,
      );
      this.isConfigured = true;
    } else {
      this.isConfigured = false;
    }
  }

  getPublicKey(): string | null {
    return this.isConfigured ? (this.vapidPublicKey ?? null) : null;
  }

  async subscribe(input: PushSubscriptionInput): Promise<PushSubscriptionRecord> {
    return this.store.upsert(input);
  }

  async unsubscribe(endpoint: string): Promise<boolean> {
    return this.store.deleteByEndpoint(endpoint);
  }

  async listSubscriptions(userId?: string): Promise<PushSubscriptionRecord[]> {
    return this.store.list(userId);
  }

  async sendNotification(
    payload: PushNotificationPayload,
    options: { userId?: string } = {},
  ): Promise<SendPushResult> {
    if (!this.isConfigured) {
      return { sent: 0, failed: 0, removed: 0 };
    }

    const subscriptions = await this.store.list(options.userId);
    const serialized = JSON.stringify(payload);
    let sent = 0;
    let failed = 0;
    let removed = 0;

    for (const sub of subscriptions) {
      try {
        await this.sendFn(
          {
            endpoint: sub.endpoint,
            keys: {
              p256dh: sub.p256dh,
              auth: sub.auth,
            },
          },
          serialized,
        );
        sent += 1;
      } catch (err) {
        failed += 1;
        const statusCode = (err as { statusCode?: number } | null)?.statusCode;
        if (statusCode === 404 || statusCode === 410) {
          await this.store.deleteByEndpoint(sub.endpoint);
          removed += 1;
        }
      }
    }

    return { sent, failed, removed };
  }
}
