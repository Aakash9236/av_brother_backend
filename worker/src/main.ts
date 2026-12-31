import fs from 'node:fs';
import path from 'node:path';
import { Worker, Queue, Job } from 'bullmq';
import IORedis from 'ioredis';
import nodemailer from 'nodemailer';
import {
  EmbeddingJobPayload,
  EmbeddingResultPayload,
  generateEmbeddingVector,
} from './embedding-processor';

// Load sibling api/.env in local workspace runs when keys are not already exported
function loadSiblingApiEnv() {
  const candidates = [
    path.resolve(process.cwd(), '.env'),
    path.resolve(process.cwd(), '../api/.env'),
    path.resolve(__dirname, '../../api/.env'),
  ];
  for (const file of candidates) {
    if (!fs.existsSync(file)) continue;
    try {
      const lines = fs.readFileSync(file, 'utf8').split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed || trimmed.startsWith('#')) continue;
        const idx = trimmed.indexOf('=');
        if (idx <= 0) continue;
        const key = trimmed.slice(0, idx).trim();
        const val = trimmed.slice(idx + 1).trim();
        if (!(key in process.env) && val) {
          process.env[key] = val;
        }
      }
      break;
    } catch {
      // Ignore unreadable env fallback
    }
  }
}

loadSiblingApiEnv();

const redisUrl = process.env['REDIS_URL'] || 'redis://:avredispassword@localhost:6379';
const connection = new IORedis(redisUrl, {
  maxRetriesPerRequest: null,
  retryStrategy: (times) => Math.min(times * 2000, 30000),
});

const formatRedisErr = (err: unknown) => {
  if (!err || typeof err !== 'object') return 'connection unavailable';
  const e = err as { message?: string; code?: string; errors?: { code?: string; message?: string }[] };
  return (
    e.message ||
    e.code ||
    e.errors?.map((sub) => sub.code || sub.message).filter(Boolean)[0] ||
    'Redis unavailable'
  );
};

let redisWarned = false;
connection.on('error', (err) => {
  if (!redisWarned) {
    redisWarned = true;
    console.warn(`⚠️  Worker waiting for Redis (${formatRedisErr(err)})`);
  }
});
connection.on('ready', () => {
  redisWarned = false;
  console.log('✅ Worker Redis connected');
});

const transporter = nodemailer.createTransport({
  host: process.env['SMTP_HOST'] || 'localhost',
  port: Number(process.env['SMTP_PORT'] || 1025),
});

const emailWorker = new Worker(
  'email-queue',
  async (job: Job<{ to: string; subject: string; html: string }>) => {
    await transporter.sendMail({
      from: `"VastraVita" <${process.env['EMAIL_FROM_ADDRESS'] || 'noreply@vastravita.in'}>`,
      to: job.data.to,
      subject: job.data.subject,
      html: job.data.html,
    });
    console.log(`📧 Processed email job ${job.id} to ${job.data.to}`);
  },
  { connection },
);

emailWorker.on('error', (err) => {
  if (!redisWarned) {
    console.warn(`⚠️  BullMQ Worker error: ${formatRedisErr(err)}`);
  }
});

emailWorker.on('failed', (job, err) => {
  console.error(`❌ Email job ${job?.id} failed:`, err.message);
});

// Product Semantic Embedding Worker
const embeddingResultQueue = new Queue<EmbeddingResultPayload>('product-embedding-results', {
  connection,
});

const embeddingConcurrency = Math.min(
  10,
  Math.max(1, Number(process.env['WORKER_EMBEDDING_CONCURRENCY'] || 3)),
);

const embeddingWorker = new Worker<EmbeddingJobPayload>(
  'product-embedding-queue',
  async (job: Job<EmbeddingJobPayload>) => {
    const startedAt = Date.now();
    const result = await generateEmbeddingVector(job.data);
    const latencyMs = Date.now() - startedAt;

    await embeddingResultQueue.add(
      'commit-embedding',
      {
        productId: job.data.productId,
        contentHash: job.data.contentHash,
        model: result.model,
        dimensions: result.embedding.length,
        status: 'READY',
        embedding: result.embedding,
        attemptCount: job.attemptsMade + 1,
        latencyMs,
        tokenCount: result.tokenCount,
        estimatedCostUsd: result.estimatedCostUsd,
      },
      {
        jobId: `commit:${job.data.productId}:${job.data.contentHash}:${result.model}`,
        removeOnComplete: 500,
        removeOnFail: 500,
      },
    );

    console.log(
      `🧠 Embedded product ${job.data.productId} (${result.model}, ${result.embedding.length}d, ${latencyMs}ms)`,
    );
    return { ok: true, latencyMs, dimensions: result.embedding.length };
  },
  {
    connection,
    concurrency: embeddingConcurrency,
    limiter: { max: 20, duration: 1000 },
  },
);

embeddingWorker.on('error', (err) => {
  if (!redisWarned) {
    console.warn(`⚠️  Embedding Worker error: ${formatRedisErr(err)}`);
  }
});

embeddingWorker.on('failed', async (job, err) => {
  console.error(`❌ Embedding job ${job?.id} failed (attempt ${job?.attemptsMade}):`, err.message);
  if (job && job.attemptsMade >= (job.opts.attempts ?? 1)) {
    await embeddingResultQueue
      .add(
        'commit-embedding-failure',
        {
          productId: job.data.productId,
          contentHash: job.data.contentHash,
          model: job.data.model,
          dimensions: job.data.dimensions,
          status: 'FAILED',
          errorMessage: err.message.slice(0, 480),
          attemptCount: job.attemptsMade,
          latencyMs: 0,
          tokenCount: 0,
          estimatedCostUsd: 0,
        },
        {
          removeOnComplete: 200,
          removeOnFail: 200,
        },
      )
      .catch(() => {});
  }
});

console.log(
  `⚙️  VastraVita BullMQ Worker started (email-queue, product-embedding-queue concurrency=${embeddingConcurrency})`,
);
