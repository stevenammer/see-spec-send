// Evaluates the local privacy screen against the labeled synthetic set (eval/privacy-set.json).
//   node scripts/eval-privacy.mjs                       # stub model (a keyword matcher): checks the harness, not a real model
//   node scripts/eval-privacy.mjs --url http://PRIVACY_MODEL_HOST:18089/v1 [--model NAME] [--timeout MS] [--show-misses]
// Per layer, positives are chosen so each layer is judged on what it is for:
//   format layer    : positive = the item carries a format-detectable secret (format:true)
//   model layer     : scored on the items WITHOUT a format secret (positive = judgment:true), so it is judged on judgment alone;
//                     model_on_format_items separately shows how many format items the model would also have caught
//   combined screen : positive = the item is private either way
// Every item is synthetic. No real person, customer or company appears in the set.
import { readFileSync } from 'node:fs';
import { PrivacyScreen, detect } from '../provider/privacy.js';

export const loadSet = (path = new URL('../eval/privacy-set.json', import.meta.url)) => JSON.parse(readFileSync(path, 'utf8'));

const STUB_RULES = [
  ['company_confidential', /(company confidential|internal only|proprietary|do not distribute|must not be shared)[^.;]*/i],
  ['employee_hr', /(performance plan|written up|let go|medical leave|investigating the complaint|keeps missing quota|wants him gone)[^.;]*/i],
  ['unreleased_plans', /(quietly acquiring|launches in [A-Z][a-z]+ with|close the [A-Z][a-z]+ branch|roadmap has|announcement in two weeks|nobody outside leadership)[^.;]*/i],
  ['internal_financials', /(margins|payroll for|we cleared|budget for next year|cut the sales team)[^.;]*/i],
  ['credentials_described', /(door code|wifi login|admin login|sticky note)[^.;]*/i],
  ['customer_account', /(account is|owes about|threatening to leave|renewal is late|statement and says|order \d+ got refunded|account, is)[^.;]*/i],
];
// A deliberately simple stand-in for the model, so the harness and the screen's decisions can be tested without a server.
export function stubFetch(extra) {
  return async (_url, init) => {
    const text = JSON.parse(init.body).messages[1].content.split('\n').slice(1, -1).join('\n');
    const findings = [];
    for (const [category, pattern] of STUB_RULES) { const m = pattern.exec(text); if (m) findings.push({ category, span: m[0].trim() }); }
    const content = extra ? extra(text, findings) : JSON.stringify({ private: findings.length > 0, findings });
    return { ok: true, status: 200, json: async () => ({ choices: [{ message: { content } }] }) };
  };
}

const ratio = (a, b) => (b === 0 ? null : Math.round((a / b) * 1000) / 1000);
export function score(rows, predicted, positive) {
  let tp = 0, fp = 0, fn = 0, tn = 0; const misses = [], falseAlarms = [];
  for (const row of rows) {
    const want = positive(row), got = predicted[row.id];
    if (want && got) tp++; else if (!want && got) { fp++; falseAlarms.push(row.id); } else if (want && !got) { fn++; misses.push(row.id); } else tn++;
  }
  return { tp, fp, fn, tn, precision: ratio(tp, tp + fp), recall: ratio(tp, tp + fn), misses, falseAlarms };
}

export async function evaluate(screen, set = loadSet()) {
  const format = {}, model = {}, combined = {}, unavailable = [];
  for (const row of set) {
    format[row.id] = detect(row.text).length > 0;
    const m = await screen.classifyAll(row.text);
    if (!m.ok) { unavailable.push(row.id); model[row.id] = true; } else model[row.id] = m.findings.length > 0;
    combined[row.id] = format[row.id] || model[row.id];
  }
  return {
    items: set.length, private_items: set.filter(r => r.format || r.judgment).length, unavailable,
    format_layer: score(set, format, r => r.format),
    model_layer: score(set.filter(r => !r.format), model, r => r.judgment),
    model_on_format_items: score(set.filter(r => r.format || !r.judgment), model, r => r.format),
    combined: score(set, combined, r => r.format || r.judgment),
  };
}

const fmt = (name, s) => `${name.padEnd(28)} precision ${String(s.precision).padEnd(6)} recall ${String(s.recall).padEnd(6)} (tp ${s.tp}, fp ${s.fp}, fn ${s.fn}, tn ${s.tn})`;
if (import.meta.url === `file://${process.argv[1]}`) {
  const args = process.argv.slice(2), value = name => { const i = args.indexOf(name); return i >= 0 ? args[i + 1] : undefined; };
  const url = value('--url');
  const config = { enabled: true, url: (url || 'http://stub.invalid/v1').replace(/\/+$/, ''), model: value('--model') || 'qwen3.5-4b', timeoutMs: Number(value('--timeout') || 20000), allowConfirm: false };
  const screen = new PrivacyScreen(config, { fetchImpl: url ? fetch : stubFetch(), log: () => {} });
  const result = await evaluate(screen);
  console.log(`${url ? `real model at ${url}` : 'STUB model (keyword matcher), not a real model'}; ${result.items} items, ${result.private_items} private`);
  console.log(fmt('format layer (vs format)', result.format_layer));
  console.log(fmt('model layer (judgment)', result.model_layer));
  console.log(fmt('model on format items', result.model_on_format_items));
  console.log(fmt('combined screen', result.combined));
  if (result.unavailable.length) console.log(`model unavailable or malformed on ${result.unavailable.length} items (counted as held): ${result.unavailable.join(' ')}`);
  if (args.includes('--show-misses')) for (const key of ['format_layer', 'model_layer', 'combined']) console.log(`${key}: missed [${result[key].misses.join(' ')}] false alarms [${result[key].falseAlarms.join(' ')}]`);
}
