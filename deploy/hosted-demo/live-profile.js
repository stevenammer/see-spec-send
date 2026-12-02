// The "live lane" profile for the hosted demo: real Gemini (Vertex express mode) behind the metering gateway.
// Pure builders for the gateway policy and the provider entry, plus a small CLI the runbook uses:
//
//   node deploy/hosted-demo/live-profile.js apply  [--day-usd 15] [--lifetime-usd 100] [--person-usd 2] [--model ID]
//                                                  [--open yes [--visitor-usd 0.5] [--network-usd 1.5] [--builds-per-hour 15] [--visitor-builds 3]
//                                                   [--network-builds 6] [--visitors-per-day 300] [--visitors-per-network 6]]
//                                                  [--price-in MICROS_PER_MILLION] [--price-out MICROS_PER_MILLION]
//   node deploy/hosted-demo/live-profile.js verify     exit 1 unless the stored policy and provider obey every rule below
//
// Both read SSS_DB (the same variable the app uses). Neither calls a provider or reads a key. The key is named by variable
// (VERTEX_API_KEY) and is only ever set in the gateway's own environment file.
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { Store } from '../../core/store.js';
import { Ledger, OPEN_DOOR_KEYS } from '../../gateway/ledger.js';
import { readProviders, saveProviders, validateProvider, configPath } from '../../provider/config.js';

// The owner's rule: $15 a day, as a hard ceiling in code. A larger value is refused here, not just discouraged.
export const HARD_DAY_MICROS = 15_000_000;
export const DEFAULT_LIFETIME_MICROS = 100_000_000;
export const DEFAULT_PERSON_DAY_MICROS = 2_000_000;
// Evidence: at 1024 the real model was cut off mid-CSS on the first try and the repair. 8192 tokens is about 32 KB of HTML, far above
// a small single-file try, and costs at most 8192 * $2.50 / 1M = $0.0205 per call. The worker unit and this value move together.
export const LIVE_BUILDER_OUTPUT_TOKENS = 8192;
// Two attempts (first plus repair) must fit even at the 24 KB input ceiling: 2 * (24,576 + system framing + 8192) is about 68,500.
export const LIVE_TOKENS_PER_RUN = 72_000;
// Open demo (docs/OPEN_DEMO.md): the limits that make an open door safe. Every one is a number in the sealed policy, so the owner can
// change it with `apply --open yes` and the reset carries it. The $15 day cap above stays the hard ceiling over all of them.
//   $0.50 a visitor a day: one full loop (a SPEC draft, a few Effort replies, one build) costs about 5 to 10 cents, so a visitor gets several.
//   $1.50 a network a day: three visitors' worth behind one address, and session churn from one address can't go past it.
//   15 builds an hour overall, 3 per visitor and 6 per network a day, 300 visitors a day and 6 per network a day: bounds the work and the database.
export const DEFAULT_OPEN = Object.freeze({ visitorDayMicros: 500_000, networkDayMicros: 1_500_000, buildsPerHour: 15, visitorBuildsPerDay: 3,
  networkBuildsPerDay: 6, visitorsPerDay: 300, visitorsPerNetworkDay: 6 });
export const PROVIDER_NAME = 'vertex-live';
export const KEY_ENV = 'VERTEX_API_KEY';
// Cheapest capable Gemini model, priced at the November 22, 2026 list rates for global Flash-Lite. Both live in config, not code paths.
export const DEFAULT_MODEL = 'gemini-3.5-flash-lite';
export const DEFAULT_PRICE = Object.freeze({ inputMicrosPerMillion: 300_000, outputMicrosPerMillion: 2_500_000 });

// "15", "15.00", "0.25" to integer micro-dollars. No floating point, no exponents, no negatives.
export function usdToMicros(text) {
  const match = /^(\d{1,9})(?:\.(\d{1,6}))?$/.exec(String(text).trim());
  if (!match) throw Error(`invalid dollar amount: ${JSON.stringify(String(text).slice(0, 20))}`);
  return Number(match[1]) * 1_000_000 + Number((match[2] ?? '').padEnd(6, '0'));
}

export function livePolicy({ dayMicros = HARD_DAY_MICROS, lifetimeMicros = DEFAULT_LIFETIME_MICROS, personDayMicros = DEFAULT_PERSON_DAY_MICROS, open = null } = {}) {
  if (!Number.isSafeInteger(dayMicros) || dayMicros <= 0) throw Error('day cap must be a positive amount');
  if (dayMicros > HARD_DAY_MICROS) throw Error('day cap is above the $15.00 hard ceiling');
  if (!Number.isSafeInteger(lifetimeMicros) || lifetimeMicros < dayMicros) throw Error('lifetime cap must be at least one day cap');
  if (!Number.isSafeInteger(personDayMicros) || personDayMicros <= 0 || personDayMicros > dayMicros) throw Error('person cap must be positive and no more than the day cap');
  const openKeys = open ? openLimits(open, { dayMicros }) : {};
  return {
    ...openKeys,
    enabled: true, global_micros: lifetimeMicros, day_micros: dayMicros, concurrency: 2,
    // The live builder asks for LIVE_BUILDER_OUTPUT_TOKENS in one call (the worker unit passes --builder-max-output); Effort and SPEC drafting ask for 256 and 1024.
    input_bytes: 24_576, output_tokens: LIVE_BUILDER_OUTPUT_TOKENS, response_bytes: 65_536,
    // Below the 30 second build deadline, so a slow model fails the call instead of outliving its container.
    timeout_ms: 25_000,
    max_calls_per_run: 3, max_tokens_per_run: LIVE_TOKENS_PER_RUN,
    person_day_micros: personDayMicros,
  };
}

// The open-door keys of the policy, checked against each other: a visitor's share fits in a network's, a network's fits in the day.
export function openLimits(open, { dayMicros = HARD_DAY_MICROS } = {}) {
  const o = { ...DEFAULT_OPEN, ...open };
  const positive = value => Number.isSafeInteger(value) && value > 0;
  for (const key of Object.keys(DEFAULT_OPEN)) if (!positive(o[key])) throw Error(`open demo limit ${key} must be a positive whole number`);
  if (o.visitorDayMicros > o.networkDayMicros) throw Error('visitor share must be no more than the network share');
  if (o.networkDayMicros > dayMicros) throw Error('network share must be no more than the day cap');
  if (o.visitorBuildsPerDay > o.networkBuildsPerDay) throw Error('visitor builds must be no more than network builds');
  return { visitor_day_micros: o.visitorDayMicros, network_day_micros: o.networkDayMicros, open_builds_per_hour: o.buildsPerHour,
    visitor_builds_per_day: o.visitorBuildsPerDay, network_builds_per_day: o.networkBuildsPerDay, open_visitors_per_day: o.visitorsPerDay,
    open_visitors_per_network_day: o.visitorsPerNetworkDay };
}

export function liveProvider({ model = DEFAULT_MODEL, price = DEFAULT_PRICE } = {}) {
  return { name: PROVIDER_NAME, kind: 'vertex', enabled: true, model, apiKeyEnv: KEY_ENV,
    price: { inputMicrosPerMillion: price.inputMicrosPerMillion, outputMicrosPerMillion: price.outputMicrosPerMillion } };
}

// Reasons the stored configuration breaks a rule. Empty means it is acceptable to go live.
export function liveProblems({ policy, providers, open = false }) {
  const problems = [];
  if (!policy?.enabled) problems.push('gateway policy is missing or disabled');
  else {
    if (policy.day_micros > HARD_DAY_MICROS) problems.push('day cap is above $15.00');
    if (policy.global_micros < policy.day_micros) problems.push('lifetime cap is below the day cap');
    if (policy.person_day_micros === undefined) problems.push('per-person daily cap is not set');
    else if (policy.person_day_micros > policy.day_micros) problems.push('per-person cap is above the day cap');
    if (policy.max_calls_per_run === undefined || policy.max_tokens_per_run === undefined) problems.push('per-run call and token limits are not set');
    const present = OPEN_DOOR_KEYS.filter(key => policy[key] !== undefined);
    // A policy that names some open-door limits must name all of them, in a sensible order; one that serves the open demo must have them.
    if (present.length || open) {
      for (const key of OPEN_DOOR_KEYS) if (policy[key] === undefined) problems.push(`open demo limit ${key} is not set`);
      if (policy.visitor_day_micros > policy.network_day_micros) problems.push('open demo visitor share is above the network share');
      if (policy.network_day_micros > policy.day_micros) problems.push('open demo network share is above the day cap');
      if (policy.visitor_builds_per_day > policy.network_builds_per_day) problems.push('open demo visitor builds are above the network builds');
    }
    // These are deployment invariants, not merely reasonable values. The worker
    // unit asks for 8192 and one build plus repair needs the reviewed 72k run cap.
    for (const key of ['output_tokens', 'max_calls_per_run', 'max_tokens_per_run']) {
      if (policy[key] !== livePolicy()[key]) problems.push(`gateway policy ${key} differs from the live profile`);
    }
  }
  const entry = providers?.providers?.find(row => row.name === PROVIDER_NAME);
  if (!entry || !entry.enabled) problems.push(`provider ${PROVIDER_NAME} is not enabled`);
  else {
    if (entry.kind !== 'vertex' || entry.apiKeyEnv !== KEY_ENV || entry.apiKeyFile || entry.serviceAccountFile) problems.push('provider must be Vertex express mode reading its key from the environment');
    if (!entry.price || !(entry.price.inputMicrosPerMillion > 0) || !(entry.price.outputMicrosPerMillion > 0)) problems.push('provider needs a nonzero price');
  }
  if (providers?.defaults?.default !== PROVIDER_NAME) problems.push(`${PROVIDER_NAME} is not the default provider`);
  return problems;
}

function flags(args) {
  const out = {};
  for (let i = 0; i < args.length; i += 2) {
    if (!args[i]?.startsWith('--') || args[i + 1] === undefined) throw Error(`bad arguments near ${JSON.stringify(String(args[i]).slice(0, 20))}`);
    out[args[i].slice(2)] = args[i + 1];
  }
  return out;
}

export function apply(args, env = process.env, log = console.log) {
  const file = env.SSS_DB || 'sss.db';
  const f = flags(args);
  const policy = livePolicy({
    ...(f['day-usd'] !== undefined ? { dayMicros: usdToMicros(f['day-usd']) } : {}),
    ...(f['lifetime-usd'] !== undefined ? { lifetimeMicros: usdToMicros(f['lifetime-usd']) } : {}),
    ...(f['person-usd'] !== undefined ? { personDayMicros: usdToMicros(f['person-usd']) } : {}),
    // `--open yes` turns the open-demo limits on; the next flags override their defaults. Leaving --open out re-applies a policy with none.
    ...(f.open === 'yes' ? { open: {
      ...(f['visitor-usd'] !== undefined ? { visitorDayMicros: usdToMicros(f['visitor-usd']) } : {}),
      ...(f['network-usd'] !== undefined ? { networkDayMicros: usdToMicros(f['network-usd']) } : {}),
      ...(f['builds-per-hour'] !== undefined ? { buildsPerHour: Number(f['builds-per-hour']) } : {}),
      ...(f['visitor-builds'] !== undefined ? { visitorBuildsPerDay: Number(f['visitor-builds']) } : {}),
      ...(f['network-builds'] !== undefined ? { networkBuildsPerDay: Number(f['network-builds']) } : {}),
      ...(f['visitors-per-day'] !== undefined ? { visitorsPerDay: Number(f['visitors-per-day']) } : {}),
      ...(f['visitors-per-network'] !== undefined ? { visitorsPerNetworkDay: Number(f['visitors-per-network']) } : {}),
    } } : {}),
  });
  const price = { inputMicrosPerMillion: f['price-in'] !== undefined ? Number(f['price-in']) : DEFAULT_PRICE.inputMicrosPerMillion,
    outputMicrosPerMillion: f['price-out'] !== undefined ? Number(f['price-out']) : DEFAULT_PRICE.outputMicrosPerMillion };
  const entry = liveProvider({ model: f.model ?? DEFAULT_MODEL, price });
  validateProvider(entry);
  const store = new Store(file);
  try {
    const ledger = new Ledger(store);
    // A database that never had a gateway policy (a brand new one) gets its first one here; otherwise this is a new version.
    const first = !store.db.prepare('SELECT 1 FROM gateway_policy WHERE id=1').get();
    if (first) ledger.configure(policy);
    const version = first ? 1 : ledger.setPolicy(policy);
    log(`gateway policy version ${version}: day $${policy.day_micros / 1e6}, lifetime $${policy.global_micros / 1e6}, per person per day $${policy.person_day_micros / 1e6}`
      + (policy.visitor_day_micros !== undefined ? `, open demo: per visitor $${policy.visitor_day_micros / 1e6}, per network $${policy.network_day_micros / 1e6}, ${policy.open_builds_per_hour} builds an hour` : ''));
  } finally { store.close(); }
  const data = existsSync(configPath(env)) ? readProviders(env) : { providers: [], defaults: {} };
  data.providers = data.providers.filter(row => row.name !== PROVIDER_NAME).concat(entry);
  data.defaults = { ...data.defaults, default: PROVIDER_NAME };
  saveProviders(data, env);
  log(`provider ${PROVIDER_NAME}: model ${entry.model}, key read from the ${KEY_ENV} variable at run time`);
}

export function verify(env = process.env, log = console.log) {
  const file = env.SSS_DB || 'sss.db';
  if (!existsSync(file)) { log(`no database at ${file}`); return 1; }
  const store = new Store(file);
  let policy;
  try { policy = new Ledger(store).policy(); } finally { store.close(); }
  const providers = readProviders(env);
  const problems = liveProblems({ policy, providers, open: env.SSS_DEMO_OPEN === '1' });
  for (const problem of problems) log(`PROBLEM: ${problem}`);
  if (!problems.length) log(`live profile ok: day $${policy.day_micros / 1e6}, lifetime $${policy.global_micros / 1e6}, per person $${policy.person_day_micros / 1e6}, model ${providers.providers.find(row => row.name === PROVIDER_NAME).model}`);
  return problems.length ? 1 : 0;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (command === 'apply') apply(rest);
    else if (command === 'verify') process.exitCode = verify();
    else { console.error('usage: live-profile.js apply [--day-usd N] [--lifetime-usd N] [--person-usd N] [--open yes ...] [--model ID] [--price-in N] [--price-out N] | verify'); process.exitCode = 2; }
  } catch (error) { console.error(`live-profile: ${error.message}`); process.exitCode = 1; }
}
