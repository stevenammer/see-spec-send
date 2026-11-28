import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { closeSync, fstatSync, openSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { pinnedFetch, redact, resolvePinned } from '../provider/safe-http.js';
import { assertOwnerOnly } from '../provider/config.js';
import { kindOf } from '../core/errors.js';
import { captureCandidate, confirmCase, resolveExternalIdentity, routeContribution } from './adapter.js';

// A Slack app connector: Events API, one message shortcut, one slash command, and replies through the Web API.
// Every inbound request is verified against Slack's v0 signature over the raw body before anything is parsed.
// Every write goes through the shared channel adapter, so Slack has exactly the authority the Teams seam has.

const WINDOW_SECONDS = 5 * 60;
// Slack retries a failed event three times within a few minutes. An hour comfortably covers that.
const SEEN_MS = 60 * 60_000;
const MEMBER_CACHE_MS = 5 * 60_000;
const SLACK_HOST = 'slack.com';
const RESPONSE_BYTES = 256 * 1024;
export const SLACK_BODY_BYTES = 64 * 1024;
export const SHORTCUT_CALLBACK = 'sss_see_it';
export const CONFIRM_ACTION = 'sss_confirm';

// The only Web API methods this connector calls, and the only events it subscribes to, each with the scope it needs.
// The manifest is built from these tables, so it can never ask for a scope the code does not use.
export const METHOD_SCOPES = Object.freeze({ 'chat.postMessage': 'chat:write', 'chat.postEphemeral': 'chat:write', 'users.info': 'users:read' });
export const EVENT_SCOPES = Object.freeze({ app_mention: 'app_mentions:read', 'message.im': 'im:history' });
// The slash command and the message shortcut both need `commands`.
export const FEATURE_SCOPES = Object.freeze({ slash_command: 'commands', message_shortcut: 'commands' });
export const SLACK_SCOPES = Object.freeze([...new Set([...Object.values(METHOD_SCOPES), ...Object.values(EVENT_SCOPES), ...Object.values(FEATURE_SCOPES)])].sort());

const TEAM = /^T[A-Z0-9]{2,30}$/;
const APP = /^A[A-Z0-9]{2,30}$/;
const USER = /^[UW][A-Z0-9]{2,30}$/;
const CHANNEL = /^[CGD][A-Z0-9]{2,30}$/;
const TS = /^\d{1,12}\.\d{1,9}$/;
const TOKENISH = /^[A-Za-z0-9._-]{1,128}$/;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const COMMAND = /^\/[a-z0-9_-]{1,31}$/;
const GROUP = value => typeof value === 'string' && value.length > 0 && value.length <= 200;

const equal = (left, right) => {
  const a = Buffer.from(String(left || '')); const b = Buffer.from(String(right || ''));
  return a.length === b.length && timingSafeEqual(a, b);
};

// ---------- configuration ----------

// Lives beside the database unless SSS_SLACK_FILE names it, the same rule as sss.providers.json.
export const slackConfigPath = env => env.SSS_SLACK_FILE
  ? resolve(env.SSS_SLACK_FILE)
  : join(dirname(resolve(env.SSS_DB || 'sss.db')), 'sss.slack.json');

const KEYS = ['enabled', 'appId', 'workspaces', 'signingSecretEnv', 'botTokenEnv', 'command', 'channels', 'directMessages'];
const SECRET_KEYS = /secret$|token$|password|credential|^key$|apikey/i;
const audienceOf = (value, where) => {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !Object.keys(value).every(key => key === 'audience')) throw Error(`invalid Slack ${where}`);
  const audience = value.audience ?? [];
  if (!Array.isArray(audience) || audience.length > 20 || !audience.every(GROUP)) throw Error(`invalid Slack ${where} audience`);
  return { audience };
};

export function validateSlackConfig(parsed) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw Error('invalid Slack config');
  // A secret in the file would sit in backups and support bundles. Only the names of environment variables belong here.
  if (JSON.stringify(parsed).match(/xox[a-z]-/i)) throw Error('Slack tokens belong only in the environment, not in the config file');
  for (const key of Object.keys(parsed)) {
    if (SECRET_KEYS.test(key)) throw Error('Slack secrets belong only in the environment; name the variable with signingSecretEnv or botTokenEnv');
    if (!KEYS.includes(key)) throw Error(`unknown Slack config key: ${key.slice(0, 40)}`);
  }
  if (parsed.enabled !== true && parsed.enabled !== false) throw Error('Slack config needs enabled: true or false');
  if (typeof parsed.appId !== 'string' || !APP.test(parsed.appId)) throw Error('invalid Slack appId');
  if (!Array.isArray(parsed.workspaces) || !parsed.workspaces.length || parsed.workspaces.length > 50 || !parsed.workspaces.every(team => typeof team === 'string' && TEAM.test(team))) throw Error('invalid Slack workspaces');
  for (const name of ['signingSecretEnv', 'botTokenEnv']) if (typeof parsed[name] !== 'string' || !ENV_NAME.test(parsed[name])) throw Error(`invalid Slack ${name}`);
  if (parsed.signingSecretEnv === parsed.botTokenEnv) throw Error('Slack signing secret and bot token need separate variables');
  const command = parsed.command ?? '/see';
  if (typeof command !== 'string' || !COMMAND.test(command)) throw Error('invalid Slack command');
  const channels = parsed.channels ?? {};
  if (!channels || typeof channels !== 'object' || Array.isArray(channels) || Object.keys(channels).length > 500) throw Error('invalid Slack channels');
  const connected = {};
  for (const [id, value] of Object.entries(channels)) {
    if (!/^[CG][A-Z0-9]{2,30}$/.test(id)) throw Error('invalid Slack channel ID');
    connected[id] = audienceOf(value, 'channel');
  }
  const directMessages = parsed.directMessages === undefined || parsed.directMessages === false ? null : audienceOf(parsed.directMessages, 'directMessages');
  return { enabled: parsed.enabled, appId: parsed.appId, workspaces: [...parsed.workspaces], signingSecretEnv: parsed.signingSecretEnv, botTokenEnv: parsed.botTokenEnv,
    command, channels: connected, directMessages };
}

// Returns null when there is no file: Slack is off unless an operator writes one.
export function readSlackConfig(env = process.env) {
  const file = slackConfigPath(env);
  // One open file: no check-then-read gap. A missing file means Slack is off.
  let fd;
  try { fd = openSync(file, 'r'); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
  let text;
  try { assertOwnerOnly(fstatSync(fd)); text = readFileSync(fd, 'utf8'); } finally { closeSync(fd); }
  let parsed; try { parsed = JSON.parse(text); } catch { throw Error('invalid Slack config'); }
  return validateSlackConfig(parsed);
}

export function slackSecrets(config, env = process.env) {
  const signingSecret = env[config.signingSecretEnv]; const botToken = env[config.botTokenEnv];
  if (typeof signingSecret !== 'string' || signingSecret.length < 16) throw Error(`Slack signing secret unavailable: set ${config.signingSecretEnv}`);
  if (typeof botToken !== 'string' || !/^xoxb-[A-Za-z0-9-]{8,}$/.test(botToken)) throw Error(`Slack bot token unavailable: set ${config.botTokenEnv} to the app's bot token`);
  return { signingSecret, botToken };
}

// ---------- signature ----------

export const slackSignature = (secret, timestamp, raw) => `v0=${createHmac('sha256', secret).update(`v0:${timestamp}:`).update(raw).digest('hex')}`;

// HMAC-SHA256 over "v0:" + timestamp + ":" + the exact raw bytes, inside a five-minute window, compared in constant time.
export function verifySlackRequest(headers, raw, { signingSecret, now = Date.now() }) {
  const timestamp = headers['x-slack-request-timestamp']; const supplied = headers['x-slack-signature'];
  if (typeof signingSecret !== 'string' || !signingSecret || !Buffer.isBuffer(raw)) return false;
  if (typeof timestamp !== 'string' || !/^\d{1,12}$/.test(timestamp) || typeof supplied !== 'string') return false;
  if (Math.abs(Math.floor(now / 1000) - Number(timestamp)) > WINDOW_SECONDS) return false;
  return equal(slackSignature(signingSecret, timestamp, raw), supplied);
}

// ---------- manifest ----------

export function slackManifest({ url, name = 'See Spec Send', command = '/see' } = {}) {
  let base; try { base = new URL(url); } catch { throw Error('slack manifest needs --url https://your-host'); }
  if (base.protocol !== 'https:' || base.username || base.password || base.search || base.hash) throw Error('slack manifest needs an https URL with no credentials, query or fragment');
  if (typeof name !== 'string' || !name.trim() || name.length > 35) throw Error('Slack app name must be 1 to 35 characters');
  if (!COMMAND.test(command)) throw Error('invalid Slack command');
  const root = base.toString().replace(/\/+$/, '');
  return {
    display_information: { name, description: 'File problems as a See, then Spec, approve and build them in See / Spec / Send.' },
    features: {
      app_home: { home_tab_enabled: false, messages_tab_enabled: true, messages_tab_read_only_enabled: false },
      bot_user: { display_name: name, always_online: false },
      shortcuts: [{ name: 'See it', type: 'message', callback_id: SHORTCUT_CALLBACK, description: 'File this message as a See' }],
      slash_commands: [{ command, url: `${root}/api/integrations/slack/commands`, description: 'File a problem as a See', usage_hint: 'what keeps going wrong', should_escape: false }],
    },
    oauth_config: { scopes: { bot: [...SLACK_SCOPES] } },
    settings: {
      event_subscriptions: { request_url: `${root}/api/integrations/slack/events`, bot_events: Object.keys(EVENT_SCOPES) },
      interactivity: { is_enabled: true, request_url: `${root}/api/integrations/slack/interactivity` },
      org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false,
    },
  };
}

// A small YAML writer for the manifest's own shape: maps, lists, strings, booleans. Strings are JSON-quoted, which YAML accepts.
export function toYaml(value, indent = 0) {
  const pad = ' '.repeat(indent);
  const scalar = entry => (typeof entry === 'string' ? JSON.stringify(entry) : String(entry));
  if (Array.isArray(value)) {
    return value.map(entry => (entry && typeof entry === 'object')
      ? `${pad}- ${toYaml(entry, indent + 2).trimStart()}`
      : `${pad}- ${scalar(entry)}`).join('\n');
  }
  return Object.entries(value).map(([key, entry]) => {
    if (Array.isArray(entry)) return entry.length ? `${pad}${key}:\n${toYaml(entry, indent + 2)}` : `${pad}${key}: []`;
    if (entry && typeof entry === 'object') return `${pad}${key}:\n${toYaml(entry, indent + 2)}`;
    return `${pad}${key}: ${scalar(entry)}`;
  }).join('\n');
}

// ---------- connector ----------

class Refusal extends Error { constructor(reason) { super(`slack ${reason}`); this.reason = reason; } }
const refuse = reason => { throw new Refusal(reason); };
const ok = (outcome, extra = {}) => ({ status: 200, body: { ok: true, outcome, ...extra } });
const clip = (value, size) => (value.length > size ? `${value.slice(0, size - 1)}…` : value);

const previewBlocks = (candidateId, text) => [
  { type: 'section', text: { type: 'plain_text', emoji: false, text: `File this as a See?\n\n${clip(text, 2800)}` } },
  { type: 'actions', elements: [{ type: 'button', style: 'primary', action_id: CONFIRM_ACTION, value: String(candidateId), text: { type: 'plain_text', text: 'File it' } }] },
  { type: 'context', elements: [{ type: 'plain_text', emoji: false, text: 'Only you can see this. Nothing is filed until you press File it.' }] },
];
const PREVIEW_TEXT = 'Preview: file this as a See? Nothing is filed until you press File it.';

export class SlackConnector {
  constructor(store, { config, signingSecret, botToken, origin = 'https://localhost', clock = Date.now, connector = pinnedFetch, resolver, log = () => {} }) {
    if (!config || !signingSecret || !botToken) throw Error('Slack connector needs a config, a signing secret and a bot token');
    this.store = store; this.config = config; this.signingSecret = signingSecret; this.botToken = botToken;
    this.origin = String(origin).replace(/\/+$/, ''); this.clock = clock; this.connector = connector; this.resolver = resolver; this.log = log;
    this.members = new Map();
    this.pending = new Set();
  }

  // Resolves when every reply this connector started has finished. Tests and shutdown use it.
  async idle() { while (this.pending.size) await Promise.allSettled([...this.pending]); }

  async handle(kind, headers, raw) {
    const type = String(headers['content-type'] || '').split(';')[0].trim().toLowerCase();
    if (!['events', 'commands', 'interactivity'].includes(kind)) return { status: 404, body: { error: 'not found' } };
    if (type !== (kind === 'events' ? 'application/json' : 'application/x-www-form-urlencoded')) return { status: 415, body: { error: 'request refused' } };
    if (!verifySlackRequest(headers, raw, { signingSecret: this.signingSecret, now: this.clock() })) {
      this.note(kind, 'refused', 'signature');
      return { status: 401, body: { error: 'request refused' } };
    }
    let payload;
    try {
      const text = raw.toString('utf8');
      if (kind === 'events') payload = JSON.parse(text);
      else if (kind === 'commands') payload = Object.fromEntries(new URLSearchParams(text));
      else payload = JSON.parse(new URLSearchParams(text).get('payload'));
    } catch { return { status: 400, body: { error: 'request refused' } }; }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { status: 400, body: { error: 'request refused' } };
    try {
      if (kind === 'events') return await this.event(payload, headers);
      if (kind === 'commands') return await this.command(payload);
      return await this.interaction(payload);
    } catch (error) {
      if (error instanceof Refusal) { this.note(kind, 'refused', error.reason); return kind === 'commands' ? this.ephemeral(refusalText(error.reason)) : ok('refused', { reason: error.reason }); }
      // The shared adapter says no with one fixed message, whatever the rule. Slack gets a 200 so it does not retry a refusal.
      if (kindOf(error) === 'refused' || kindOf(error) === 'invalid') { this.note(kind, 'refused', 'adapter'); return kind === 'commands' ? this.ephemeral(refusalText('adapter')) : ok('refused', { reason: 'adapter' }); }
      throw error;
    }
  }

  note(kind, outcome, reason) { this.log(JSON.stringify({ event: 'slack', kind, outcome, reason })); }
  ephemeral(text, blocks) { return { status: 200, body: { response_type: 'ephemeral', text, ...(blocks ? { blocks } : {}) } }; }

  // The request came from a workspace and app this deployment was configured for, and not from an org-wide install.
  // Message shortcut payloads may omit api_app_id; the per-app signing secret already names the app there.
  trusted(teamId, appId, enterpriseInstall, { appIdOptional = false } = {}) {
    if (typeof teamId !== 'string' || !TEAM.test(teamId) || !this.config.workspaces.includes(teamId)) refuse('workspace');
    if (appId !== this.config.appId && !(appIdOptional && appId === undefined)) refuse('app');
    if (enterpriseInstall === true || enterpriseInstall === 'true') refuse('enterprise_install');
  }

  // A channel the operator connected, or a direct message when direct messages are on. Returns the audience to use.
  audienceFor(channel) {
    if (typeof channel !== 'string' || !CHANNEL.test(channel)) refuse('malformed');
    if (channel.startsWith('D')) return this.config.directMessages ? this.config.directMessages.audience : refuse('channel');
    return this.config.channels[channel]?.audience ?? refuse('channel');
  }

  // One-time marker per Slack delivery. True when this key was already handled.
  seen(teamId, key) {
    const now = this.clock();
    this.store.db.prepare("DELETE FROM channel_nonces WHERE channel='slack' AND expires<=?").run(now);
    return this.store.db.prepare('INSERT OR IGNORE INTO channel_nonces(channel,tenant_id,nonce,expires) VALUES(?,?,?,?)').run('slack', teamId, key.slice(0, 200), now + SEEN_MS).changes !== 1;
  }
  forget(teamId, key) { this.store.db.prepare("DELETE FROM channel_nonces WHERE channel='slack' AND tenant_id=? AND nonce=?").run(teamId, key.slice(0, 200)); }

  // Mapping first, so an unmapped user causes no Slack call at all. Then Slack's own record: no bots, guests, or other organizations.
  async person(teamId, userId, userTeam) {
    if (typeof userId !== 'string' || !USER.test(userId) || userId === 'USLACKBOT') refuse(userId === 'USLACKBOT' ? 'bot' : 'malformed');
    if (userTeam !== undefined && userTeam !== null && userTeam !== teamId) refuse('external');
    let person;
    try { person = resolveExternalIdentity(this.store, { channel: 'slack', tenantId: teamId, teamId, externalUserId: userId }); } catch { refuse('unmapped'); }
    const key = `${teamId}:${userId}`; const cached = this.members.get(key);
    let user;
    if (cached && cached.until > this.clock()) user = cached.user;
    else {
      let answer;
      try { answer = await this.api('users.info', { user: userId }, { timeoutMs: 2500 }); } catch (error) { this.log(JSON.stringify({ event: 'slack', kind: 'users.info', outcome: 'failed', reason: redact(error.message).slice(0, 120) })); refuse('lookup_failed'); }
      user = answer.user;
      if (user && typeof user === 'object') this.members.set(key, { user, until: this.clock() + MEMBER_CACHE_MS });
    }
    if (!user || typeof user !== 'object' || user.id !== userId) refuse('lookup_failed');
    if (user.is_bot === true) refuse('bot');
    if (user.deleted === true) refuse('deactivated');
    if (user.is_restricted === true || user.is_ultra_restricted === true) refuse('guest');
    if (user.is_stranger === true || (user.team_id !== undefined && user.team_id !== teamId)) refuse('external');
    return person;
  }

  // Finds the case a Slack thread already belongs to.
  caseForThread(teamId, channel, threadTs) {
    // Either the captured message is the thread's root, or it was captured from inside this same thread. The first capture wins.
    const row = this.store.db.prepare(`SELECT item FROM external_events WHERE channel='slack' AND tenant_id=? AND kind='capture_candidate' AND status='captured' AND item IS NOT NULL
      AND (source_message_id=? OR (json_extract(detail,'$.slack.channel')=? AND json_extract(detail,'$.slack.thread_ts')=?)) ORDER BY id LIMIT 1`)
      .get(teamId, `${channel}:${threadTs}`, channel, threadTs);
    return row?.item || null;
  }

  async event(payload, headers) {
    if (payload.type === 'url_verification') {
      if (typeof payload.challenge !== 'string' || !payload.challenge || payload.challenge.length > 256) return { status: 400, body: { error: 'request refused' } };
      return { status: 200, body: { challenge: payload.challenge } };
    }
    if (payload.type !== 'event_callback') return ok('ignored', { reason: 'type' });
    const teamId = payload.team_id; const event = payload.event;
    this.trusted(teamId, payload.api_app_id, payload.is_enterprise_install);
    if (typeof payload.event_id !== 'string' || !/^Ev[A-Za-z0-9]{2,40}$/.test(payload.event_id) || !event || typeof event !== 'object') refuse('malformed');
    // Slack resends an event it thinks failed, with X-Slack-Retry-Num. The event_id stays the same, so it is handled once.
    const key = `event:${payload.event_id}`;
    if (this.seen(teamId, key)) return ok('duplicate', { retry: headers['x-slack-retry-num'] !== undefined });
    try {
      return await this.eventBody(payload, teamId, event);
    } catch (error) {
      // A lookup that failed, or a server defect, should be tried again when Slack retries. A refusal stays refused.
      if ((error instanceof Refusal && error.reason === 'lookup_failed') || (!(error instanceof Refusal) && kindOf(error) !== 'refused' && kindOf(error) !== 'invalid')) {
        this.forget(teamId, key);
        if (error instanceof Refusal) { this.note('events', 'retry', error.reason); return { status: 503, body: { error: 'try again' } }; }
      }
      throw error;
    }
  }

  async eventBody(payload, teamId, event) {
    const bot = event.bot_id || event.bot_profile || event.subtype === 'bot_message' || event.app_id
      || (Array.isArray(payload.authorizations) && payload.authorizations.some(entry => entry?.is_bot && entry.user_id === event.user));
    if (bot) refuse('bot');
    if (event.subtype !== undefined) return ok('ignored', { reason: 'subtype' });
    if (event.type === 'message' && event.channel_type !== 'im') return ok('ignored', { reason: 'not_direct' });
    if (event.type !== 'app_mention' && event.type !== 'message') return ok('ignored', { reason: 'event' });
    if (typeof event.text !== 'string' || typeof event.ts !== 'string' || !TS.test(event.ts) || (event.thread_ts !== undefined && !TS.test(String(event.thread_ts)))) refuse('malformed');
    const audience = this.audienceFor(event.channel);
    await this.person(teamId, event.user, event.user_team ?? event.source_team);
    const text = (event.type === 'app_mention' ? event.text.replace(/^\s*<@[UW][A-Z0-9]+>\s*/, '') : event.text).trim();
    const base = { channel: 'slack', tenantId: teamId, teamId, externalUserId: event.user, externalEventId: `event:${payload.event_id}` };
    const inThread = event.thread_ts && event.thread_ts !== event.ts;
    const item = inThread ? this.caseForThread(teamId, event.channel, event.thread_ts) : null;
    if (item) {
      const routed = routeContribution(this.store, { ...base, item, comment: text }, { clock: this.clock });
      if (!routed.duplicate) this.later(this.api('chat.postMessage', { channel: event.channel, thread_ts: event.thread_ts,
        text: routed.status === 'routed' ? `Added to the discussion: ${this.link(item)}` : `Saved. This stage is frozen, so your note waits for the current post: ${this.link(item)}` }));
      return ok(routed.duplicate ? 'duplicate' : routed.status);
    }
    const candidate = captureCandidate(this.store, { ...base, text, sourceMessageId: `${event.channel}:${event.ts}`, sourceVersion: event.edited?.ts || event.ts, audience,
      detail: { slack: { channel: event.channel, ts: event.ts, thread_ts: inThread ? event.thread_ts : null } } }, { clock: this.clock });
    if (!candidate.duplicate) this.later(this.api('chat.postEphemeral', { channel: event.channel, user: event.user, ...(inThread ? { thread_ts: event.thread_ts } : {}),
      text: PREVIEW_TEXT, blocks: previewBlocks(candidate.candidateId, text) }));
    return ok('previewed');
  }

  async command(form) {
    this.trusted(form.team_id, form.api_app_id, form.is_enterprise_install);
    if (form.command !== this.config.command) refuse('command');
    if (typeof form.trigger_id !== 'string' || !TOKENISH.test(form.trigger_id)) refuse('malformed');
    const audience = this.audienceFor(form.channel_id);
    if (this.seen(form.team_id, `command:${form.trigger_id}`)) return this.ephemeral('Already received.');
    await this.person(form.team_id, form.user_id);
    const text = String(form.text || '').trim();
    if (!text) return this.ephemeral(`Usage: ${this.config.command} what keeps going wrong`);
    const candidate = captureCandidate(this.store, { channel: 'slack', tenantId: form.team_id, teamId: form.team_id, externalUserId: form.user_id,
      externalEventId: `command:${form.trigger_id}`, text, sourceMessageId: `command:${form.trigger_id}`, sourceVersion: form.trigger_id, audience,
      detail: { slack: { channel: form.channel_id, ts: null, thread_ts: null } } }, { clock: this.clock });
    // The preview is the HTTP answer itself, so a slash command needs no outbound call until the person confirms.
    return this.ephemeral(PREVIEW_TEXT, previewBlocks(candidate.candidateId, text));
  }

  async interaction(payload) {
    const teamId = payload.team?.id; const userId = payload.user?.id; const channel = payload.channel?.id;
    this.trusted(teamId, payload.api_app_id, payload.is_enterprise_install, { appIdOptional: payload.type === 'message_action' });
    if (typeof payload.trigger_id !== 'string' || !TOKENISH.test(payload.trigger_id)) refuse('malformed');
    if (payload.type === 'message_action' && payload.callback_id === SHORTCUT_CALLBACK) return this.shortcut(payload, teamId, userId, channel);
    if (payload.type === 'block_actions' && Array.isArray(payload.actions) && payload.actions.length === 1 && payload.actions[0]?.action_id === CONFIRM_ACTION) {
      return this.confirm(payload, teamId, userId, channel);
    }
    return ok('ignored', { reason: 'interaction' });
  }

  async shortcut(payload, teamId, userId, channel) {
    const message = payload.message;
    const audience = this.audienceFor(channel);
    if (!message || typeof message.text !== 'string' || typeof message.ts !== 'string' || !TS.test(message.ts) || (message.thread_ts !== undefined && !TS.test(String(message.thread_ts)))) refuse('malformed');
    if (this.seen(teamId, `shortcut:${payload.trigger_id}`)) return ok('duplicate');
    await this.person(teamId, userId, payload.user?.team_id);
    const inThread = message.thread_ts && message.thread_ts !== message.ts;
    const candidate = captureCandidate(this.store, { channel: 'slack', tenantId: teamId, teamId, externalUserId: userId, externalEventId: `shortcut:${payload.trigger_id}`,
      text: message.text.trim(), sourceMessageId: `${channel}:${message.ts}`, sourceVersion: message.edited?.ts || message.ts, audience,
      detail: { slack: { channel, ts: message.ts, thread_ts: inThread ? message.thread_ts : null } } }, { clock: this.clock });
    // response_url points at hooks.slack.com. This connector talks only to slack.com, so the preview goes through chat.postEphemeral.
    if (!candidate.duplicate) this.later(this.api('chat.postEphemeral', { channel, user: userId, ...(inThread ? { thread_ts: message.thread_ts } : {}),
      text: PREVIEW_TEXT, blocks: previewBlocks(candidate.candidateId, message.text.trim()) }));
    return ok('previewed');
  }

  async confirm(payload, teamId, userId) {
    const candidateId = Number(payload.actions[0].value);
    if (!Number.isSafeInteger(candidateId) || candidateId < 1) refuse('malformed');
    await this.person(teamId, userId, payload.user?.team_id);
    // The same candidate always becomes the same item, so a double click or a retried callback files one See.
    const item = createHash('sha256').update(`slack\0${teamId}\0${candidateId}`).digest('base64url');
    const result = confirmCase(this.store, { channel: 'slack', tenantId: teamId, teamId, externalUserId: userId, externalEventId: `confirm:${candidateId}`, candidateId, item }, { clock: this.clock });
    if (result.duplicate) return ok('duplicate');
    const row = this.store.db.prepare("SELECT detail FROM external_events WHERE id=? AND channel='slack'").get(candidateId);
    let source = null; try { source = JSON.parse(row?.detail || '{}').slack || null; } catch {}
    if (source && CHANNEL.test(source.channel || '')) {
      this.later(this.api('chat.postMessage', { channel: source.channel, ...(source.thread_ts && TS.test(source.thread_ts) ? { thread_ts: source.thread_ts } : {}),
        text: `<@${userId}> filed this as a See: ${this.link(result.item)}` }));
    }
    return ok('captured', { item: result.item });
  }

  link(item) { return `${this.origin}/items/${encodeURIComponent(item)}`; }

  later(promise) {
    const tracked = promise.catch(error => { this.log(JSON.stringify({ event: 'slack', kind: 'reply', outcome: 'failed', reason: redact(String(error?.message || error)).slice(0, 160) })); })
      .finally(() => this.pending.delete(tracked));
    this.pending.add(tracked);
  }

  // The only outbound path: a fixed method list, https://slack.com only, pinned DNS with the private-address checks, no redirects.
  async api(method, params, { timeoutMs = 10_000 } = {}) {
    if (!Object.hasOwn(METHOD_SCOPES, method)) throw Error('Slack method not allowed');
    const pin = await resolvePinned(`https://${SLACK_HOST}/api/${method}`, { hosts: [SLACK_HOST], resolver: this.resolver });
    const body = new URLSearchParams(Object.entries(params).filter(([, value]) => value !== undefined && value !== null)
      .map(([key, value]) => [key, typeof value === 'string' ? value : JSON.stringify(value)])).toString();
    let response;
    try {
      response = await this.connector(pin.url, { address: pin.address, family: pin.family, method: 'POST', redirect: 'error', signal: AbortSignal.timeout(timeoutMs),
        headers: { 'content-type': 'application/x-www-form-urlencoded; charset=utf-8', authorization: `Bearer ${this.botToken}` }, body });
    } catch (error) { throw Error(`Slack request failed: ${redact(error.message)}`); }
    if (!response.ok) throw Error(`Slack HTTP ${response.status}`);
    const reader = response.body?.getReader(); if (!reader) throw Error('Slack response missing body');
    const chunks = []; let size = 0;
    while (true) {
      const { done, value } = await reader.read(); if (done) break;
      size += value.length; if (size > RESPONSE_BYTES) { await reader.cancel(); throw Error('Slack response byte limit'); }
      chunks.push(value);
    }
    let parsed; try { parsed = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw Error('Slack returned malformed JSON'); }
    if (!parsed || parsed.ok !== true) throw Error(`Slack ${method} error: ${String(parsed?.error || 'unknown').replace(/[^a-z0-9_]/gi, '').slice(0, 60)}`);
    return parsed;
  }
}

function refusalText(reason) {
  if (reason === 'unmapped') return 'Your Slack account is not linked to a See / Spec / Send account yet. Ask an administrator to link it.';
  if (reason === 'channel') return 'This channel is not connected to See / Spec / Send.';
  if (reason === 'guest' || reason === 'external') return 'Guests and people from other organizations cannot file here.';
  if (reason === 'lookup_failed') return 'Slack did not answer in time. Try again in a moment.';
  return 'That request was refused.';
}
