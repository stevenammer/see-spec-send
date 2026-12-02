// Measures the local model portion of every synthetic privacy-eval check. It never sends data unless --url is supplied.
// node scripts/privacy-latency.mjs --url http://127.0.0.1:8080/v1 [--model qwen3.5-2b] [--runs 3] [--timeout 20000]
import { PrivacyScreen } from '../provider/privacy.js';
import { loadSet } from './eval-privacy.mjs';

export const percentile = (samples, p) => {
  if (!Array.isArray(samples) || samples.length === 0) return null;
  const sorted = [...samples].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * p) - 1)];
};

export async function measure(screen, set = loadSet(), runs = 3, clock = performance.now.bind(performance)) {
  if (!Number.isSafeInteger(runs) || runs < 1 || runs > 100) throw Error('runs must be a whole number from 1 to 100');
  const checks = [], allSamples = [];
  for (const row of set) {
    const samples = [];
    for (let run = 0; run < runs; run++) {
      const started = clock(); const result = await screen.classifyAll(row.text); const ms = clock() - started;
      samples.push(ms);
      allSamples.push(ms);
      if (!result.ok) throw Error(`check ${row.id} failed: ${result.reason || 'invalid verdict'}`);
    }
    checks.push({ id: row.id, checks: samples.length, p50_ms: percentile(samples, 0.5), p95_ms: percentile(samples, 0.95) });
  }
  return { checks, total_checks: checks.reduce((sum, check) => sum + check.checks, 0), p50_ms: percentile(allSamples, 0.5), p95_ms: percentile(allSamples, 0.95) };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2), value = name => { const at = args.indexOf(name); return at < 0 ? undefined : args[at + 1]; };
  const url = value('--url');
  if (!url) throw Error('usage: node scripts/privacy-latency.mjs --url URL [--model NAME] [--runs N] [--timeout MS]');
  const runs = Number(value('--runs') || 3), timeoutMs = Number(value('--timeout') || 20_000);
  const screen = new PrivacyScreen({ enabled: true, url: url.replace(/\/+$/, ''), model: value('--model') || 'qwen3.5-4b', timeoutMs, slotId: 0, allowConfirm: false }, { log: () => {} });
  const result = await measure(screen, loadSet(), runs);
  console.log(JSON.stringify(result));
}
