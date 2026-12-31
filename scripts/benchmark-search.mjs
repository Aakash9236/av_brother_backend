/**
 * Repeatable Search Latency, Cache & Rate-Limit Benchmark for AV Atelier
 * Measures real HTTP latency across autocomplete, traditional search, and AI-routed search,
 * plus verifies Redis/in-memory rate limiting on the AI endpoint.
 *
 * Usage:
 *   node scripts/benchmark-search.mjs
 *   API_URL=http://localhost:4000/v1 node scripts/benchmark-search.mjs
 */

const BASE_URL = process.env.API_URL || 'http://127.0.0.1:4000/v1';

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx];
}

async function measureEndpoint(name, urlFactory, { iterations = 20, concurrency = 4, delayMs = 80 } = {}) {
  const latencies = [];
  const statusCounts = {};

  // Warmup single call so cold connection pool doesn't skew steady-state metrics
  try {
    await fetch(urlFactory(0));
  } catch {
    // Ignore warmup errors
  }

  const queue = Array.from({ length: iterations }, (_, i) => i);
  const workers = Array.from({ length: concurrency }, async () => {
    while (queue.length > 0) {
      const idx = queue.shift();
      if (idx === undefined) break;
      const url = urlFactory(idx);
      const t0 = performance.now();
      try {
        const res = await fetch(url);
        await res.arrayBuffer();
        const elapsed = performance.now() - t0;
        statusCounts[res.status] = (statusCounts[res.status] || 0) + 1;
        if (res.ok) latencies.push(elapsed);
      } catch {
        statusCounts['ERR'] = (statusCounts['ERR'] || 0) + 1;
      }
      if (delayMs > 0) {
        await new Promise((r) => setTimeout(r, delayMs));
      }
    }
  });

  await Promise.all(workers);
  latencies.sort((a, b) => a - b);
  const avg = latencies.length > 0 ? latencies.reduce((a, b) => a + b, 0) / latencies.length : 0;

  return {
    name,
    requests: iterations,
    ok: statusCounts[200] || 0,
    rateLimited429: statusCounts[429] || 0,
    otherErrors: Object.entries(statusCounts)
      .filter(([code]) => code !== '200' && code !== '429')
      .reduce((acc, [, n]) => acc + n, 0),
    avgMs: Number(avg.toFixed(1)),
    p50Ms: Number(percentile(latencies, 50).toFixed(1)),
    p95Ms: Number(percentile(latencies, 95).toFixed(1)),
    maxMs: Number((latencies[latencies.length - 1] ?? 0).toFixed(1)),
  };
}

async function main() {
  console.log(`Benchmarking AV Atelier Search at ${BASE_URL}\n`);

  const results = [];
  results.push(
    await measureEndpoint(
      'Autocomplete (/search/suggestions)',
      (i) => `${BASE_URL}/search/suggestions?q=${['linen', 'cotton', 'shirt', 'hoodie'][i % 4]}`,
      { iterations: 20, concurrency: 4, delayMs: 60 },
    ),
  );
  results.push(
    await measureEndpoint(
      'Traditional Search (/search)',
      (i) => `${BASE_URL}/search?q=${['Shirt', 'Cotton', 'Hoodie', 'Jeans'][i % 4]}&limit=12`,
      { iterations: 20, concurrency: 4, delayMs: 60 },
    ),
  );
  results.push(
    await measureEndpoint(
      'Smart Router Traditional (/search/ai?q=Kurti)',
      (i) => `${BASE_URL}/search/ai?q=${['Kurti', 'Cotton', 'Hoodie', 'Linen'][i % 4]}&limit=12`,
      { iterations: 12, concurrency: 2, delayMs: 250 },
    ),
  );
  results.push(
    await measureEndpoint(
      'AI Search Route + Constraints (/search/ai)',
      (i) =>
        `${BASE_URL}/search/ai?q=${encodeURIComponent(
          [
            'Breathable linen shirt for summer wedding under ₹3,000 in size L',
            'Black oversized hoodie under ₹2,000',
            'Comfortable outfit for airport travel',
            'Festive evening wear',
          ][i % 4],
        )}&limit=12`,
      { iterations: 12, concurrency: 2, delayMs: 250 },
    ),
  );
  results.push(
    await measureEndpoint(
      'AI Rate-Limit Burst Probe (expects 429 guard)',
      (i) => `${BASE_URL}/search/ai?q=${encodeURIComponent(`Linen shirt under ₹3000 #${i}`)}&limit=4`,
      { iterations: 15, concurrency: 15, delayMs: 0 },
    ),
  );

  console.table(results);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
