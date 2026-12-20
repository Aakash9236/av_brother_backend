import { Worker, Job } from 'bullmq';
import IORedis from 'ioredis';
import nodemailer from 'nodemailer';

const redisUrl = process.env['REDIS_URL'] || 'redis://:avredispassword@localhost:6379';
const connection = new IORedis(redisUrl, {
  maxRetriesPerRequest: null,
  retryStrategy: (times) => Math.min(times * 2000, 30000),
});

let redisWarned = false;
connection.on('error', (err) => {
  if (!redisWarned) {
    redisWarned = true;
    console.warn(`⚠️  Worker waiting for Redis (${err.message})`);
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
      from: `"AV Brothers" <${process.env['EMAIL_FROM_ADDRESS'] || 'noreply@avbrand.com'}>`,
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
    console.warn(`⚠️  BullMQ Worker error: ${err.message}`);
  }
});

emailWorker.on('failed', (job, err) => {
  console.error(`❌ Email job ${job?.id} failed:`, err.message);
});

console.log('⚙️  AV Brothers BullMQ Worker started (email-queue)');
