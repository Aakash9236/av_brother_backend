import 'reflect-metadata';
import { NestFactory } from '@nestjs/core';
import { AppModule } from '../app.module';
import { AiProviderRegistry } from '../modules/search/ai/ai-provider.registry';
import { ProductEmbeddingService } from '../modules/search/semantic/product-embedding.service';

async function main() {
  const force = process.argv.includes('--force');
  const app = await NestFactory.createApplicationContext(AppModule, {
    logger: ['error', 'warn'],
  });

  try {
    const providers = app.get(AiProviderRegistry);
    const embeddings = app.get(ProductEmbeddingService);
    const caps = providers.getCapabilities();
    const healthBefore = await embeddings.getHealthSummary();

    console.log('AV Atelier Embedding Sync');
    console.log(
      `  pgvector active : ${healthBefore.hasPgVector ? 'YES' : 'NO (embedding_array fallback)'}`,
    );
    console.log(`  BullMQ / Redis  : ${healthBefore.bullMqConnected ? 'CONNECTED' : 'OFFLINE (in-process)'}`);
    console.log(
      `  Provider        : ${caps.embeddingConfigured ? `${caps.embeddingProvider} (${caps.embeddingModel}, ${caps.embeddingDimensions}d)` : 'NOT CONFIGURED'}`,
    );

    if (!caps.embeddingConfigured) {
      console.error(
        '\nCannot generate embeddings: set OPENAI_API_KEY, GEMINI_API_KEY, or AI_EMBEDDING_API_KEY in Backend/api/.env first.',
      );
      process.exitCode = 1;
      return;
    }

    const res = await embeddings.reindexCatalog({ force, limit: 2000 });
    console.log(
      `\nSync triggered: active=${res.totalActive}, queuedOrStarted=${res.queued}, unchangedSkipped=${res.skipped}, staleCleaned=${res.cleaned}`,
    );

    // If Redis is offline, in-process async tasks run via setImmediate — wait briefly for completion
    if (!healthBefore.bullMqConnected && res.queued > 0) {
      console.log('Waiting for in-process embedding tasks to settle...');
      for (let i = 0; i < 60; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const status = await embeddings.getHealthSummary();
        if ((status.statusCounts.PENDING ?? 0) === 0) {
          console.log(
            `Completed: READY=${status.statusCounts.READY}, FAILED=${status.statusCounts.FAILED}`,
          );
          break;
        }
      }
    }
  } finally {
    await app.close();
  }
}

main().catch((err) => {
  console.error('Embedding sync failed:', err);
  process.exit(1);
});
