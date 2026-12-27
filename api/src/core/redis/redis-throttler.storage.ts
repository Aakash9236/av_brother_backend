import { Inject, Injectable, Logger, OnModuleDestroy } from '@nestjs/common';
import { ThrottlerStorage, ThrottlerStorageService } from '@nestjs/throttler';
import type { ThrottlerStorageRecord } from '@nestjs/throttler/dist/throttler-storage-record.interface';
import type Redis from 'ioredis';

const THROTTLE_LUA = `
local hitKey = KEYS[1]
local blockKey = KEYS[2]
local ttlMs = tonumber(ARGV[1])
local limit = tonumber(ARGV[2])
local blockDurationMs = tonumber(ARGV[3])

local blockPttl = redis.call("PTTL", blockKey)
if blockPttl > 0 then
  local hits = tonumber(redis.call("GET", hitKey) or limit)
  return { hits, 0, 1, blockPttl }
end

local hits = redis.call("INCR", hitKey)
if hits == 1 then
  redis.call("PEXPIRE", hitKey, ttlMs)
end

local hitPttl = redis.call("PTTL", hitKey)
if hitPttl < 0 then
  redis.call("PEXPIRE", hitKey, ttlMs)
  hitPttl = ttlMs
end

if hits > limit then
  redis.call("SET", blockKey, "1", "PX", blockDurationMs)
  return { hits, hitPttl, 1, blockDurationMs }
end

return { hits, hitPttl, 0, 0 }
`;

/**
 * Cluster-safe Redis ThrottlerStorage using an atomic Lua sliding counter.
 * Automatically degrades to bounded in-memory ThrottlerStorageService when Redis is offline.
 */
@Injectable()
export class RedisThrottlerStorage implements ThrottlerStorage, OnModuleDestroy {
  private readonly logger = new Logger(RedisThrottlerStorage.name);
  private readonly fallback = new ThrottlerStorageService();

  constructor(@Inject('REDIS_CLIENT') private readonly redis: Redis) {}

  onModuleDestroy(): void {
    (this.fallback as unknown as { onApplicationShutdown?: () => void }).onApplicationShutdown?.();
  }

  async increment(
    key: string,
    ttl: number,
    limit: number,
    blockDuration: number,
    throttlerName: string,
  ): Promise<ThrottlerStorageRecord> {
    if (this.redis.status !== 'ready') {
      return this.fallback.increment(key, ttl, limit, blockDuration, throttlerName);
    }

    const hitKey = `throttle:${throttlerName}:${key}:hits`;
    const blockKey = `throttle:${throttlerName}:${key}:block`;
    const effectiveBlockMs = blockDuration > 0 ? blockDuration : ttl;

    try {
      const raw = (await this.redis.eval(
        THROTTLE_LUA,
        2,
        hitKey,
        blockKey,
        String(Math.max(1000, ttl)),
        String(limit),
        String(Math.max(1000, effectiveBlockMs)),
      )) as [number, number, number, number];

      return {
        totalHits: Number(raw[0] ?? 1),
        timeToExpire: Math.max(0, Math.ceil(Number(raw[1] ?? ttl) / 1000)),
        isBlocked: Number(raw[2] ?? 0) === 1,
        timeToBlockExpire: Math.max(0, Math.ceil(Number(raw[3] ?? 0) / 1000)),
      };
    } catch (err) {
      this.logger.warn(`Redis throttle fallback engaged: ${(err as Error).message}`);
      return this.fallback.increment(key, ttl, limit, blockDuration, throttlerName);
    }
  }
}
