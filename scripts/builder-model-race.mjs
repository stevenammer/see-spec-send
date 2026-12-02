// Compare model runs from the six original builder evaluation fixtures. The
// harness does not own credentials. A runner supplies one JSON result per
// fixture through stdout, which keeps unit tests entirely offline.
import { spawn } from 'node:child_process';

export const FIXTURES = Object.freeze(['refunds', 'swaps', 'triage', 'split', 'checklist', 'compare']);
// USD micros per million, global standard on-demand pricing reviewed 2026-11-30.
export const MODEL_PRICES = Object.freeze({
  'gemini-3.5-flash-lite': { inputMicrosPerMillion: 300_000, outputMicrosPerMillion: 2_500_000, cachedInputMicrosPerMillion: 30_000 },
  'gemini-3.5-flash': { inputMicrosPerMillion: 500_000, outputMicrosPerMillion: 3_000_000, cachedInputMicrosPerMillion: 50_000 },
  'gemini-3.6-flash': { inputMicrosPerMillion: 750_000, outputMicrosPerMillion: 3_750_000, cachedInputMicrosPerMillion: 75_000 },
  'gemini-3.8-flash': { inputMicrosPerMillion: 750_000, outputMicrosPerMillion: 3_750_000, cachedInputMicrosPerMillion: 75_000 },
  'gemini-3.1-pro-preview': { inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 4_000_000, cachedInputMicrosPerMillion: 200_000 },
  'gemini-4-hydrogen': { inputMicrosPerMillion: 1_500_000, outputMicrosPerMillion: 7_500_000, cachedInputMicrosPerMillion: 75_000 },
  'gemini-4-carbon': { inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 10_000_000, cachedInputMicrosPerMillion: 100_000 },
  'gemini-4-argon': { inputMicrosPerMillion: 2_000_000, outputMicrosPerMillion: 10_000_000, cachedInputMicrosPerMillion: 100_000 },
});
export function price({ input_tokens = 0, output_tokens = 0, cached_input_tokens = 0 }, rate) {
  if (![input_tokens, output_tokens, cached_input_tokens].every(Number.isSafeInteger) || cached_input_tokens < 0 || cached_input_tokens > input_tokens) throw Error('invalid race usage');
  return Math.ceil(((input_tokens - cached_input_tokens) * rate.inputMicrosPerMillion + cached_input_tokens * rate.cachedInputMicrosPerMillion + output_tokens * rate.outputMicrosPerMillion) / 1_000_000);
}
export function record({ provider, model, fixture, result, latency_ms }) {
  if (!FIXTURES.includes(fixture)) throw Error('unknown builder fixture');
  const rate = MODEL_PRICES[model]; if (!rate) throw Error('model price is not configured');
  const usage = { input_tokens: result.input_tokens, output_tokens: result.output_tokens, cached_input_tokens: result.cached_input_tokens || 0 };
  return { provider, model, fixture, valid_static_page: result.valid_static_page === true, judge_pass: result.judge_pass === true,
    latency_ms, ...usage, price_micros: price(usage, rate) };
}
const value = name => { const i = process.argv.indexOf(name); return i < 0 ? null : process.argv[i + 1]; };
async function execute(command, args) {
  return await new Promise((resolve, reject) => { const child = spawn(command, args, { stdio: ['ignore', 'pipe', 'inherit'], shell: false }); let text = ''; child.stdout.on('data', chunk => { text += chunk; }); child.on('error', reject); child.on('close', code => code === 0 ? resolve(text) : reject(Error(`runner exited ${code}`))); });
}
if (process.argv.includes('--selftest')) {
  const row = record({ provider: 'vertex', model: 'gemini-4-hydrogen', fixture: 'refunds', latency_ms: 12, result: { valid_static_page: true, judge_pass: true, input_tokens: 100, output_tokens: 20, cached_input_tokens: 40 } });
  if (row.price_micros !== 243 || !row.judge_pass) throw Error('race selftest failed');
  console.log('builder model race selftest ok');
} else if (process.argv.includes('--run')) {
  const provider = value('--provider'); const models = (value('--models') || '').split(',').filter(Boolean); const command = value('--runner');
  if (!provider || !models.length || !command) throw Error('use --run --provider NAME --models ID,ID --runner COMMAND');
  for (const model of models) for (const fixture of FIXTURES) {
    const started = Date.now(); const text = await execute(command, ['--provider', provider, '--model', model, '--tasks', fixture]);
    const result = JSON.parse(text.trim().split('\n').filter(Boolean).at(-1));
    console.log(JSON.stringify(record({ provider, model, fixture, latency_ms: Date.now() - started, result: { valid_static_page: result.host_accepted, judge_pass: result.product_ok, input_tokens: result.input_tokens, output_tokens: result.output_tokens, cached_input_tokens: result.cached_input_tokens || 0 } })));
  }
} else { console.error('use --selftest or --run'); process.exitCode = 2; }
