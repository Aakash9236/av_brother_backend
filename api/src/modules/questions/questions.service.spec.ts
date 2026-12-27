import { BadRequestException } from '@nestjs/common';
import { QuestionsService } from './questions.service';

describe('QuestionsService', () => {
  const mockPrisma = {
    productQuestion: {
      findMany: jest.fn(),
      count: jest.fn(),
      findFirst: jest.fn(),
      findUnique: jest.fn(),
      create: jest.fn(),
      update: jest.fn(),
      delete: jest.fn(),
    },
    product: { findFirst: jest.fn() },
  };

  let service: QuestionsService;

  beforeEach(() => {
    jest.clearAllMocks();
    service = new QuestionsService(mockPrisma as never);
  });

  it('rejects overly short questions', async () => {
    await expect(service.askQuestion('u1', 'p1', 'hi?')).rejects.toThrow(BadRequestException);
  });

  it('masks customer last name in public Q&A listings', async () => {
    mockPrisma.productQuestion.findMany.mockResolvedValue([
      {
        id: 'q1',
        productId: 'p1',
        question: 'Does the collar shrink after first cold wash?',
        answer: 'Pre-shrunk enzyme wash keeps collar measurements stable.',
        answeredBy: 'AV Brothers Stylist Desk',
        helpfulCount: 3,
        createdAt: new Date(),
        answeredAt: new Date(),
        user: { name: 'Rohan Sharma' },
      },
    ]);
    mockPrisma.productQuestion.count.mockResolvedValue(1);

    const res = await service.listByProduct('p1');
    expect(res.data[0]?.askedBy).toBe('Rohan S.');
    expect(res.meta.total).toBe(1);
  });

  it('records admin answer cleanly', async () => {
    mockPrisma.productQuestion.findUnique.mockResolvedValue({ id: 'q1' });
    mockPrisma.productQuestion.update.mockResolvedValue({ id: 'q1', answer: 'True to Indian size chart.' });

    const updated = await service.answerQuestion('q1', { answer: 'True to Indian size chart.' }, 'Vishal Gupta');
    expect(updated.answer).toBe('True to Indian size chart.');
  });
});
