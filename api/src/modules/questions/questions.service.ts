import { Injectable, NotFoundException, BadRequestException } from '@nestjs/common';
import { PrismaService } from '../../core/database/prisma.service';
import { createPaginatedResponse } from '../../shared/dto/pagination.dto';

function maskCustomerName(name?: string | null): string {
  const clean = (name || 'AV Customer').trim();
  const parts = clean.split(/\s+/);
  if (parts.length <= 1) return parts[0] || 'Customer';
  return `${parts[0]} ${parts[1]?.charAt(0).toUpperCase() || ''}.`.trim();
}

@Injectable()
export class QuestionsService {
  constructor(private prisma: PrismaService) {}

  async listByProduct(productId: string, page = 1, limit = 10, search?: string) {
    const cleanQ = search?.trim();
    const where = {
      productId,
      isPublished: true,
      ...(cleanQ
        ? {
            OR: [
              { question: { contains: cleanQ, mode: 'insensitive' as const } },
              { answer: { contains: cleanQ, mode: 'insensitive' as const } },
            ],
          }
        : {}),
    };

    const [rows, total] = await Promise.all([
      this.prisma.productQuestion.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ answeredAt: { sort: 'desc', nulls: 'last' } }, { helpfulCount: 'desc' }, { createdAt: 'desc' }],
        include: { user: { select: { name: true } } },
      }),
      this.prisma.productQuestion.count({ where }),
    ]);

    const items = rows.map((row) => ({
      id: row.id,
      productId: row.productId,
      question: row.question,
      answer: row.answer,
      answeredBy: row.answeredBy || 'AV Brothers Stylist Desk',
      helpfulCount: row.helpfulCount,
      askedBy: maskCustomerName(row.user?.name),
      createdAt: row.createdAt,
      answeredAt: row.answeredAt,
    }));

    return createPaginatedResponse(items, total, page, limit);
  }

  async askQuestion(userId: string, productId: string, rawQuestion: string) {
    const question = (rawQuestion || '').trim();
    if (question.length < 8 || question.length > 500) {
      throw new BadRequestException('Question must be between 8 and 500 characters');
    }

    const product = await this.prisma.product.findFirst({
      where: { id: productId, deletedAt: null },
      select: { id: true },
    });
    if (!product) throw new NotFoundException('Product not found');

    const recentDup = await this.prisma.productQuestion.findFirst({
      where: {
        productId,
        userId,
        question: { equals: question, mode: 'insensitive' },
        createdAt: { gt: new Date(Date.now() - 24 * 60 * 60 * 1000) },
      },
    });
    if (recentDup) {
      return recentDup;
    }

    return this.prisma.productQuestion.create({
      data: {
        productId,
        userId,
        question,
        isPublished: true,
      },
    });
  }

  async markHelpful(productId: string, questionId: string) {
    const existing = await this.prisma.productQuestion.findFirst({
      where: { id: questionId, productId, isPublished: true },
    });
    if (!existing) throw new NotFoundException('Question not found');

    return this.prisma.productQuestion.update({
      where: { id: questionId },
      data: { helpfulCount: { increment: 1 } },
      select: { id: true, helpfulCount: true },
    });
  }

  async listAdmin(page = 1, limit = 20, status?: 'unanswered' | 'answered' | 'all', q?: string) {
    const cleanQ = q?.trim();
    const where = {
      ...(status === 'unanswered'
        ? { answer: null }
        : status === 'answered'
          ? { answer: { not: null } }
          : {}),
      ...(cleanQ
        ? {
            OR: [
              { question: { contains: cleanQ, mode: 'insensitive' as const } },
              { answer: { contains: cleanQ, mode: 'insensitive' as const } },
              { product: { title: { contains: cleanQ, mode: 'insensitive' as const } } },
            ],
          }
        : {}),
    };

    const [items, total] = await Promise.all([
      this.prisma.productQuestion.findMany({
        where,
        skip: (page - 1) * limit,
        take: limit,
        orderBy: [{ answer: { sort: 'asc', nulls: 'first' } }, { createdAt: 'desc' }],
        include: {
          product: { select: { id: true, title: true, slug: true } },
          user: { select: { name: true, email: true } },
        },
      }),
      this.prisma.productQuestion.count({ where }),
    ]);

    return createPaginatedResponse(items, total, page, limit);
  }

  async answerQuestion(
    id: string,
    body: { answer?: string; isPublished?: boolean },
    adminName?: string,
  ) {
    const existing = await this.prisma.productQuestion.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Question not found');

    const trimmedAnswer = body.answer?.trim();
    if (body.answer !== undefined && trimmedAnswer && trimmedAnswer.length < 3) {
      throw new BadRequestException('Answer is too short');
    }

    return this.prisma.productQuestion.update({
      where: { id },
      data: {
        ...(body.answer !== undefined
          ? {
              answer: trimmedAnswer || null,
              answeredBy: trimmedAnswer ? adminName || 'AV Brothers Concierge' : null,
              answeredAt: trimmedAnswer ? new Date() : null,
            }
          : {}),
        ...(typeof body.isPublished === 'boolean' ? { isPublished: body.isPublished } : {}),
      },
    });
  }

  async remove(id: string) {
    const existing = await this.prisma.productQuestion.findUnique({ where: { id } });
    if (!existing) throw new NotFoundException('Question not found');
    await this.prisma.productQuestion.delete({ where: { id } });
    return { deleted: true };
  }
}
