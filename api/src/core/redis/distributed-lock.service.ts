import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import type Redis from 'ioredis';
import * as crypto from 'crypto';

interface LocalLockEntry {
  token: string;
  expiresAt: number;
}

const RELEASE_LOCK_LUA = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

const MAX_LOCAL_LOCKS = 2000;

/**
 * Distributed lock utility backed by Redis SET NX PX + Lua compare-and-delete,
 * with a clean single-node Map fallback when Redis is unavailable locally.
 */
@Injectable()
export class DistributedLockService implements OnModuleDestroy {
  private readonly logger = new Logger(DistributedLockService.name);
  private readonly localLocks = new Map<string, LocalLockEntry>();
  private cleanupTimer?: NodeJS.Timeout;

  constructor(@Inject('REDIS_CLIENT') private readonly redis: Redis) {
    this.cleanupTimer = setInterval(() => this.pruneExpiredLocalLocks(), 30_000);
    this.cleanupTimer.unref?.();
  }

  onModuleDestroy(): void {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer);
    }
    this.localLocks.clear();
  }

  private get useRedis(): boolean {
    return this.redis.status === 'ready';
  }

  private pruneExpiredLocalLocks(now = Date.now()): void {
    for (const [k, entry] of this.localLocks.entries()) {
      if (entry.expiresAt <= now) {
        this.localLocks.delete(k);
      }
    }
    while (this.localLocks.size > MAX_LOCAL_LOCKS) {
      const oldest = this.localLocks.keys().next().value;
      if (oldest === undefined) break;
      this.localLocks.delete(oldest);
    }
  }

  private async tryAcquireOnce(lockKey: string, token: string, ttlMs: number): Promise<boolean> {
    if (this.useRedis) {
      try {
        const res = await this.redis.set(lockKey, token, 'PX', ttlMs, 'NX');
        return res === 'OK';
      } catch (err) {
        this.logger.warn(`Redis lock SET failed for ${lockKey}, using local lock: ${(err as Error).message}`);
      }
    }

    const now = Date.now();
    const existing = this.localLocks.get(lockKey);
    if (existing && existing.expiresAt > now) {
      return false;
    }
    if (this.localLocks.size >= MAX_LOCAL_LOCKS) {
      this.pruneExpiredLocalLocks(now);
    }
    this.localLocks.set(lockKey, { token, expiresAt: now + ttlMs });
    return true;
  }

  async acquireLock(key: string, ttlMs = 5000, waitMs = 1500): Promise<string | null> {
    const lockKey = `lock:${key}`;
    const token = crypto.randomUUID();
    const deadline = Date.now() + Math.max(0, waitMs);

    while (true) {
      const acquired = await this.tryAcquireOnce(lockKey, token, ttlMs);
      if (acquired) return token;

      const remaining = deadline - Date.now();
      if (remaining <= 0) return null;

      const jitterDelay = Math.min(remaining, 25 + Math.floor(Math.random() * 45));
      await new Promise((resolve) => setTimeout(resolve, jitterDelay));
    }
  }

  async releaseLock(key: string, token: string): Promise<void> {
    const lockKey = `lock:${key}`;
    if (this.useRedis) {
      try {
        await this.redis.eval(RELEASE_LOCK_LUA, 1, lockKey, token);
        return;
      } catch {
        // Fallback to local cleanup if Redis dropped mid-operation
      }
    }
    const existing = this.localLocks.get(lockKey);
    if (existing && existing.token === token) {
      this.localLocks.delete(lockKey);
    }
  }

  /**
   * Acquires locks for all unique keys in sorted order to avoid deadlocks,
   * runs `fn`, and releases locks cleanly in reverse order.
   */
  async withLocks<T>(
    keys: string[],
    fn: () => Promise<T>,
    options: { ttlMs?: number; waitMs?: number } = {},
  ): Promise<{ acquired: boolean; result?: T }> {
    const uniqueSorted = [...new Set(keys)].sort();
    const held: Array<{ key: string; token: string }> = [];

    try {
      for (const k of uniqueSorted) {
        const token = await this.acquireLock(k, options.ttlMs ?? 5000, options.waitMs ?? 1800);
        if (!token) {
          return { acquired: false };
        }
        held.push({ key: k, token });
      }
      const result = await fn();
      return { acquired: true, result };
    } finally {
      for (let i = held.length - 1; i >= 0; i--) {
        const item = held[i]!;
        await this.releaseLock(item.key, item.token).catch(() => {});
      }
    }
  }
}
