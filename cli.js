import { existsSync } from 'node:fs';
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { Store } from './core/store.js';
import { restoreBackup, verifyBackup, writeBackup } from './core/backup.js';
import { promoteStandby, pruneBackups, replicate } from './core/standby.js';
import { Worker } from './worker/runner.js';
import { killed, setKill } from './worker/control.js';
import { watchdog } from './worker/watchdog.js';
import { DockerCli } from './worker/container.js';
import { builtInBuilderRegistry } from './worker/adapter-contract.js';
import { Ledger, fixturePolicy, rateWithSystemText } from './gateway/ledger.js';
import { Gateway, ChatGateway, createGatewayServer, providerGateway } from './gateway/http.js';
import { QuestGateway } from './gateway/quest.js';
import { EffortGateway } from './gateway/effort.js';
import { EffortWorker } from './app/effort.js';
import { ledgerGuard } from './worker/ledger-guard.js';
import { SPEC_INSTRUCTIONS } from './effort/spec.js';
import { EFFORT_SYSTEM, effortProviderRequest } from './effort/prompt.js';
import { fixtureProvider, fixtureChatProvider } from './gateway/fixture.js';
import { readFileSync, writeFileSync, mkdirSync, statSync, unlinkSync, chmodSync, existsSync as fileExistsSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, resolve as resolvePath } from 'node:path';
import { readProviders, saveProviders, validateProvider, providerFor, meteredProviderFor } from './provider/config.js';
import { redact } from './provider/safe-http.js';
import { buildFromPreset, describePresets } from './provider/presets.js';
import { SYSTEM_PROMPT } from './worker/builder/index.js';
import { Auth } from './app/auth.js';
import { OidcLogin } from './app/oidc.js';
import { OidcProvider } from './app/oidc-provider.js';
import { TeamsBot, loadTeamsConfig, writeTeamsAppFolder } from './channels/teams-bot.js';
import { createServerFor, isLoopback } from './app/http.js';
import { createBundleServer } from './app/bundle-origin.js';
import { Integrations, recoverStaleSending } from './app/integrations.js';
import { SlackConnector, SLACK_SCOPES, readSlackConfig, slackConfigPath, slackManifest, slackSecrets, toYaml } from './channels/slack.js';
import { questModelService } from './provider/quest-service.js';
import { QUEST_SYSTEM } from './provider/vision-quest.js';
import { validateCompletion } from './provider/index.js';
import { migrationStatus, SCHEMA_VERSION, userVersion } from './core/migrations.js';
import { appendAudit, verifyAudit, auditRows, formatAudit } from './core/audit.js';
import { kindOf } from './core/errors.js';
import { runReanalysis } from './reanalysis/run.js';
import { startReanalysisSchedule } from './reanalysis/schedule.js';
import { AnalysisGateway } from './gateway/analysis.js';
import { modelMessages } from './intelligence/prompt.js';
import { doctor } from './app/ops.js';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { pilotReport, resetPilot, seedPilot } from './pilot/kit.js';
import { handoffMarkdown, handoffPackage } from './handoff/export.js';
import { OpenDemo } from './app/open-demo.js';

// Export signing: HMAC-SHA256 with a 32-byte key file. The same kind of key file as backup encryption.
const readExportKey = (keyFile, create) => {
  if (create && !fileExistsSync(keyFile)) writeFileSync(keyFile, randomBytes(32), { mode: 0o600, flag: 'wx' });
  const key = readFileSync(keyFile);
  if (key.length !== 32) throw new Error('export key file must hold exactly 32 bytes');
  return key;
};
const signExport = (text, key) => `hmac-sha256:${createHmac('sha256', key).update(text).digest('hex')}`;
const verifyExport = (text, signature, key) => { const expected = Buffer.from(signExport(text, key)); const given = Buffer.from(String(signature)); return expected.length === given.length && timingSafeEqual(expected, given); };

const fail = message => {
  throw new Error(message);
};

const SECRET_REFUSAL = 'refused: a secret on the command line would show in the process list and shell history. '
  + 'Pass it with --secret-stdin, --secret-env NAME, or --secret-file PATH.';

// The secret comes from stdin, a named environment variable, or a file. Exactly one source is required.
function secretFrom(args, env) {
  const sources = ['--secret-stdin', '--secret-env', '--secret-file'].filter(flag => args.includes(flag));
  if (sources.length !== 1) fail('give exactly one of --secret-stdin, --secret-env NAME, or --secret-file PATH');
  const flag = sources[0];
  const operand = args[args.indexOf(flag) + 1];
  let secret;
  if (flag === '--secret-stdin') secret = readFileSync(0, 'utf8');
  else if (flag === '--secret-env') {
    if (!/^[A-Z_][A-Z0-9_]*$/.test(operand || '')) fail('--secret-env needs an environment variable name');
    secret = env[operand];
  } else {
    if (!operand) fail('--secret-file needs a path');
    secret = readFileSync(operand, 'utf8');
  }
  secret = String(secret ?? '').replace(/\r?\n$/, '');
  if (!secret) fail('the secret is empty');
  return secret;
}

// Every command that changes state leaves one row in admin_audit. Reads, verify, export and serve do not.
const ADMIN = {
  init: () => 'init',
  restore: () => 'restore',
  import: () => 'import',
  backup: () => 'backup',
  migrate: args => (args.includes('--check') ? null : 'migrate'),
  invite: args => (['create', 'revoke'].includes(args[0]) ? `invite ${args[0]}` : null),
  person: args => (['disable', 'enable', 'promote', 'demote', 'reset'].includes(args[0]) ? `person ${args[0]}` : null),
  group: args => (['create', 'add', 'remove'].includes(args[0]) ? `group ${args[0]}` : null),
  session: args => (args[0] === 'revoke' ? 'session revoke' : null),
  token: args => (args[0] === 'create' ? 'token create' : null),
  kill: args => (['set', 'clear'].includes(args[0]) ? `kill ${args[0]}` : null),
  provider: args => (['add', 'default', 'remove', 'disable'].includes(args[0]) ? `provider ${args[0]}` : null),
  erase: () => 'erase',
  research: args => ['enable', 'disable'].includes(args[0]) ? `research ${args[0]}` : null,
  integration: args => {
    if (['source', 'destination'].includes(args[0]) && ['add', 'disable', 'remove'].includes(args[1])) return `integration ${args[0]} ${args[1]}`;
    return args[0] === 'outbox' && ['retry', 'drop', 'deliver'].includes(args[1]) ? `outbox ${args[1]}` : null;
  },
  channel: args => args[0] === 'map' && args[1] === 'add' ? 'channel map add' : null,
  scim: args => (['org add', 'token create', 'token revoke', 'map add', 'map remove'].includes(`${args[0]} ${args[1]}`) ? `scim ${args[0]} ${args[1]}` : null),
  gateway: args => {
    if (args[0] === 'fixture-enable') return 'gateway fixture-enable';
    if (args[0] === 'policy' && args[1] === 'set') return 'gateway policy set';
    if (['mint', 'revoke'].includes(args[0])) return `gateway ${args[0]}`;
    return args[0] === 'holds' && args[1] === 'release' ? 'gateway holds release' : null;
  },
};
// Operator-chosen names and IDs only. A secret is never one of these flags, so it can never be recorded.
const AUDITED_FLAGS = ['--id', '--name', '--preset', '--person', '--item', '--org', '--role', '--digest', '--from', '--to', '--group', '--issuer', '--link', '--actor', '--reason', '--body-hash'];
const auditDetail = args => JSON.stringify(Object.fromEntries(AUDITED_FLAGS.filter(flag => args.includes(flag))
  .map(flag => [flag, args[args.indexOf(flag) + 1]])));

function recordAdmin(file, command, outcome, detail) {
  const store = new Store(file);
  try {
    appendAudit(store.db, { at: new Date().toISOString(), command, outcome, detail });
  } finally {
    store.close();
  }
}

export async function main(argv = process.argv.slice(2), env = process.env, write = console.log) {
  const [command, ...args] = argv;
  const label = ADMIN[command] ? ADMIN[command](args) : null;
  if (!label) return run(argv, env, write);
  const file = env.SSS_DB || 'sss.db';
  let outcome = 'ok';
  try {
    const code = await run(argv, env, write);
    if (code) outcome = 'refused';
    return code;
  } catch (error) {
    outcome = kindOf(error) === 'bug' ? 'failed' : kindOf(error);
    throw error;
  } finally {
    // A missing database changed nothing, so there is nothing to record it in.
    if (existsSync(file)) {
      try {
        recordAdmin(file, label, outcome, auditDetail(args));
      } catch (auditError) {
        // A failed command keeps its own error. A successful one must not finish without its audit row.
        if (outcome === 'ok') throw auditError;
      }
    }
  }
}

// Every serve refusal happens here, before the database is opened or any socket exists.
// Fixed rules, no config file: loopback needs nothing extra; any other bind needs direct TLS or one trusted proxy hop.
export function serveSettings(args, env = {}) {
  const value = flag => {
    const index = args.indexOf(flag);
    return index < 0 ? undefined : args[index + 1];
  };
  const port = Number(value('--port') || '8080');
  const host = value('--host') || '127.0.0.1';
  if (!/^[0-9a-fA-F:.]+$/.test(host)) fail('--host must be an IP address');
  const tlsCert = value('--tls-cert');
  const tlsKey = value('--tls-key');
  if (Boolean(tlsCert) !== Boolean(tlsKey)) fail('refused: --tls-cert and --tls-key must be given together');
  const trustedProxy = args.includes('--trusted-proxy');
  const insecure = args.includes('--insecure-cookies');
  if (args.includes('--disable-password-login') && !args.includes('--oidc-config')) fail('refused: --disable-password-login requires --oidc-config');
  const loopback = isLoopback(host);
  const tls = Boolean(tlsCert);
  if (!loopback && !tls && !trustedProxy) {
    fail(`refused: ${host} is not loopback. Give --tls-cert and --tls-key, or --trusted-proxy behind a TLS front end on this host.`);
  }
  if (insecure && (!loopback || tls || trustedProxy)) {
    fail('refused: --insecure-cookies is for plain HTTP on loopback only; it cannot be used with a non-loopback host, TLS, or a trusted proxy.');
  }
  const origin = value('--origin') || `${tls ? 'https' : 'http'}://127.0.0.1:${port}`;
  const bundlePortValue = value('--bundle-port');
  const bundlePort = bundlePortValue === undefined ? null : Number(bundlePortValue);
  const bundleHostSuffix = value('--bundle-host-suffix') || 'localhost';
  if (bundlePort !== null && (!Number.isInteger(bundlePort) || bundlePort < 1 || bundlePort > 65535 || !/^[a-z0-9.-]+$/i.test(bundleHostSuffix))) fail('refused: invalid bundle listener settings');
  const bundlePublicUrl = value('--bundle-public-url') || null;
  if (bundlePublicUrl !== null) {
    let u; try { u = new URL(bundlePublicUrl); } catch { fail('refused: --bundle-public-url is not a URL'); }
    if (bundlePort === null || u.protocol !== 'https:' || u.pathname !== '/' || u.search || u.hash) fail('refused: --bundle-public-url needs --bundle-port and a bare https origin');
    if (u.origin === new URL(origin).origin) fail('refused: bundle origin could equal the app origin');
  }
  const appUrl = new URL(origin);
  if (bundlePort !== null && (appUrl.hostname.toLowerCase() === bundleHostSuffix.toLowerCase() || appUrl.hostname.toLowerCase().endsWith(`.${bundleHostSuffix.toLowerCase()}`)) && Number(appUrl.port || (appUrl.protocol === 'https:' ? 443 : 80)) === bundlePort) fail('refused: bundle origin could equal the app origin');
  return {
    port, host, origin, secure: !insecure, trustedProxy, bundlePort, bundleHostSuffix, bundlePublicUrl,
    tls: tls ? { cert: readFileSync(tlsCert), key: readFileSync(tlsKey) } : null, auditLog: value('--audit-log') || null,
  };
}

// SIGTERM (and SIGINT) closes the listener first, so no request is mid-write when the database closes.
// A second signal does nothing; the first one decides the exit code.
export function stopOnSignal(server, store, { proc = process, exit = code => process.exit(code), write = message => console.error(message),
  timers = [], stops = [], bundleServer = null, timeoutMs = 15_000, setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
  let stopping = false;
  const stop = signal => {
    // A second signal changes nothing: the deadline below already guarantees the process exits.
    if (stopping) return;
    stopping = true;
    for (const timer of timers) clearTimer(timer);   // clearTimeout also clears intervals
    for (const close of stops) { try { close(); } catch (error) { write(`shutdown cleanup failed: ${error.message}`); } }
    try { bundleServer?.close(); } catch (error) { write(`bundle listener did not close cleanly: ${error.message}`); }
    server.closeIdleConnections?.();
    let finished = false;
    const finish = error => {
      if (finished) return; finished = true; clearTimer(deadline);
      if (error) write(`listener did not close cleanly: ${error.message}`);
      try { store.close(); } catch (closeError) { write(`database did not close cleanly: ${closeError.message}`); }
      exit(error ? 1 : 0);
    };
    const deadline = setTimer(() => finish(new Error(`shutdown exceeded ${timeoutMs}ms`)), timeoutMs);
    deadline.unref?.();
    server.close(error => {
      finish(error);
    });
  };
  proc.on('SIGTERM', stop);
  proc.on('SIGINT', stop);
  return stop;
}

// `provider add --preset NAME`: everything but the model, the credential reference and the prices comes from the preset.
// Prices are never defaulted. A secret is never a flag: only the name of its variable or the path of its file.
const PRICE = /^\d{1,15}$/;
function presetCandidate(preset, value, args) {
  const input = value('--input-price'); const output = value('--output-price');
  if ((input === undefined) !== (output === undefined)) fail('give both --input-price and --output-price');
  if (input !== undefined && (!PRICE.test(input) || !PRICE.test(output))) fail('prices are whole micro-dollars per million tokens');
  for (const flag of ['--api-key', '--key', '--secret', '--client-secret']) if (args.includes(flag)) fail('refused: a key on the command line would show in the process list and shell history. Name its variable with --key-env or its file with --key-file.');
  const tenantId = value('--entra-tenant'); const clientId = value('--entra-client');
  const clientSecretEnv = value('--client-secret-env'); const clientSecretFile = value('--client-secret-file');
  const entra = tenantId || clientId || clientSecretEnv || clientSecretFile ? { tenantId, clientId,
    ...(clientSecretEnv !== undefined ? { clientSecretEnv } : {}), ...(clientSecretFile !== undefined ? { clientSecretFile } : {}) } : undefined;
  const model = value('--model') || fail('missing --model');
  return buildFromPreset(preset, { name: value('--name'), model, enabled: !args.includes('--disabled'),
    price: input === undefined ? undefined : { inputMicrosPerMillion: Number(input), outputMicrosPerMillion: Number(output) },
    apiKeyEnv: value('--key-env'), apiKeyFile: value('--key-file'), entra,
    resource: value('--resource'), deployment: value('--deployment'), apiVersion: value('--api-version'), endpointDomain: value('--endpoint-domain'),
    region: value('--region'), project: value('--project'), location: value('--location'), serviceAccountFile: value('--service-account-file'),
    host: value('--host'), port: value('--port'), maxTokensField: value('--max-tokens-field') });
}

// Builds the metered Effort gateway: the fixture lane with --fixture, otherwise the named provider through the ledger.
function effortGatewayFor(store, args, value, env, write) {
  if (args.includes('--fixture')) {
    const ledger = new Ledger(store);
    write('Effort fixture enabled. No real provider is configured.');
    return new EffortGateway(ledger, fixtureProvider);
  }
  const name = value('--effort-provider') || readProviders(env).defaults.default || fail('missing --effort-provider or configured default');
  const selected = meteredProviderFor(name, env); const ledger = new Ledger(store, { rate: rateWithSystemText(selected.rate, EFFORT_SYSTEM, SPEC_INSTRUCTIONS) });
  const gateway = new EffortGateway(ledger, async input => {
    const specDraft = JSON.parse(input.input).task === 'spec_prepare';
    const signal = AbortSignal.timeout(ledger.policy().timeout_ms);
    const request = specDraft
      ? { system: SPEC_INSTRUCTIONS, messages: [{ role: 'user', content: input.input }], maxOutputTokens: input.max_output_tokens, model: input.model, signal }
      : effortProviderRequest(input.input, { maxOutputTokens: input.max_output_tokens, model: input.model, signal });
    const result = validateCompletion(await selected.provider.complete(request));
    return { output: result.text, usage: { input_tokens: result.usage.inputTokens, output_tokens: result.usage.outputTokens } };
  }, { screen: selected.provider.privacy });
  write(`Effort enabled. provider=${name}; model=${selected.rate.model}`);
  return gateway;
}

async function run(argv, env, write) {
  const [command, ...args] = argv;
  const value = flag => {
    const index = args.indexOf(flag);
    return index < 0 ? undefined : args[index + 1];
  };
  const served = command === 'serve' ? serveSettings(args, env) : null;
  const file = env.SSS_DB || 'sss.db';
  if (command === 'replicate') {
    const to = value('--to') || fail('usage: replicate --to DIR [--key-file FILE] [--every 5m|30s|1h] [--keep N] [--once]');
    const keep = Number(value('--keep') || '7');
    if (!Number.isInteger(keep) || keep < 1) fail('--keep must be a positive whole number');
    await replicate({ file, to, keyFile: value('--key-file') || null, keep, every: value('--every') || '5m', once: args.includes('--once'), log: write });
    return;
  }
  if (command === 'standby') {
    const from = value('--from') || fail('usage: standby --from DIR --db FILE [--key-file FILE] [--max-age 15m] [--force]');
    const db = value('--db') || fail('standby needs --db FILE');
    const maxAge = value('--max-age') || '15m';
    const match = /^(\d+)(s|m|h)$/.exec(maxAge);
    if (!match || Number(match[1]) < 1) fail('--max-age must be like 30s, 15m, or 1h');
    const maxAgeMs = Number(match[1]) * ({ s: 1000, m: 60_000, h: 3_600_000 }[match[2]]);
    write(JSON.stringify(promoteStandby({ from, db, keyFile: value('--key-file') || null, maxAgeMs, force: args.includes('--force') })));
    return;
  }
  if (command === 'slack') {
    // Neither command opens the database. Neither prints a secret: `check` only says whether the named variables are set.
    if (args[0] === 'manifest') {
      const format = value('--format') || 'yaml';
      if (!['yaml', 'json'].includes(format)) fail('--format must be yaml or json');
      const url = value('--url') || fail('usage: slack manifest --url https://your-host [--name NAME] [--command /see] [--format yaml|json]');
      const manifest = slackManifest({ url, name: value('--name') || undefined, command: value('--command') || readSlackConfig(env)?.command || '/see' });
      write(format === 'json' ? JSON.stringify(manifest, null, 2) : toYaml(manifest));
      return;
    }
    if (args[0] === 'check') {
      const config = readSlackConfig(env) || fail(`no Slack config at ${slackConfigPath(env)}`);
      const problems = [];
      try { slackSecrets(config, env); } catch (error) { problems.push(error.message); }
      write(JSON.stringify({ ok: problems.length === 0, enabled: config.enabled, app: config.appId, workspaces: config.workspaces.length,
        channels: Object.keys(config.channels).length, directMessages: Boolean(config.directMessages), command: config.command, scopes: SLACK_SCOPES, problems }, null, 2));
      if (problems.length) process.exitCode = 1;
      return;
    }
    fail('use slack manifest --url https://your-host [--format yaml|json], or slack check');
  }
  if (command === 'oidc' && args[0] === 'check') {
    // `oidc check --config FILE`: contact the provider (discovery and keys only, no sign-in) and say what is ready or missing.
    const configFile = value('--config') || fail('usage: oidc check --config FILE');
    let oidcConfig; try { oidcConfig = JSON.parse(readFileSync(configFile, 'utf8')); } catch { fail('OIDC configuration is invalid'); }
    let report;
    try { report = (await OidcProvider.create(oidcConfig, { secure: !oidcConfig.allowInsecureLoopbackForDevelopment, env })).describe(); }
    catch (error) { write(JSON.stringify({ ok: false, lines: [{ level: 'fail', text: String(error.message) }] }, null, 2)); process.exitCode = 1; return; }
    write(JSON.stringify(report, null, 2)); if (!report.ok) process.exitCode = 1;
    return;
  }
  if (command === 'teams') {
    // `teams manifest --config FILE --out DIR`: write the Teams app package folder (manifest.json and two icons). No network,
    // no secret needed: the manifest only names the bot's app ID.
    if (args[0] !== 'manifest') fail('use teams manifest --config FILE --out DIR');
    const configFile = value('--config') || fail('missing --config FILE');
    const out = value('--out') || fail('missing --out DIR');
    let files;
    try { files = writeTeamsAppFolder(loadTeamsConfig(configFile, { env, requireSecret: false }), out); } catch (error) { fail(error.message); }
    write(`Teams app folder written to ${out}: ${files.join(', ')}. Zip those files (not the folder) and upload the zip in Teams.`);
    return;
  }
  if (command === 'audit' && args[0] === 'export') {
    if (!existsSync(file)) fail(`database missing at ${file}; nothing was created`);
    const since = value('--since');
    if (since !== undefined && !Number.isFinite(Date.parse(since))) fail('--since must be an ISO timestamp');
    const format = value('--format') || 'jsonl'; const store = new Store(file);
    try { write(formatAudit(auditRows(store.db, since || null), format).trimEnd()); } finally { store.close(); }
    return;
  }
  if (command === 'doctor') {
    const report = doctor(file, { backupDir: value('--backup-dir') || null, serveArgs: args, nodeVersion: process.versions.node });
    const bad = !report.database.present || !report.database.readable || report.database.schema_version !== SCHEMA_VERSION
      || report.chains.audit?.ok === false || report.chains.items?.some(row => !row.ok) || report.chains.knowledge?.ok === false
      || report.permissions.database?.owner_only === false || report.permissions.key_files?.some(row => !row.owner_only)
      || report.backup?.fresh === false || !report.serve.ok || !report.node.ok;
    if (args.includes('--json')) write(JSON.stringify(report));
    else {
      write(`database: ${report.database.present ? (report.database.readable ? 'readable' : 'unreadable') : 'missing'}`);
      write(`schema: ${report.database.schema_version ?? 'unknown'} (code ${SCHEMA_VERSION})`);
      write(`chains: items=${report.chains.items?.every(row => row.ok) ? 'ok' : 'failed'} knowledge=${report.chains.knowledge?.ok ? 'ok' : 'failed'} audit=${report.chains.audit?.ok ? 'ok' : 'failed'}`);
      write(`kill latch: ${report.kill_latch}; database permissions: ${report.permissions.database?.owner_only ? 'owner-only' : 'unsafe'}`);
      if (report.backup) write(`newest backup: ${report.backup.fresh ? 'fresh' : 'stale or unreadable'}`);
    }
    return bad ? 1 : 0;
  }
  if (command === 'backup' && args[0] === 'verify') {
    const source = value('--from') || fail('missing --from'); const dir = mkdtempSync(join(tmpdir(), 'sss-backup-verify-'));
    try { const result = verifyBackup(source, join(dir, 'restored.sqlite'), { keyFile: value('--key-file') || null }); write(`backup verified: ${result.manifest.events} events`); }
    finally { rmSync(dir, { recursive: true, force: true }); }
    return;
  }
  if (command === 'backup' && args[0] === 'prune') {
    const dir = value('--dir') || fail('missing --dir'); const keep = Number(value('--keep') || fail('missing --keep'));
    if (!Number.isInteger(keep) || keep < 1 || !existsSync(dir)) fail('--keep must be a positive whole number and --dir must exist');
    const result = pruneBackups(dir, keep, { keyFile: value('--key-file') || null });
    write(`backup prune: removed=${result.removed} retained=${result.retained}`); return;
  }
  // Restore must run before opening SQLite. Opening a missing target would create it.
  if (command === 'restore') {
    const source = value('--from') || fail('missing --from');
    const manifest = restoreBackup(source, file, { keyFile: value('--key-file') || null });
    write(`restored and verified: ${manifest.events} events; the restored copy starts stopped (kill set)`);
    return;
  }
  // Reporting never opens the store for writing. --check reads the file and nothing else.
  if (command === 'migrate' && args.includes('--check')) {
    write(JSON.stringify(migrationStatus(file)));
    return;
  }
  // Import loads an export (`node cli.js export > file`) into a NEW database. It never touches an existing one, and it
  // removes what it started if anything fails, so a half-imported database cannot be mistaken for a real one.
  if (command === 'import') {
    const source = value('--from') || fail('missing --from FILE (an export made with `export`)');
    if (existsSync(file)) fail('import needs a new database: point SSS_DB at a path that does not exist yet');
    let text = readFileSync(source, 'utf8');
    // A signed export ends with a signature line over everything before it. With --verify-key it must be present and correct.
    const signed = /\n\{"signature":"hmac-sha256:[a-f0-9]{64}"\}\n?$/.exec(text);
    if (signed) {
      const body = text.slice(0, signed.index + 1);
      if (args.includes('--verify-key') && !verifyExport(body, JSON.parse(signed[0]).signature, readExportKey(value('--verify-key') || fail('--verify-key needs a key file'), false))) fail('export signature does not match: refusing to import');
      text = body;
    } else if (args.includes('--verify-key')) fail('export is not signed: refusing to import');
    const target = new Store(file);
    try {
      target.importJsonl(text, { keepAuthority: args.includes('--keep-leaders') });
      const bad = target.verifyAll().filter(row => !row.ok);
      if (bad.length || !target.knowledge.verify().ok) throw new Error('imported data does not verify');
      write(JSON.stringify({ imported: source, items: target.verifyAll().length, knowledge_records: target.knowledge.entries().length, groups: target.groups().length,
        next: 'No accounts are imported and nobody keeps leader authority. Run `init --id <leader>` to create the first leader, then invite everyone else (or turn on single sign-on) and promote leaders with `person promote`. Only import a file you made yourself or verified with --verify-key.' }));
      target.close();
    } catch (error) {
      try { target.close(); } catch {}
      for (const suffix of ['', '-wal', '-shm']) rmSync(`${file}${suffix}`, { force: true });
      throw error;
    }
    return;
  }
  // Opening a missing file would create an empty database with no stop latch and report success.
  // Known exception, owner decision pending: `integration source add` still creates the file because
  // test/slice13.test.mjs ("integration CLI never prints secrets") depends on that behavior.
  // The preset catalog is fixed text in the code; listing it reads no file and needs no database.
  if (command === 'provider' && args[0] === 'list' && args.includes('--presets')) {
    for (const preset of describePresets()) write(JSON.stringify(preset));
    return;
  }
  const addsSourceToNewDatabase = command === 'integration' && args[0] === 'source' && args[1] === 'add';
  if (command !== 'init' && !addsSourceToNewDatabase && !existsSync(file)) fail(`database missing at ${file}; nothing was created`);
  const store = new Store(file);
  if (command === 'migrate') {
    write(JSON.stringify({ current: userVersion(store.db), target: SCHEMA_VERSION }));
    return;
  }
  const auth = new Auth(store);
  const integrations = new Integrations(store);
  if (command === 'channel') {
    if (args[0] !== 'map' || args[1] !== 'add') fail('use channel map add --channel teams --tenant ID --team ID --external-user ID --person ID');
    const channel = value('--channel') || fail('missing --channel');
    // Teams tenant and Entra object IDs are GUIDs; the connector compares them in lower case, so they are stored that way.
    const teamsGuid = entry => (channel === 'teams' && typeof entry === 'string' ? entry.toLowerCase() : entry);
    const tenant = teamsGuid(value('--tenant') || fail('missing --tenant'));
    const team = value('--team') || fail('missing --team');
    const external = teamsGuid(value('--external-user') || fail('missing --external-user'));
    const person = value('--person') || fail('missing --person');
    if (!/^[a-z0-9_-]{1,32}$/i.test(channel) || ![tenant, team, external, person].every(entry => typeof entry === 'string' && entry.length <= 200)) fail('invalid channel mapping');
    store.actor(person);
    store.db.prepare('INSERT INTO channel_teams(channel,tenant_id,team_id,enabled,revoked) VALUES(?,?,?,?,0) ON CONFLICT(channel,tenant_id,team_id) DO UPDATE SET enabled=1,revoked=0').run(channel, tenant, team, 1);
    store.db.prepare('INSERT INTO channel_identities(channel,tenant_id,external_user_id,person,enabled) VALUES(?,?,?,?,1) ON CONFLICT(channel,tenant_id,external_user_id) DO UPDATE SET person=excluded.person,enabled=1').run(channel, tenant, external, person);
    write(`channel mapping added for ${channel}`);
  } else if (command === 'integration') {
    const kind = args[0]; const action = args[1];
    if (kind === 'source' && action === 'add') {
      if (args.includes('--secret')) { store.close(); write(SECRET_REFUSAL); return 2; }
      await integrations.addSource(value('--name') || fail('missing --name'), secretFrom(args, env), Number(value('--rate-limit') || '30'));
      write(`integration source ${value('--name')} added`);
    } else if (kind === 'source' && action === 'list') {
      for (const row of await integrations.list('source')) write(JSON.stringify(row));
    } else if (kind === 'destination' && action === 'add') {
      if (args.includes('--secret')) { store.close(); write(SECRET_REFUSAL); return 2; }
      await integrations.addDestination(value('--name') || fail('missing --name'), value('--url') || fail('missing --url'), secretFrom(args, env), { includeText: args.includes('--include-text'), allowLoopback: args.includes('--allow-loopback') });
      write(`integration destination ${value('--name')} added`);
    } else if (kind === 'destination' && action === 'list') {
      for (const row of await integrations.list('destination')) write(JSON.stringify(row));
    } else if (kind === 'outbox' && action === 'list') {
      for (const row of await integrations.outbox()) write(JSON.stringify(row));
    } else if (kind === 'outbox' && action === 'deliver') {
      await recoverStaleSending(store, Date.now());
      let delivered = 0; while (await integrations.deliverOnce()) delivered += 1;
      write(`outbox attempts: ${delivered}`);
    } else if (kind === 'outbox' && (action === 'retry' || action === 'drop')) {
      const id = Number(value('--id') || fail('missing --id'));
      if (!Number.isSafeInteger(id)) fail('--id must be a whole number');
      if (action === 'retry') await integrations.retry(id); else await integrations.drop(id);
      write(`outbox row ${id} ${action === 'retry' ? 'set to pending' : 'dropped'}`);
    } else if (['source', 'destination'].includes(kind) && action === 'rotate') {
      if (args.includes('--secret')) { store.close(); write(SECRET_REFUSAL); return 2; }
      const name = value('--name') || fail('missing --name');
      await integrations.rotate(kind, name, secretFrom(args, env), Number(value('--overlap-hours') || '24'));
      write(`integration ${kind} ${name} rotated; the old secret also works for ${value('--overlap-hours') || '24'} hours`);
    } else if (['source', 'destination'].includes(kind) && ['disable', 'remove'].includes(action)) {
      const name = value('--name') || fail('missing --name');
      if (action === 'disable') await integrations.setEnabled(kind, name, false); else await integrations.remove(kind, name);
      write(`integration ${kind} ${name} ${action === 'disable' ? 'disabled' : 'removed'}`);
    } else fail('expected integration source, destination, or outbox command');
  } else if (command === 'research') {
    if (args[0] === 'status') write(JSON.stringify(store.db.prepare('SELECT source,enabled FROM research_config ORDER BY source').all()));
    else if (['enable', 'disable'].includes(args[0]) && value('--source') === 'this_workspace') {
      store.db.prepare('UPDATE research_config SET enabled=? WHERE source=?').run(args[0] === 'enable' ? 1 : 0, 'this_workspace');
      write(`this_workspace research ${args[0] === 'enable' ? 'enabled' : 'disabled'}; no external sources connected`);
    } else fail('use research status or research enable/disable --source this_workspace');
  } else if (command === 'reanalysis') {
    if (args[0] !== 'run') fail('use reanalysis run [--limit N] [--verify]');
    const limit = Number(value('--limit') || '20');
    if (!Number.isSafeInteger(limit) || limit < 1) fail('--limit must be a positive integer');
    let verify = null;
    if (args.includes('--verify')) {
      const name = value('--analysis-provider') || readProviders(env).defaults.default || fail('missing --analysis-provider or configured default');
      const selected = meteredProviderFor(name, env); const ledger = new Ledger(store, { rate: selected.rate });
      if (!ledger.policy().enabled) fail('gateway is disabled');
      const gateway = new AnalysisGateway(ledger, async input => {
        const shown = modelMessages(input.input);
        const result = validateCompletion(await selected.provider.complete({ system: shown.system, messages: [{ role: 'user', content: shown.user }], maxOutputTokens: input.max_output_tokens, model: input.model, signal: AbortSignal.timeout(ledger.policy().timeout_ms) }));
        return { output: result.text, usage: { input_tokens: result.usage.inputTokens, output_tokens: result.usage.outputTokens } };
      });
      verify = (prompt, context) => gateway.ask(context.person, context.idem, prompt);
    }
    const result = await runReanalysis(store, { now: new Date().toISOString(), limit, verify });
    write(`reanalysis: deltas=${result.deltas.length} annexes=${result.annexes.length} digest_entries=${result.delivery.entries} pings=${result.delivery.pinged}`);
  } else if (command === 'pilot') {
    if (args[0] === 'seed') {
      const departments = Number(value('--departments')); const people = Number(value('--people'));
      const result = seedPilot(store, { departments, people, forceEmpty: args.includes('--force-empty') });
      write(JSON.stringify(result));
    } else if (args[0] === 'reset') {
      // The marker stays on a database after people start using it for real, so a reset must be asked for in full.
      if (!args.includes('--confirm-erase-everything')) fail('pilot reset deletes EVERYTHING in this database, including anything added after seeding; add --confirm-erase-everything to proceed');
      resetPilot(store); write('pilot database reset');
    } else if (args[0] === 'report') write(JSON.stringify(pilotReport(store), null, 2));
    else fail('use pilot seed --departments N --people M [--force-empty], pilot reset, or pilot report');
  } else if (command === 'handoff' && args[0] === 'export') {
    const item = args[1] || fail('missing ITEM'); const format = value('--format') || 'json';
    if (!['json', 'md'].includes(format)) fail('--format must be json or md');
    const packet = handoffPackage(store, { item, actor: value('--actor') });
    write(format === 'md' ? handoffMarkdown(packet).trimEnd() : JSON.stringify(packet, null, 2));
  } else if (command === 'erase') {
    // Removes the body text from the live database. Backups and earlier copies are not changed.
    // The actor must be a registered leader or steward of the item. The reason is written to the admin audit.
    const item = value('--item') || fail('missing --item');
    const bodyHash = value('--body-hash') || fail('missing --body-hash');
    const actor = value('--actor') || fail('missing --actor');
    const reason = value('--reason') || fail('missing --reason');
    const ground = value('--ground');
    store.erase(item, bodyHash, actor, new Date().toISOString(), ground ? { ground, note: reason } : {});
    write(`erased body ${bodyHash} in item ${item}`);
  } else if (command === 'provider') {
    const subcommand = args[0];
    if (subcommand === 'list') {
      const data = readProviders(env);
      for (const provider of data.providers) write(JSON.stringify({ ...provider, apiKey: undefined }));
      write(JSON.stringify({ defaults: data.defaults }));
    } else if (subcommand === 'add') {
      const preset = value('--preset');
      if (preset && args.includes('--file')) fail('give --preset or --file, not both');
      const candidate = preset ? presetCandidate(preset, value, args) : JSON.parse(readFileSync(value('--file') || fail('missing --file or --preset'), 'utf8'));
      validateProvider(candidate);
      if (Object.hasOwn(candidate, 'apiKey')) fail('credentials belong in an environment variable or file, never config');
      const data = readProviders(env);
      if (data.providers.some(provider => provider.name === candidate.name)) fail('provider already exists');
      data.providers.push(candidate);
      const org = value('--default-org');
      if (org) data.defaults[org] = candidate.name;
      saveProviders(data, env); write(`provider ${candidate.name} added${org ? ` and set as ${org} default` : ''}`);
    } else if (subcommand === 'default') {
      const org = value('--org') || fail('missing --org'); const name = value('--name') || fail('missing --name');
      const data = readProviders(env); const entry = data.providers.find(provider => provider.name === name && provider.enabled);
      if (!entry) fail('provider is not enabled'); data.defaults[org] = name; saveProviders(data, env);
      write(`provider ${name} set as ${org} default`);
    } else if (subcommand === 'remove' || subcommand === 'disable') {
      const name = value('--name') || fail('missing --name'); const data = readProviders(env);
      const index = data.providers.findIndex(provider => provider.name === name);
      if (index < 0) fail('unknown provider');
      if (subcommand === 'remove') data.providers.splice(index, 1);
      else data.providers[index] = { ...data.providers[index], enabled: false };
      for (const [org, selected] of Object.entries(data.defaults)) if (selected === name) delete data.defaults[org];
      saveProviders(data, env); write(`provider ${name} ${subcommand}d`);
    } else if (subcommand === 'test') {
      const name = value('--name') || fail('missing --name'); const config = readProviders(env);
      const entry = config.providers.find(provider => provider.name === name && provider.enabled);
      if (!entry) fail('provider is not enabled');
      const maxOutputTokens = Number(value('--max-output') || '1');
      if (!Number.isSafeInteger(maxOutputTokens) || maxOutputTokens < 1 || maxOutputTokens > 16) fail('test max output must be 1 through 16');
      const worst = Math.ceil((entry.price.inputMicrosPerMillion + entry.price.outputMicrosPerMillion * maxOutputTokens) / 1_000_000);
      write(`One test call will reserve at most ${worst} micro-dollars. Continuing.`);
      const result = await providerFor(name, env).complete({ system: 'Reply with OK.', messages: [{ role: 'user', content: 'OK' }], maxOutputTokens, model: entry.model, signal: AbortSignal.timeout(entry.timeoutMs || 10_000) });
      write(JSON.stringify({ provider: name, usage: result.usage, text: redact(result.text) }));
    } else fail('expected provider add, list, test, default, remove, or disable');
  } else if (command === 'gateway') {
    const ledger = new Ledger(store);
    if (args[0] === 'fixture-enable') {
      ledger.configure(fixturePolicy());
      write('Local fixture enabled. No real provider is configured.');
    } else if (args[0] === 'policy' && args[1] === 'set') {
      const source = value('--file') || fail('missing --file');
      const version = ledger.setPolicy(JSON.parse(readFileSync(source, 'utf8')));
      write(`gateway policy version ${version} set`);
    } else if (args[0] === 'mint') {
      write(ledger.mint(value('--run') || fail('missing --run')));
    } else if (args[0] === 'revoke') {
      ledger.revokeDigest(value('--digest') || fail('missing --digest'));
    } else if (['status', 'verify'].includes(args[0])) {
      write(JSON.stringify(ledger.summary(value('--item'))));
    } else if (args[0] === 'holds' && args[1] === 'list') {
      for (const row of ledger.holds()) write(JSON.stringify(row));
    } else if (args[0] === 'holds' && args[1] === 'release') {
      const row = ledger.releaseHold(value('--id') || fail('missing --id'), { actor: value('--actor') || 'cli',
        reason: value('--reason') || fail('missing --reason'), refund: args.includes('--refund') });
      write(JSON.stringify({ id: row.id, state: row.state, charged_micros: row.charged_micros }));
    } else if (args[0] === 'serve-fixture') {
      const server = createGatewayServer(new Gateway(ledger, fixtureProvider), new ChatGateway(ledger, fixtureChatProvider));
      const port = Number(value('--port') || '8081');
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
      write(`Fixture gateway http://127.0.0.1:${server.address().port}; no real provider`);
      return;
    } else if (args[0] === 'serve-provider') {
      const name = value('--name') || readProviders(env).defaults[value('--org') || 'default'] || fail('missing --name or configured --org default');
      const selected = meteredProviderFor(name, env);
      const providerLedger = new Ledger(store, { rate: selected.rate });
      if (!providerLedger.policy().enabled) fail('gateway is disabled');
      const gateway = providerGateway(providerLedger, selected.provider, { system: SYSTEM_PROMPT });
      const server = createGatewayServer(gateway, new ChatGateway(providerLedger, selected.provider));
      const port = Number(value('--port') || '8081');
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
      const policy = gateway.ledger.policy();
      const { worst } = gateway.ledger.validateInput({ model: selected.rate.model, input: 'x'.repeat(policy.input_bytes), max_output_tokens: policy.output_tokens }, policy);
      write(`Metered provider gateway http://127.0.0.1:${server.address().port}; provider=${name}; model=${selected.rate.model}; worst-case=${worst} micro-dollars before approval`);
      return;
    } else if (args[0] === 'serve') {
      // The builder container reaches the gateway only through this Unix socket. The directory is private to the
      // service user; the socket itself is connectable so the container's unprivileged user can use it.
      const socket = resolvePath(value('--socket') || fail('missing --socket PATH'));
      let handler; let chatHandler;
      if (args.includes('--fixture')) { handler = new Gateway(ledger, fixtureProvider); chatHandler = new ChatGateway(ledger, fixtureChatProvider); }
      else {
        const name = value('--name') || readProviders(env).defaults[value('--org') || 'default'] || fail('missing --name or configured --org default');
        const selected = meteredProviderFor(name, env);
        const providerLedger = new Ledger(store, { rate: selected.rate });
        if (!providerLedger.policy().enabled) fail('gateway is disabled');
        handler = providerGateway(providerLedger, selected.provider, { system: SYSTEM_PROMPT });
        chatHandler = new ChatGateway(handler.ledger, selected.provider);
        write(`provider=${name}; model=${selected.rate.model}`);
      }
      const parent = dirname(socket);
      if (!existsSync(parent)) mkdirSync(parent, { recursive: true, mode: 0o700 });
      if (statSync(parent).mode & 0o022) fail(`${parent} is writable by others; use a private directory for the socket`);
      if (existsSync(socket)) unlinkSync(socket);
      const server = createGatewayServer(handler, chatHandler);
      await new Promise((resolve, reject) => { server.once('error', reject); server.listen(socket, resolve); });
      chmodSync(socket, 0o666);
      write(`Gateway listening on ${socket}`);
      // --with-effort answers queued Effort and SPEC-draft jobs from this process, so the provider key lives in one place only.
      let effortTimer = null;
      if (args.includes('--with-effort')) {
        if (args.includes('--fixture')) fail('--with-effort needs a real provider; the app runs its own fixture Effort lane');
        const effort = new EffortWorker(store, effortGatewayFor(store, args, value, env, write));
        effortTimer = setInterval(() => { effort.tick().catch(() => {}); }, 1000);
      }
      const stop = () => { if (effortTimer) clearInterval(effortTimer); server.close(() => { try { unlinkSync(socket); } catch {} process.exit(0); }); };
      process.once('SIGTERM', stop); process.once('SIGINT', stop);
      return;
    } else fail('expected gateway fixture-enable, policy set, mint, revoke, status, verify, holds list, holds release, serve, serve-fixture, or serve-provider');
  } else if (command === 'kill') {
    if (!['set', 'clear', 'status'].includes(args[0])) fail('expected kill set, clear, or status');
    if (args[0] === 'set') {
      // Both latches are attempted and each is reported. "stopped" is printed only when all of them are set.
      const report = setKill(store, true, { docker: new DockerCli() });
      write(`file latch: ${report.file.ok ? 'set' : `failed (${report.file.error})`}`);
      write(`database latch: ${report.database.ok ? 'set' : `failed (${report.database.error})`}`);
      for (const builder of report.builders) write(`builder ${builder.name}: ${builder.ok ? 'stopped' : `NOT stopped (${builder.error})`}`);
      if (!report.file.ok || !report.database.ok || report.builders.some(builder => !builder.ok)) {
        fail('not stopped: fix the failing latch or container, then run kill set again');
      }
      write('stopped');
    } else {
      if (args[0] === 'clear') setKill(store, false);
      write(killed(store) ? 'stopped' : 'clear');
    }
  } else if (command === 'worker') {
    const registry = builtInBuilderRegistry(store);
    const profile = value('--builder') || 'fixture';
    let adapter;
    if (profile === 'container' || profile === 'opencode' || profile === 'claude-code' || profile === 'codex') {
      // The worker starts containers through the Docker socket, which is root on this host. See docs/ADMIN.md.
      const socket = value('--gateway-socket') || fail(`--builder ${profile} needs --gateway-socket PATH`);
      if (!existsSync(socket)) fail(`gateway socket missing: ${socket}`);
      const requestedOutput = value('--builder-max-output');
      if (requestedOutput) {
        const policy = new Ledger(store).policy();
        const asked = Number(requestedOutput);
        if (!Number.isSafeInteger(asked) || asked > policy.output_tokens) fail('--builder-max-output exceeds the stored gateway output token policy');
      }
      adapter = registry.select(profile, { capabilities: ['approved_spec', ...(profile === 'container' ? ['static_html'] : ['bundle'])] }, { gatewaySocket: resolvePath(socket), root: value('--builder-root') || join(dirname(resolvePath(file)), 'builds'), ...(profile === 'container' ? { providerEnv: env, ...(requestedOutput ? { maxOutputTokens: Number(requestedOutput) } : {}) } : {}) });
    } else if (profile === 'fixture') adapter = registry.select('fixture', { capabilities: ['static_html', 'approved_spec'] });
    else fail('--builder must be fixture, container, opencode, claude-code, or codex');
    const worker = new Worker(store, adapter);
    do {
      worker.reconcile();
      if (!args.includes('--once')) await new Promise(resolve => setTimeout(resolve, 250));
    } while (!args.includes('--once'));
  } else if (command === 'effort-worker') {
    // Answers queued Effort jobs with a real provider. Runs beside the gateway, where the key lives; the web app needs none.
    if (!args.includes('--effort-provider')) fail('effort-worker needs --effort-provider NAME');
    const effort = new EffortWorker(store, effortGatewayFor(store, args, value, env, write));
    const timer = setInterval(() => { effort.tick().catch(() => {}); }, 1000);
    stopOnSignal({ close: done => done?.() }, store, { timers: [timer] });
    return;
  } else if (command === 'watchdog') {
    const guard = args.includes('--ledger-guard') ? await ledgerGuard(store, { docker: new DockerCli() }) : null;
    const result = await watchdog(store, { heartbeatMs: Number(value('--heartbeat-ms') || 15000), runMs: Number(value('--run-ms') || 900000), outboxMs: Number(value('--outbox-ms') || 900000), docker: new DockerCli() });
    write(JSON.stringify(guard ? { ...result, ledgerGuard: guard } : result));
  } else if (command === 'init') {
    if (auth.db.prepare('SELECT 1 FROM users LIMIT 1').get()) fail('already initialized');
    const password = `Start-${randomBytes(18).toString('base64url')}-9a`;
    await auth.createUser(value('--id') || 'leader', password, true, { mustChange: true });
    write(`one-time password: ${password}`);
  } else if (command === 'invite' && args[0] === 'create') {
    const role = value('--role');
    const hours = Number((value('--expires') || '24h').replace('h', ''));
    write(auth.createInvite(role, Date.now() + hours * 60 * 60 * 1000, { forId: value('--for') || null }));
  } else if (command === 'invite' && args[0] === 'list') {
    for (const row of auth.listInvites()) write(JSON.stringify(row));
  } else if (command === 'invite' && args[0] === 'revoke') {
    const row = auth.revokeInvite(value('--id') || fail('missing --id'));
    write(`invite ${row.id} revoked`);
  } else if (command === 'person') {
    const action = args[0];
    const who = () => value('--id') || fail('missing --id');
    if (action === 'list') {
      for (const row of auth.listPeople()) write(JSON.stringify(row));
    } else if (action === 'disable') {
      auth.disablePerson(who()); write('person disabled; their sessions ended');
    } else if (action === 'enable') {
      auth.enablePerson(who()); write('person enabled');
    } else if (action === 'promote') {
      auth.setLeader(who(), true); write('person promoted to leader');
    } else if (action === 'demote') {
      auth.setLeader(who(), false); write('person demoted from leader');
    } else if (action === 'reset') {
      const code = await auth.resetPerson(who());
      write(`single-use code: ${code}`);
    } else fail('expected person list, disable, enable, promote, demote, or reset');
  } else if (command === 'group') {
    const action = args[0]; const name = value('--name') || fail('missing --name');
    if (action === 'create') { store.groupCreate(name, value('--description') || ''); write(`group ${name} created`); }
    else if (action === 'add') { store.groupAdd(name, value('--person') || fail('missing --person')); write(`person added to ${name}`); }
    else if (action === 'remove') { store.groupRemove(name, value('--person') || fail('missing --person')); write(`person removed from ${name}`); }
    else if (action === 'list') { for (const group of store.groups()) write(JSON.stringify(group)); }
    else fail('expected group create, add, remove, or list');
  } else if (command === 'scim') {
    // SCIM provisioning setup (docs/SCIM.md). Every change here is an admin_audit row; the token is printed once.
    const provisioning = auth.provisioning; const [noun, verb] = args;
    const every = flag => args.flatMap((entry, index) => (entry === flag && args[index + 1] !== undefined ? [args[index + 1]] : []));
    if (noun === 'org' && verb === 'add') {
      const rate = value('--rate-limit');
      const org = provisioning.addOrg({ org: value('--org') || fail('missing --org'), issuer: value('--issuer') || fail('missing --issuer'),
        link: value('--link') || fail('missing --link (subject, email or entra-oid)'), tenant: value('--tenant') ?? null,
        emailDomains: every('--email-domain'), groupsClaim: value('--groups-claim') ?? null, rateLimit: rate === undefined ? 600 : Number(rate) });
      write(`scim organization ${org.org} added: issuer ${org.issuer}, link by ${org.link}`);
    } else if (noun === 'org' && verb === 'list') {
      for (const org of provisioning.orgs()) write(JSON.stringify(org));
    } else if (noun === 'token' && verb === 'create') {
      const token = provisioning.createToken(value('--org') || fail('missing --org'));
      write(token);
      write('Shown once. Paste it into the identity provider now; only its digest is stored.');
    } else if (noun === 'token' && verb === 'list') {
      for (const row of provisioning.listTokens()) write(JSON.stringify(row));
    } else if (noun === 'token' && verb === 'revoke') {
      const row = provisioning.revokeToken(value('--id') || fail('missing --id'));
      write(`scim token ${row.id} revoked`);
    } else if (noun === 'map' && ['add', 'remove'].includes(verb)) {
      const org = value('--org') || fail('missing --org'); const group = value('--group') || fail('missing --group'); const role = value('--role') || fail('missing --role');
      const result = verb === 'add'
        ? provisioning.addMapping(org, group, role, { confirmLeader: args.includes('--confirm-leader') })
        : provisioning.removeMapping(org, group, role);
      write(verb === 'add'
        ? `mapping added: members of "${group}" in ${org} get the ${role} role, which opens the admin page. ${result.changed} people changed now.`
        : `mapping removed: "${group}" in ${org} no longer grants ${role}. ${result.changed} people changed now.`);
    } else if (noun === 'map' && verb === 'list') {
      for (const row of provisioning.mappings(value('--org') ?? null)) write(JSON.stringify(row));
    } else fail('expected scim org add|list, scim token create|list|revoke, or scim map add|remove|list');
  } else if (command === 'session' && args[0] === 'revoke') {
    auth.revokePerson(value('--person') || fail('missing --person'));
  } else if (command === 'token' && args[0] === 'create') {
    write(auth.createToken(value('--kind'), value('--item')));
  } else if (command === 'verify') {
    let bad = false;
    for (const answer of store.verifyAll()) {
      write(`${answer.item}: ${answer.ok ? 'ok' : answer.reason}`);
      bad ||= !answer.ok;
    }
    const audit = verifyAudit(store.db);
    write(audit.ok ? 'audit: ok' : `audit: ${audit.reason}`);
    bad ||= !audit.ok;
    if (bad) process.exitCode = 1;
  } else if (command === 'export') {
    const text = store.exportJsonl();
    // --sign-key FILE adds a keyed signature line so the receiving side can prove the file was not altered or made up.
    write(args.includes('--sign-key') ? `${text}${JSON.stringify({ signature: signExport(text, readExportKey(value('--sign-key') || fail('--sign-key needs a key file'), true)) })}\n` : text);
  } else if (command === 'backup') {
    const target = value('--to') || fail('missing --to');
    if (existsSync(target)) fail('backup target exists');
    // --encrypt-to names the key file. The key is never written into the backup.
    const keyFile = args.includes('--encrypt-to') ? (value('--encrypt-to') || fail('--encrypt-to needs a key file path')) : null;
    const manifest = writeBackup(store, target, { keyFile });
    write(JSON.stringify({ backup: target, events: manifest.events, items: manifest.items, sha256: manifest.sha256 }));
  } else if (command === 'serve') {
    const { port, host, origin, secure, trustedProxy, tls, bundlePort, bundleHostSuffix, bundlePublicUrl, auditLog } = served;
    let oidc = null;
    if (args.includes('--oidc-config')) {
      const configFile = value('--oidc-config') || fail('missing --oidc-config FILE');
      let oidcConfig;
      try { oidcConfig = JSON.parse(readFileSync(configFile, 'utf8')); } catch { fail('OIDC configuration is invalid'); }
      const provider = await OidcProvider.create(oidcConfig, { secure, env });
      oidc = new OidcLogin(provider.loginConfig());
    }
    auth.oidc = oidc;
    let teams = null;
    if (args.includes('--teams-config')) {
      const configFile = value('--teams-config') || fail('missing --teams-config FILE');
      let teamsConfig;
      try { teamsConfig = loadTeamsConfig(configFile, { env }); } catch (error) { fail(error.message); }
      teams = await TeamsBot.create(teamsConfig, { store, env, origin });
      write(`Teams connector enabled for tenant ${teamsConfig.tenantId} at ${origin}/api/channels/teams/messages`);
    }
    // Slack is on only when sss.slack.json exists and says enabled. Its secrets come only from the variables it names.
    const slackConfig = readSlackConfig(env);
    const slack = slackConfig?.enabled ? new SlackConnector(store, { config: slackConfig, ...slackSecrets(slackConfig, env), origin }) : null;
    if (slack) write(`Slack connector enabled for ${slackConfig.workspaces.length} workspace(s).`);
    let questModel = null;
    let analysisGateway = null;
    if (args.includes('--analysis-provider')) {
      const name = value('--analysis-provider') || fail('missing --analysis-provider');
      const selected = meteredProviderFor(name, env); const ledger = new Ledger(store, { rate: selected.rate });
      if (!ledger.policy().enabled) fail('gateway is disabled');
      analysisGateway = new AnalysisGateway(ledger, async input => {
        const shown = modelMessages(input.input);
        const result = validateCompletion(await selected.provider.complete({ system: shown.system, messages: [{ role: 'user', content: shown.user }], maxOutputTokens: input.max_output_tokens, model: input.model, signal: AbortSignal.timeout(ledger.policy().timeout_ms) }));
        return { output: result.text, usage: { input_tokens: result.usage.inputTokens, output_tokens: result.usage.outputTokens } };
      }, { screen: selected.provider.privacy });
      write(`Analysis model enabled. provider=${name}; model=${selected.rate.model}`);
    }
    if (args.includes('--enable-quest-model')) {
      const name = value('--quest-provider') || readProviders(env).defaults.default || fail('missing --quest-provider or configured default');
      const selected = meteredProviderFor(name, env); const ledger = new Ledger(store, { rate: rateWithSystemText(selected.rate, QUEST_SYSTEM) });
      if (!ledger.policy().enabled) fail('gateway is disabled');
      const gateway = new QuestGateway(ledger, async (input, trusted) => {
        const result = validateCompletion(await selected.provider.complete({ system: QUEST_SYSTEM,
          messages: [{ role: 'user', content: input.input }], maxOutputTokens: input.max_output_tokens, model: input.model,
          signal: AbortSignal.timeout(ledger.policy().timeout_ms) }, { person: trusted.person }));
        return { output: result.text, usage: { input_tokens: result.usage.inputTokens, output_tokens: result.usage.outputTokens } };
      }, { screen: selected.provider.privacy });
      questModel = questModelService(gateway, name, env);
    }
    let effortTimer = null;
    if (args.includes('--enable-effort')) {
      // --enable-effort makes the app itself call the provider, so the provider key must be in this process. The live demo
      // doesn't do that: it runs `effort-worker` next to the gateway so the key stays out of the web process.
      const effort = new EffortWorker(store, effortGatewayFor(store, args, value, env, write));
      effort.tick(); effortTimer = setInterval(() => { effort.tick(); }, 1000);
    }
    let reanalysisSchedule = null;
    if (value('--reanalysis-interval-minutes') !== undefined) {
      const minutes = Number(value('--reanalysis-interval-minutes'));
      reanalysisSchedule = startReanalysisSchedule(store, { intervalMinutes: minutes, lockFile: `${file}.reanalysis.lock`, log: write });
      if (reanalysisSchedule) write(`Reanalysis runs every ${minutes} minutes.`);
    }
    const bundleServer = bundlePort === null ? null : createBundleServer({ store, secret: randomBytes(32), hostSuffix: bundleHostSuffix, appOrigin: origin, publicUrl: bundlePublicUrl });
    if (bundleServer) await new Promise(resolve => bundleServer.listen(bundlePort, host, resolve));
    // The open live demo (docs/OPEN_DEMO.md): anyone may start without an invite. It needs the open-door limits in the sealed gateway
    // policy and refuses to start without them, so the door can't open with no caps behind it. Invites keep working beside it.
    let openDemo = null;
    if (args.includes('--open-demo') || env.SSS_DEMO_OPEN === '1') {
      openDemo = new OpenDemo(store, auth);
      const { missing } = openDemo.config();
      if (missing.length) fail(`refused: the open demo needs these gateway policy limits: ${missing.join(', ')}. Run deploy/hosted-demo/live-profile.js apply --open first.`);
      process.env.SSS_DEMO_OPEN = '1';
      write('Open demo is on: anyone may start without an invite, within the policy limits.');
    }
    const server = createServerFor({ store, auth, integrations, questModel, analysisGateway, secure, origin, trustedProxy, tls, bundleServer, env, databasePath: file, auditLog, slack,
      disablePasswordLogin: args.includes('--disable-password-login'), teams, openDemo });
    await new Promise(resolve => server.listen(port, host, resolve));
    stopOnSignal(server, store, { timers: [effortTimer].filter(Boolean), stops: [() => reanalysisSchedule?.stop()], bundleServer });
    write(`Serving ${origin}${tls ? ' over direct HTTPS' : ''}${trustedProxy ? ' behind one trusted loopback proxy' : ''}`);
    if (!secure) write('WARNING: insecure cookies are enabled for local HTTP development only.');
    return;
  } else fail('unknown command');
  store.close();
}

if (import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  main().then(code => { if (code) process.exitCode = code; }).catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
