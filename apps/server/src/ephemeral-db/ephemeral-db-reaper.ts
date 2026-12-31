import {
  sanitizePgError,
  type EphemeralDbLogger,
  type EphemeralDbService,
} from './ephemeral-db-service.js';

export interface EphemeralDbReaperOptions {
  service: EphemeralDbService;
  intervalMs: number;
  orphanGraceMs: number;
  maxDropAttempts: number;
  isSessionTurnActive?: (sessionId: string) => boolean;
  now?: () => Date;
  logger?: EphemeralDbLogger;
  /** Backoff window once a lease hits maxDropAttempts (default 5 min). */
  failedBackoffMs?: number;
  /** Reclaim leases stuck in `dropping` status after a crash/restart (default 2 min). */
  staleDroppingMs?: number;
  /** Run orphan sweep every N ticks (default 5). */
  orphanSweepEveryTicks?: number;
}

export interface ReapTickResult {
  expiredChecked: number;
  dropped: number;
  slidActive: number;
  failed: number;
  orphansDetected: number;
  orphansDropped: number;
}

export class EphemeralDbReaper {
  private timer: NodeJS.Timeout | null = null;
  private inFlight = false;
  private tickCount = 0;
  private readonly getNow: () => Date;
  private readonly failedBackoffMs: number;
  private readonly staleDroppingMs: number;
  private readonly orphanSweepEveryTicks: number;
  private readonly orphanFirstSeen = new Map<string, number>();
  private readonly lastFailedAttemptAt = new Map<string, number>();

  constructor(private readonly opts: EphemeralDbReaperOptions) {
    this.getNow = opts.now ?? (() => new Date());
    this.failedBackoffMs = opts.failedBackoffMs ?? 5 * 60_000;
    this.staleDroppingMs = opts.staleDroppingMs ?? 2 * 60_000;
    this.orphanSweepEveryTicks = opts.orphanSweepEveryTicks ?? 5;
  }

  start(): void {
    if (this.timer) return;
    if (!this.opts.service.isConfigured()) return;
    this.timer = setInterval(() => {
      void this.runOnce().catch((err) => {
        this.opts.logger?.warn?.(
          { error: sanitizePgError(err) },
          'ephemeral_db_reaper_tick_error',
        );
      });
    }, this.opts.intervalMs);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async runOnce(options: { forceOrphanSweep?: boolean } = {}): Promise<ReapTickResult> {
    const result: ReapTickResult = {
      expiredChecked: 0,
      dropped: 0,
      slidActive: 0,
      failed: 0,
      orphansDetected: 0,
      orphansDropped: 0,
    };

    if (this.inFlight || !this.opts.service.isConfigured()) {
      return result;
    }
    this.inFlight = true;
    this.tickCount += 1;

    try {
      const now = this.getNow();
      const nowMs = now.getTime();
      const nowIso = now.toISOString();
      const staleDroppingBeforeIso = new Date(nowMs - this.staleDroppingMs).toISOString();

      const expired = await this.opts.service.store.listExpiredForReap(
        nowIso,
        staleDroppingBeforeIso,
      );
      result.expiredChecked = expired.length;

      for (const lease of expired) {
        // Never drop an active lease out from under an actively running turn;
        // leases already committed to `dropping` or `drop_failed` must finish tearing down.
        if (
          lease.status === 'active' &&
          lease.sessionId &&
          this.opts.isSessionTurnActive?.(lease.sessionId)
        ) {
          await this.opts.service.refreshSessionLeases(lease.sessionId);
          result.slidActive += 1;
          continue;
        }

        // Slow retry backoff once maxDropAttempts is reached
        if (lease.dropAttempts >= this.opts.maxDropAttempts) {
          const lastAttempt = this.lastFailedAttemptAt.get(lease.id) ?? 0;
          if (nowMs - lastAttempt < this.failedBackoffMs) {
            continue;
          }
        }

        const outcome = await this.opts.service.dropLease(lease);
        if (outcome.status === 'dropped' || outcome.status === 'already_dropped') {
          result.dropped += 1;
          this.lastFailedAttemptAt.delete(lease.id);
        } else {
          result.failed += 1;
          this.lastFailedAttemptAt.set(lease.id, nowMs);
        }
      }

      const shouldSweepOrphans =
        options.forceOrphanSweep || this.tickCount % this.orphanSweepEveryTicks === 0;
      if (shouldSweepOrphans) {
        const sweep = await this.sweepOrphans(nowMs);
        result.orphansDetected = sweep.detected;
        result.orphansDropped = sweep.dropped;
      }

      this.opts.service.recordReapStats(result.orphansDetected);
      return result;
    } finally {
      this.inFlight = false;
    }
  }

  private async sweepOrphans(nowMs: number): Promise<{ detected: number; dropped: number }> {
    let detected = 0;
    let dropped = 0;
    const tracked = await this.opts.service.store.listTrackedNames();
    const pgObjects = await this.opts.service.listPgEphemeralObjects();
    const seenKeys = new Set<string>();

    for (const dbName of pgObjects.dbNames) {
      if (tracked.dbNames.has(dbName)) {
        this.orphanFirstSeen.delete(`db:${dbName}`);
        continue;
      }
      const key = `db:${dbName}`;
      seenKeys.add(key);
      detected += 1;
      const firstSeen = this.orphanFirstSeen.get(key) ?? nowMs;
      this.orphanFirstSeen.set(key, firstSeen);
      if (nowMs - firstSeen >= this.opts.orphanGraceMs) {
        await this.opts.service.dropRawIdentifiers(dbName).catch((err) => {
          this.opts.logger?.warn?.(
            { dbName, error: sanitizePgError(err) },
            'ephemeral_db_orphan_db_drop_failed',
          );
        });
        this.orphanFirstSeen.delete(key);
        dropped += 1;
      }
    }

    for (const roleName of pgObjects.roleNames) {
      if (tracked.roleNames.has(roleName)) {
        this.orphanFirstSeen.delete(`role:${roleName}`);
        continue;
      }
      const key = `role:${roleName}`;
      seenKeys.add(key);
      detected += 1;
      const firstSeen = this.orphanFirstSeen.get(key) ?? nowMs;
      this.orphanFirstSeen.set(key, firstSeen);
      if (nowMs - firstSeen >= this.opts.orphanGraceMs) {
        await this.opts.service.dropOrphanRole(roleName).catch((err) => {
          this.opts.logger?.warn?.(
            { roleName, error: sanitizePgError(err) },
            'ephemeral_db_orphan_role_drop_failed',
          );
        });
        this.orphanFirstSeen.delete(key);
        dropped += 1;
      }
    }

    // Prune entries that disappeared from Postgres
    for (const key of this.orphanFirstSeen.keys()) {
      if (!seenKeys.has(key)) {
        this.orphanFirstSeen.delete(key);
      }
    }

    return { detected, dropped };
  }
}
