import { ConflictException, BadRequestException } from '@nestjs/common';
import { PaymentMethod } from '@prisma/client';
import * as crypto from 'crypto';
import { CheckoutService } from './checkout.service';

describe('CheckoutService', () => {
  const mockPrisma = {
    idempotencyRecord: { findUnique: jest.fn(), create: jest.fn().mockResolvedValue({}) },
    address: { findFirst: jest.fn() },
    user: { findUnique: jest.fn() },
    order: { count: jest.fn() },
    payment: { create: jest.fn() },
    coupon: { findUnique: jest.fn() },
    couponUsage: { findMany: jest.fn(), create: jest.fn(), deleteMany: jest.fn() },
    $transaction: jest.fn(),
  };
  const mockConfig = {
    get: jest.fn((key: string, def?: unknown) => (key === 'app.cod.maxOrderValuePaise' ? 500000 : def ?? true)),
  };
  const mockCart = { getOrCreateCart: jest.fn() };
  const mockInventory = {
    reserveStockInTx: jest.fn(),
    fulfillOrderReservationsInTx: jest.fn(),
    releaseOrderReservationsInTx: jest.fn(),
  };
  const mockPayments = { createRazorpayOrder: jest.fn() };
  const mockGst = {
    calculateInclusiveGst: jest.fn(() => ({ totalTaxPaise: 1200, cgstPaise: 600, sgstPaise: 600, igstPaise: 0 })),
  };
  const mockOutbox = { publishInTx: jest.fn() };
  const mockLocks = {
    withLocks: jest.fn<Promise<{ acquired: boolean; result?: unknown }>, [string[], () => Promise<unknown>]>(
      async (_keys, fn) => ({
        acquired: true,
        result: await fn(),
      }),
    ),
  };

  let service: CheckoutService;

  beforeEach(() => {
    jest.clearAllMocks();
    mockLocks.withLocks.mockImplementation(async (_keys, fn) => ({
      acquired: true,
      result: await fn(),
    }));
    service = new CheckoutService(
      mockPrisma as never,
      mockConfig as never,
      mockCart as never,
      mockInventory as never,
      mockPayments as never,
      mockGst as never,
      mockOutbox as never,
      mockLocks as never,
    );
  });

  it('returns cached response when Idempotency-Key matches request hash', async () => {
    const dto = { addressId: 'addr-1', paymentMethod: PaymentMethod.COD };
    const hash = crypto
      .createHash('sha256')
      .update(JSON.stringify({ userId: 'u1', addressId: 'addr-1', paymentMethod: PaymentMethod.COD, notes: null }))
      .digest('hex');

    mockPrisma.idempotencyRecord.findUnique.mockResolvedValue({
      key: 'idem-1',
      userId: 'u1',
      requestHash: hash,
      responseBody: { order: { orderNumber: 'AV-202611-123456' }, razorpayOrder: null },
    });

    const result = await service.placeOrder('u1', dto, 'idem-1');
    expect(result).toEqual({ order: { orderNumber: 'AV-202611-123456' }, razorpayOrder: null });
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('throws ConflictException when Idempotency-Key is reused with different payload', async () => {
    mockPrisma.idempotencyRecord.findUnique.mockResolvedValue({
      key: 'idem-1',
      userId: 'u1',
      requestHash: 'different_hash',
      responseBody: {},
    });

    await expect(
      service.placeOrder('u1', { addressId: 'addr-2', paymentMethod: PaymentMethod.COD }, 'idem-1'),
    ).rejects.toThrow(ConflictException);
  });

  it('blocks COD orders exceeding ₹5,000 cap before acquiring DB transaction', async () => {
    mockPrisma.address.findFirst.mockResolvedValue({ id: 'addr-1', state: 'Punjab' });
    mockCart.getOrCreateCart.mockResolvedValue({
      id: 'cart-1',
      subtotalPaise: 600000,
      discountPaise: 0,
      shippingPaise: 0,
      totalPaise: 600000,
      couponCode: null,
      couponDiscountPaise: 0,
      offerDiscountPaise: 0,
      items: [
        {
          productId: 'p1',
          variantId: 'v1',
          productTitle: 'Jacket',
          variantTitle: 'L / Black',
          sku: 'SKU-1',
          imageUrl: null,
          quantity: 1,
          quantityAvailable: 5,
          unitPricePaise: 600000,
          mrpPaise: 700000,
          totalPaise: 600000,
        },
      ],
    });

    await expect(
      service.placeOrder('u1', { addressId: 'addr-1', paymentMethod: PaymentMethod.COD }),
    ).rejects.toThrow(BadRequestException);
    expect(mockPrisma.$transaction).not.toHaveBeenCalled();
  });

  it('throws ConflictException when flash-sale SKU distributed lock fails to acquire', async () => {
    mockPrisma.address.findFirst.mockResolvedValue({ id: 'addr-1', state: 'Punjab' });
    mockPrisma.user.findUnique.mockResolvedValue({ createdAt: new Date(0), phoneVerified: true, emailVerified: true });
    mockPrisma.order.count.mockResolvedValue(0);
    mockCart.getOrCreateCart.mockResolvedValue({
      id: 'cart-1',
      subtotalPaise: 150000,
      discountPaise: 0,
      shippingPaise: 0,
      totalPaise: 150000,
      couponCode: null,
      couponDiscountPaise: 0,
      offerDiscountPaise: 0,
      items: [
        {
          productId: 'p1',
          variantId: 'v1',
          productTitle: 'Cotton Shirt',
          variantTitle: 'M / Ivory',
          sku: 'SKU-1',
          imageUrl: null,
          quantity: 1,
          quantityAvailable: 3,
          unitPricePaise: 150000,
          mrpPaise: 199900,
          totalPaise: 150000,
        },
      ],
    });

    mockLocks.withLocks.mockResolvedValueOnce({ acquired: false });

    await expect(
      service.placeOrder('u1', { addressId: 'addr-1', paymentMethod: PaymentMethod.COD }),
    ).rejects.toThrow(ConflictException);
  });
});
