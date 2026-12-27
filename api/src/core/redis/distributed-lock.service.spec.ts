import { DistributedLockService } from './distributed-lock.service';

describe('DistributedLockService', () => {
  it('uses local lock fallback safely when Redis is offline', async () => {
    const mockRedis = { status: 'end', set: jest.fn(), eval: jest.fn() };
    const lockSvc = new DistributedLockService(mockRedis as never);

    try {
      const token = await lockSvc.acquireLock('sku:123', 1000, 100);
      expect(token).toBeTruthy();

      const secondToken = await lockSvc.acquireLock('sku:123', 1000, 30);
      expect(secondToken).toBeNull();

      await lockSvc.releaseLock('sku:123', token!);
      const reacquired = await lockSvc.acquireLock('sku:123', 1000, 30);
      expect(reacquired).toBeTruthy();
      await lockSvc.releaseLock('sku:123', reacquired!);
    } finally {
      lockSvc.onModuleDestroy();
    }
  });

  it('acquires Redis SET NX PX locks in sorted deadlock-free order', async () => {
    const acquiredOrder: string[] = [];
    const mockRedis = {
      status: 'ready',
      set: jest.fn(async (key: string) => {
        acquiredOrder.push(key);
        return 'OK';
      }),
      eval: jest.fn().mockResolvedValue(1),
    };
    const lockSvc = new DistributedLockService(mockRedis as never);

    try {
      const outcome = await lockSvc.withLocks(['sku:z', 'sku:a', 'sku:z'], async () => 'done');
      expect(outcome).toEqual({ acquired: true, result: 'done' });
      expect(acquiredOrder).toEqual(['lock:sku:a', 'lock:sku:z']);
      expect(mockRedis.eval).toHaveBeenCalledTimes(2);
    } finally {
      lockSvc.onModuleDestroy();
    }
  });
});
