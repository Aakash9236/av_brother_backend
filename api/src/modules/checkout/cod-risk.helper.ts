import { PaymentMethod } from '@prisma/client';
import { PrismaService } from '../../core/database/prisma.service';

export interface CodRiskEvaluation {
  riskScore: number;
  riskFlags: string[];
  blockReason?: string;
}

/**
 * Evaluates Flipkart/Meesho-style fraud & RTO risk signals for checkout orders.
 * Enforces COD order caps, burst velocity guards, and repeat RTO screening.
 */
export async function evaluateOrderRisk(
  prisma: PrismaService,
  params: {
    userId: string;
    paymentMethod: PaymentMethod;
    totalPaise: number;
    maxCodOrderValuePaise: number;
  },
): Promise<CodRiskEvaluation> {
  const { userId, paymentMethod, totalPaise, maxCodOrderValuePaise } = params;
  const riskFlags: string[] = [];
  let riskScore = 0;

  if (paymentMethod === PaymentMethod.COD && totalPaise > maxCodOrderValuePaise) {
    const capRupees = Math.round(maxCodOrderValuePaise / 100);
    return {
      riskScore: 100,
      riskFlags: ['COD_CAP_EXCEEDED'],
      blockReason: `Cash on Delivery is available up to ₹${capRupees.toLocaleString('en-IN')}. Please pay online via UPI or Card.`,
    };
  }

  const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
  const [user, recentOrderCount, rtoOrCancelCount] = await Promise.all([
    prisma.user.findUnique({
      where: { id: userId },
      select: { createdAt: true, phoneVerified: true, emailVerified: true },
    }),
    prisma.order.count({
      where: { userId, createdAt: { gte: fifteenMinsAgo } },
    }),
    prisma.order.count({
      where: {
        userId,
        paymentMethod: PaymentMethod.COD,
        OR: [{ cancelReason: 'RTO' }, { status: 'CANCELLED' }],
      },
    }),
  ]);

  if (recentOrderCount >= 3) {
    riskScore += 45;
    riskFlags.push('BURST_ORDER_VELOCITY');
  } else if (recentOrderCount >= 2) {
    riskScore += 20;
    riskFlags.push('ELEVATED_VELOCITY');
  }

  if (paymentMethod === PaymentMethod.COD) {
    if (rtoOrCancelCount >= 3) {
      riskScore += 45;
      riskFlags.push('REPEAT_COD_CANCELLATIONS');
    } else if (rtoOrCancelCount >= 1) {
      riskScore += 15;
      riskFlags.push('PRIOR_COD_CANCEL');
    }

    const accountAgeHours = user ? (Date.now() - user.createdAt.getTime()) / (1000 * 60 * 60) : 0;
    if (accountAgeHours < 24 && !user?.phoneVerified && totalPaise > 300000) {
      riskScore += 30;
      riskFlags.push('NEW_ACCOUNT_HIGH_COD');
    }

    if (recentOrderCount >= 3) {
      return {
        riskScore: Math.min(100, riskScore),
        riskFlags,
        blockReason: 'Too many rapid Cash on Delivery attempts detected. Please wait 15 minutes or complete payment online.',
      };
    }

    if (rtoOrCancelCount >= 3 && totalPaise > 250000) {
      return {
        riskScore: Math.min(100, riskScore),
        riskFlags,
        blockReason: 'High COD return history detected for this account. Online UPI/Card payment is required for this order.',
      };
    }
  }

  return {
    riskScore: Math.min(100, riskScore),
    riskFlags,
  };
}
