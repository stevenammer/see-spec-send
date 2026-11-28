// The real Microsoft Teams connector: a Bot Framework messaging endpoint.
// Inbound: every activity carries a Bot Framework JWT, checked the way Microsoft documents in "Authenticate requests from
// the Bot Connector service to your bot". Outbound: Bot Connector REST calls with a client-credentials token from the bot's
// own Entra tenant, sent only to the serviceUrl of an activity this process validated. No SDK and no npm dependency.
// What a validated activity may do is decided by channels/adapter.js, the same contract the synthetic adapter uses.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { closeSync, fstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { crc32, deflateSync } from 'node:zlib';
import { kindOf, refused } from '../core/errors.js';
import { assertOwnerOnly } from '../provider/config.js';
import { pinnedFetch, resolvePinned } from '../provider/safe-http.js';
import { captureCandidate, confirmCase, receiveSignedAction, recordSourceChange, routeContribution } from './adapter.js';

// Public Microsoft cloud only. These are Microsoft's documented static values, not settings.
export const BOT_OPENID_URL = 'https://login.botframework.com/v1/.well-known/openidconfiguration';
export const BOT_ISSUER = 'https://api.botframework.com';
export const BOT_SCOPE = 'https://api.botframework.com/.default';
const METADATA_HOSTS = ['login.botframework.com'];
const LOGIN_HOSTS = ['login.microsoftonline.com'];
const CHANNEL_ID = 'msteams';
const DEFAULT_SERVICE_HOSTS = ['smba.trafficmanager.net'];

// Microsoft asks bots to refresh the key list at least once a day. An unknown key ID refetches at most once a minute.
const KEY_REFRESH_MS = 24 * 60 * 60_000;
const UNKNOWN_KID_REFRESH_MS = 60_000;
const TOKEN_MARGIN_MS = 5 * 60_000;
const MEMBER_TTL_MS = 10 * 60_000;
const MEMBER_CACHE_MAX = 1000;
const MAX_RESPONSE_BYTES = 256 * 1024;
const MAX_KEYS = 64;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;
const HOST = /^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i;

const lower = value => (typeof value === 'string' ? value.toLowerCase() : value);
const id = (value, max = 512) => typeof value === 'string' && value.length > 0 && value.length <= max;
const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

// ---------- configuration ----------

const FIELDS = new Set(['appId', 'tenantId', 'appSecretEnv', 'serviceUrlHosts', 'clockSkewSeconds', 'manifest']);
const MANIFEST_FIELDS = new Set(['shortName', 'fullName', 'shortDescription', 'fullDescription', 'developerName', 'websiteUrl', 'privacyUrl', 'termsOfUseUrl', 'accentColor', 'appVersion']);
// A field name that looks like a secret: contains one of these words, or ends in "key". Plain string checks, no regex.
const SECRET_WORDS = ['secret', 'password', 'token', 'credential'];
const SECRET_LOOKING = { test: name => { const lower = String(name).toLowerCase(); return SECRET_WORDS.some(word => lower.includes(word)) || lower.endsWith('key'); } };

export function validateTeamsConfig(input, { env = process.env, requireSecret = true } = {}) {
  if (!plainObject(input)) throw Error('Teams configuration is invalid');
  for (const key of Object.keys(input)) {
    if (FIELDS.has(key)) continue;
    if (SECRET_LOOKING.test(key)) throw Error('Teams secrets belong in the environment, named by appSecretEnv, never in the file');
    throw Error('Teams configuration has an unknown field');
  }
  if (typeof input.appId !== 'string' || !GUID.test(input.appId)) throw Error('Teams appId must be the bot\'s Microsoft App ID');
  if (typeof input.tenantId !== 'string' || !GUID.test(input.tenantId)) throw Error('Teams tenantId must be the bot\'s Entra tenant ID');
  if (typeof input.appSecretEnv !== 'string' || !ENV_NAME.test(input.appSecretEnv)) throw Error('Teams appSecretEnv must name an environment variable');
  if (requireSecret && (typeof env[input.appSecretEnv] !== 'string' || !env[input.appSecretEnv])) throw Error('Teams app secret is unavailable from the environment');
  const hosts = input.serviceUrlHosts === undefined ? DEFAULT_SERVICE_HOSTS : input.serviceUrlHosts;
  if (!Array.isArray(hosts) || !hosts.length || hosts.length > 16 || hosts.some(host => typeof host !== 'string' || !HOST.test(host))) throw Error('Teams serviceUrlHosts are invalid');
  const skew = input.clockSkewSeconds === undefined ? 300 : input.clockSkewSeconds;
  if (!Number.isInteger(skew) || skew < 0 || skew > 300) throw Error('Teams clockSkewSeconds must be 0 to 300');
  let manifest;
  if (input.manifest !== undefined) {
    if (!plainObject(input.manifest)) throw Error('Teams manifest settings are invalid');
    for (const key of Object.keys(input.manifest)) {
      if (!MANIFEST_FIELDS.has(key)) throw Error(SECRET_LOOKING.test(key) ? 'Teams secrets belong in the environment, never in the file' : 'Teams manifest settings have an unknown field');
      if (typeof input.manifest[key] !== 'string') throw Error('Teams manifest settings are invalid');
    }
    manifest = { ...input.manifest };
  }
  return Object.freeze({ appId: input.appId.toLowerCase(), tenantId: input.tenantId.toLowerCase(), appSecretEnv: input.appSecretEnv,
    serviceUrlHosts: Object.freeze(hosts.map(host => host.toLowerCase())), clockSkewSeconds: skew, manifest });
}

// The same protection as sss.providers.json: a file another local user can write could swap in an app ID or tenant.
export function loadTeamsConfig(file, options = {}) {
  // One open file: the ownership check and the read are about the same file, with no gap to swap it.
  const fd = openSync(file, 'r');
  let text;
  try { assertOwnerOnly(fstatSync(fd)); text = readFileSync(fd, 'utf8'); } finally { closeSync(fd); }
  let parsed; try { parsed = JSON.parse(text); } catch { throw Error('Teams configuration is invalid'); }
  return validateTeamsConfig(parsed, options);
}

// ---------- small helpers ----------

class TeamsRefusal extends Error {
  constructor(status, reason) { super('teams request refused'); this.status = status; this.reason = reason; }
}
const unauthorized = reason => new TeamsRefusal(401, reason);
const forbidden = reason => new TeamsRefusal(403, reason);

const b64json = value => {
  try { const parsed = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')); if (plainObject(parsed)) return parsed; } catch {}
  throw unauthorized('token is not a JWT');
};

async function readJson(response, limit = MAX_RESPONSE_BYTES) {
  const reader = response?.body?.getReader();
  if (!reader) return {};
  const chunks = []; let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.length;
    if (total > limit) { await reader.cancel(); throw Error('Teams upstream response too large'); }
    chunks.push(value);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  if (!text.trim()) return {};
  try { return JSON.parse(text); } catch { throw Error('Teams upstream returned malformed JSON'); }
}

// Teams message bodies are HTML. Only plain text is ever stored or shown back.
// Strip tags until none are left, so a nested fragment like <<b>script> can't leave a tag behind.
const stripTags = text => { let previous; do { previous = text; text = text.replace(/<[^<>]*>/g, ''); } while (text !== previous); return text.replace(/[<>]/g, ''); };
const HTML_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': '\'', apos: '\'', nbsp: ' ' };
export const plainText = value => typeof value !== 'string' ? '' : value
  .replace(/<br\s*\/?>/gi, '\n').replace(/<\/(p|div|li)>/gi, '\n').replace(/[\s\S]*/, stripTags)
  .replace(/&(amp|lt|gt|quot|#39|apos|nbsp);/g, (_match, name) => HTML_ENTITIES[name])
  .replace(/[ \t\r\f\v]+/g, ' ').replace(/ *\n */g, '\n').replace(/\n{3,}/g, '\n\n').trim();

const card = content => ({ contentType: 'application/vnd.microsoft.card.adaptive',
  content: { type: 'AdaptiveCard', $schema: 'http://adaptivecards.io/schemas/adaptive-card.json', version: '1.4', ...content } });
const taskMessage = value => ({ task: { type: 'message', value } });

// ---------- the connector ----------

export class TeamsBot {
  static async create(config, options = {}) {
    const bot = new TeamsBot(config, options);
    // Load the keys now, so an unreachable Bot Framework stops startup instead of the first message.
    await bot.refreshKeys();
    return bot;
  }

  constructor(config, { store, env = process.env, fetch = pinnedFetch, resolver, clock = Date.now, origin = null } = {}) {
    if (!config || !GUID.test(config.appId || '') || !GUID.test(config.tenantId || '')) throw Error('Teams configuration is invalid');
    if (!store) throw Error('Teams connector needs the store');
    this.config = config; this.store = store; this.fetch = fetch; this.resolver = resolver; this.clock = clock;
    this.origin = typeof origin === 'string' ? origin.replace(/\/$/, '') : null;
    this.secret = env[config.appSecretEnv];
    if (typeof this.secret !== 'string' || !this.secret) throw Error('Teams app secret is unavailable from the environment');
    this.metadata = null; this.keys = new Map(); this.keysAt = -Infinity; this.lastUnknownKidRefresh = -Infinity;
    this.token = null; this.pendingToken = null; this.members = new Map();
    // Only an activity object that passed authenticate() may be replied to, and only at the serviceUrl it had then.
    // A plain object with the same fields may not, and changing the object's serviceUrl afterwards changes nothing.
    this.validated = new WeakMap();
  }

  // One egress path for every call: the repo's HTTPS-only, pinned-address, private-range-refusing dialer, per-purpose host list.
  async request(url, hosts, { method = 'GET', headers = {}, body } = {}) {
    const pin = await resolvePinned(url, { hosts, resolver: this.resolver });
    let response;
    try {
      response = await this.fetch(pin.url, { address: pin.address, family: pin.family, method, headers, body, signal: AbortSignal.timeout(10_000) });
    } catch { throw Error('Teams upstream request failed'); }
    if (!response?.ok) throw Error(`Teams upstream HTTP ${response?.status}`);
    return readJson(response);
  }

  async refreshKeys() {
    const metadata = await this.request(BOT_OPENID_URL, METADATA_HOSTS);
    if (!plainObject(metadata) || metadata.issuer !== BOT_ISSUER) throw Error('Bot Framework metadata issuer refused');
    let jwksUri;
    try { jwksUri = new URL(metadata.jwks_uri); } catch { throw Error('Bot Framework key URL refused'); }
    if (jwksUri.protocol !== 'https:' || !METADATA_HOSTS.includes(jwksUri.hostname) || jwksUri.username || jwksUri.password || jwksUri.search || jwksUri.hash) throw Error('Bot Framework key URL refused');
    const algs = Array.isArray(metadata.id_token_signing_alg_values_supported) ? metadata.id_token_signing_alg_values_supported : [];
    if (!algs.includes('RS256')) throw Error('Bot Framework metadata does not offer RS256');
    const body = await this.request(jwksUri.toString(), METADATA_HOSTS);
    if (!plainObject(body) || !Array.isArray(body.keys) || body.keys.length > MAX_KEYS) throw Error('Bot Framework key set refused');
    const next = new Map();
    for (const jwk of body.keys) {
      if (!plainObject(jwk) || !id(jwk.kid, 200) || next.has(jwk.kid) || jwk.kty !== 'RSA') continue;
      if (![undefined, 'sig'].includes(jwk.use) || ![undefined, 'RS256'].includes(jwk.alg)) continue;
      let key;
      try { key = createPublicKey({ key: { kty: 'RSA', n: jwk.n, e: jwk.e }, format: 'jwk' }); } catch { continue; }
      if ((key.asymmetricKeyDetails?.modulusLength || 0) < 2048) continue;
      const endorsements = Array.isArray(jwk.endorsements) ? jwk.endorsements.filter(value => typeof value === 'string') : [];
      next.set(jwk.kid, { key, endorsements });
    }
    this.metadata = { issuer: metadata.issuer, algs };
    this.keys = next; this.keysAt = this.clock();
  }

  async signingKey(kid) {
    if (this.clock() - this.keysAt >= KEY_REFRESH_MS) await this.refreshKeys();
    let entry = this.keys.get(kid);
    if (!entry && this.clock() - this.lastUnknownKidRefresh >= UNKNOWN_KID_REFRESH_MS) {
      this.lastUnknownKidRefresh = this.clock();
      await this.refreshKeys();
      entry = this.keys.get(kid);
    }
    return entry;
  }

  // Microsoft's seven requirements, plus the endorsement rule for msteams. Throws a TeamsRefusal; returns the claims.
  async authenticate(authorization, activity) {
    // 1. Bearer scheme in the Authorization header.
    if (typeof authorization !== 'string' || !authorization.startsWith('Bearer ')) throw unauthorized('no bearer token');
    const token = authorization.slice(7).trim();
    // 2. A well-formed JWT.
    if (token.length > 16_384) throw unauthorized('token too long');
    const parts = token.split('.');
    if (parts.length !== 3 || parts.some(part => !/^[A-Za-z0-9_-]+$/.test(part))) throw unauthorized('token is not a JWT');
    const header = b64json(parts[0]), claims = b64json(parts[1]);
    if (header.alg !== 'RS256' || !this.metadata?.algs.includes(header.alg) || !id(header.kid, 200) || (header.typ !== undefined && header.typ !== 'JWT')
      || ['jku', 'x5u', 'jwk', 'key', 'crit'].some(name => header[name] !== undefined)) throw unauthorized('token header refused');
    // 6. Signed by a key from the Bot Framework key set, with the advertised algorithm.
    const entry = await this.signingKey(header.kid);
    if (!entry) throw unauthorized('unknown signing key');
    let valid = false;
    try { valid = verify('RSA-SHA256', Buffer.from(`${parts[0]}.${parts[1]}`), entry.key, Buffer.from(parts[2], 'base64url')); } catch {}
    if (!valid) throw unauthorized('bad signature');
    // 3. Issuer.
    if (claims.iss !== BOT_ISSUER) throw unauthorized('wrong issuer');
    // 4. Audience is this bot's app ID.
    if (typeof claims.aud !== 'string' || lower(claims.aud) !== this.config.appId) throw unauthorized('wrong audience');
    // 5. Validity period with the configured skew (Microsoft's industry standard is five minutes).
    const now = Math.floor(this.clock() / 1000), skew = this.config.clockSkewSeconds;
    if (!Number.isInteger(claims.exp) || claims.exp + skew < now) throw unauthorized('expired');
    if (claims.nbf !== undefined && (!Number.isInteger(claims.nbf) || claims.nbf - skew > now)) throw unauthorized('not yet valid');
    // 7. The token's service URL claim must equal the activity's serviceUrl. The SDKs read `serviceurl`; the docs say `serviceUrl`.
    const claimed = claims.serviceurl ?? claims.serviceUrl;
    if (claims.serviceurl !== undefined && claims.serviceUrl !== undefined && claims.serviceurl !== claims.serviceUrl) throw unauthorized('conflicting service URL claims');
    if (!plainObject(activity) || typeof claimed !== 'string' || claimed !== activity.serviceUrl) throw unauthorized('service URL mismatch');
    // Endorsement: the signing key must be endorsed for the activity's channel, and the only channel accepted here is msteams.
    if (activity.channelId !== CHANNEL_ID || !entry.endorsements.includes(activity.channelId)) throw forbidden('channel not endorsed');
    // The service URL is where replies will go, so it must also be an allowlisted HTTPS host before anything else uses it.
    let service;
    try { service = new URL(activity.serviceUrl); } catch { throw forbidden('service URL refused'); }
    if (service.protocol !== 'https:' || service.username || service.password || service.search || service.hash
      || !this.config.serviceUrlHosts.includes(service.hostname.toLowerCase())) throw forbidden('service URL refused');
    this.validated.set(activity, activity.serviceUrl);
    return claims;
  }

  async accessToken() {
    if (this.token && this.clock() < this.token.expiresAt - TOKEN_MARGIN_MS) return this.token.value;
    this.pendingToken ||= (async () => {
      const form = new URLSearchParams({ grant_type: 'client_credentials', client_id: this.config.appId, client_secret: this.secret, scope: BOT_SCOPE });
      const answer = await this.request(`https://login.microsoftonline.com/${this.config.tenantId}/oauth2/v2.0/token`, LOGIN_HOSTS,
        { method: 'POST', headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
      if (!plainObject(answer) || !id(answer.access_token, 16_384) || !Number.isInteger(answer.expires_in) || answer.expires_in <= 0 || answer.expires_in > 86_400
        || (answer.token_type !== undefined && lower(answer.token_type) !== 'bearer')) throw Error('Microsoft identity token refused');
      this.token = { value: answer.access_token, expiresAt: this.clock() + answer.expires_in * 1000 };
      return this.token.value;
    })().finally(() => { this.pendingToken = null; });
    return this.pendingToken;
  }

  serviceBase(activity) {
    const serviceUrl = this.validated.get(activity);
    if (!serviceUrl) throw refused('reply target was not validated');
    return serviceUrl.replace(/\/+$/, '');
  }

  async connector(activity, path, { method = 'GET', body } = {}) {
    const url = `${this.serviceBase(activity)}${path}`;
    const authorization = `Bearer ${await this.accessToken()}`;
    return this.request(url, this.config.serviceUrlHosts, { method, body: body === undefined ? undefined : JSON.stringify(body),
      headers: { accept: 'application/json', authorization, ...(body === undefined ? {} : { 'content-type': 'application/json; charset=utf-8' }) } });
  }

  // A threaded reply to a validated activity. Plain text only, so nothing a person typed is rendered as markup.
  reply(activity, text) {
    const conversation = activity?.conversation?.id;
    if (!id(conversation, 1024) || !id(activity.id, 512)) throw refused('reply target was not validated');
    return this.connector(activity, `/v3/conversations/${encodeURIComponent(conversation)}/activities/${encodeURIComponent(activity.id)}`,
      { method: 'POST', body: { type: 'message', text: String(text).slice(0, 4000), textFormat: 'plain', replyToId: activity.id } });
  }

  // Ask the Bot Connector who the sender is in this team. Guests and anonymous users are refused even if someone mapped them.
  async assertMember(activity, teamId) {
    const userId = activity.from?.id, aad = lower(activity.from?.aadObjectId);
    if (!id(userId, 512)) throw forbidden('no sender');
    const cacheKey = `${teamId}\0${userId}`, cached = this.members.get(cacheKey);
    let member = cached && this.clock() - cached.at < MEMBER_TTL_MS ? cached.member : null;
    if (!member) {
      try { member = await this.connector(activity, `/v3/conversations/${encodeURIComponent(teamId)}/members/${encodeURIComponent(userId)}`); }
      catch { throw forbidden('membership lookup failed'); }
      if (this.members.size >= MEMBER_CACHE_MAX) this.members.delete(this.members.keys().next().value);
      this.members.set(cacheKey, { member, at: this.clock() });
    }
    if (!plainObject(member) || member.userRole !== 'user' || lower(member.tenantId) !== this.config.tenantId || lower(member.aadObjectId) !== aad) throw forbidden('not a member of this tenant');
  }

  capturedItem(teamId, sourceMessageId) {
    return this.store.db.prepare(`SELECT item FROM external_events WHERE channel='teams' AND tenant_id=? AND team_id=? AND source_message_id=?
      AND kind='capture_candidate' AND status='captured' ORDER BY id DESC LIMIT 1`).get(this.config.tenantId, teamId, sourceMessageId)?.item ?? null;
  }

  itemLink(item) { return this.origin ? ` ${this.origin}/items/${encodeURIComponent(item)}` : ''; }

  // The HTTP route's whole job: parse, authenticate, act. Returns { status, body } and, for replies, a replyError flag.
  async receive({ authorization, raw }) {
    let activity;
    try { activity = JSON.parse(Buffer.isBuffer(raw) ? raw.toString('utf8') : String(raw)); } catch { return { status: 400, body: { error: 'request refused' } }; }
    if (!plainObject(activity)) return { status: 400, body: { error: 'request refused' } };
    try { await this.authenticate(authorization, activity); }
    catch (error) {
      if (error instanceof TeamsRefusal) return { status: error.status, body: { error: 'request refused' }, reason: error.reason };
      return { status: 503, body: { error: 'request refused' }, reason: 'key set unavailable' };
    }
    try { return await this.dispatch(activity); }
    catch (error) {
      if (error instanceof TeamsRefusal) return { status: error.status, body: { error: 'request refused' }, reason: error.reason };
      if (['refused', 'invalid'].includes(kindOf(error))) return { status: 403, body: { error: 'request refused' }, reason: 'channel action refused' };
      throw error;
    }
  }

  async dispatch(activity) {
    // Single tenant: the tenant on the activity must be the configured one, everywhere it appears.
    const tenant = lower(activity.channelData?.tenant?.id);
    if (tenant !== this.config.tenantId || (activity.conversation?.tenantId !== undefined && lower(activity.conversation.tenantId) !== this.config.tenantId)) throw forbidden('wrong tenant');
    if (['conversationUpdate', 'installationUpdate', 'typing'].includes(activity.type)) return { status: 200, body: {} };
    const teamId = activity.channelData?.team?.id;
    if (activity.conversation?.conversationType !== 'channel' || !id(teamId, 200)) throw forbidden('not a team channel');
    const aad = lower(activity.from?.aadObjectId);
    if (typeof aad !== 'string' || !GUID.test(aad) || !id(activity.id, 200)) throw forbidden('no Entra identity');
    await this.assertMember(activity, teamId);
    const base = { channel: 'teams', tenantId: this.config.tenantId, teamId, externalUserId: aad, externalEventId: activity.id };
    const value = plainObject(activity.value) ? activity.value : {};

    if (activity.type === 'invoke' && activity.name === 'composeExtension/submitAction' && value.commandId === 'seeIt') {
      const data = plainObject(value.data) ? value.data : {};
      if (data.sssAction === 'confirmSee') {
        const candidateId = Number(data.candidateId);
        if (!Number.isSafeInteger(candidateId) || candidateId <= 0) throw refused('channel action refused');
        // A retry of the same confirmation must land on the same item, so the ID comes from the candidate, not chance.
        const item = createHash('sha256').update(`teams\0${this.config.tenantId}\0${teamId}\0${candidateId}`).digest('base64url');
        const result = confirmCase(this.store, { ...base, candidateId, item }, { clock: this.clock });
        return { status: 200, body: taskMessage(`Filed as a See. Its text is frozen.${this.itemLink(result.item)}`) };
      }
      const message = plainObject(value.messagePayload) ? value.messagePayload : {};
      const audience = typeof data.audience === 'string' && data.audience.trim() ? [data.audience.trim()] : [];
      const preview = captureCandidate(this.store, { ...base, text: plainText(message.body?.content), sourceMessageId: message.id,
        sourceVersion: message.lastModifiedDateTime || message.createdDateTime, audience }, { clock: this.clock });
      return { status: 200, body: { task: { type: 'continue', value: { title: 'See it', card: card({
        body: [
          { type: 'TextBlock', text: 'Check before filing. This exact text becomes the See and is frozen.', wrap: true, weight: 'Bolder' },
          { type: 'TextBlock', text: preview.preview.text, wrap: true },
          { type: 'TextBlock', text: audience.length ? `Audience: ${audience.join(', ')}` : 'Audience: everyone in See / Spec / Send', wrap: true, isSubtle: true },
        ],
        actions: [{ type: 'Action.Submit', title: 'File this as a See', data: { sssAction: 'confirmSee', candidateId: preview.candidateId } }],
      }) } } } };
    }

    if (activity.type === 'invoke' && activity.name === 'adaptiveCard/action' && value.action?.verb === 'sssSignedAction') {
      const data = plainObject(value.action.data) ? value.action.data : {};
      if (!id(data.item, 200) || !plainObject(data.event)) throw refused('channel action refused');
      const result = receiveSignedAction(this.store, { ...base, item: data.item, event: data.event }, { clock: this.clock });
      return { status: 200, body: { statusCode: 200, type: 'application/vnd.microsoft.activity.message', value: result.duplicate ? 'Already recorded.' : 'Recorded.' } };
    }

    if (activity.type === 'message') {
      const botId = `28:${this.config.appId}`;
      const mention = Array.isArray(activity.entities) && lower(activity.recipient?.id) === botId
        && activity.entities.find(entity => entity?.type === 'mention' && lower(entity.mentioned?.id) === botId);
      if (!mention) return { status: 200, body: {} };
      const root = /;messageid=(\d{1,32})$/.exec(activity.conversation?.id || '')?.[1];
      const item = root && this.capturedItem(teamId, root);
      if (!item) return this.replied(activity, 'This thread is not linked to a See. Use "See it" on the first message to file one.', { status: 200, body: {} });
      const text = typeof activity.text === 'string' ? activity.text.split(typeof mention.text === 'string' && mention.text ? mention.text : '\0').join(' ') : '';
      const result = routeContribution(this.store, { ...base, item, comment: plainText(text) }, { clock: this.clock });
      const words = result.status === 'routed' ? 'Added to the See.' : 'The See has moved on, so this was queued against its current post.';
      return this.replied(activity, `${words}${this.itemLink(item)}`, { status: 200, body: {} });
    }

    if ((activity.type === 'messageUpdate' && activity.channelData?.eventType === 'editMessage')
      || (activity.type === 'messageDelete' && activity.channelData?.eventType === 'softDeleteMessage')) {
      // Only messages that were captured. Edits elsewhere in the channel are none of this app's business.
      if (!this.capturedItem(teamId, activity.id)) return { status: 200, body: {} };
      recordSourceChange(this.store, { ...base, externalEventId: `${activity.type}:${activity.id}:${activity.timestamp || ''}`, sourceMessageId: activity.id,
        sourceVersion: String(activity.timestamp || ''), sourceHash: createHash('sha256').update(plainText(activity.text)).digest('hex'),
        change: activity.type === 'messageUpdate' ? 'edited' : 'deleted' }, { clock: this.clock });
      return { status: 200, body: {} };
    }
    return { status: 200, body: {} };
  }

  // The canonical write already happened; a failed reply is reported, not allowed to undo or hide it.
  async replied(activity, text, answer) {
    try { await this.reply(activity, text); return answer; }
    catch { return { ...answer, replyError: true }; }
  }
}

// ---------- the Teams app package ----------

const httpsUrl = (value, name) => {
  let url; try { url = new URL(value); } catch { throw Error(`Teams manifest ${name} must be an HTTPS URL`); }
  if (url.protocol !== 'https:' || url.username || url.password) throw Error(`Teams manifest ${name} must be an HTTPS URL`);
  return url.toString();
};
const sized = (value, max, name) => {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw Error(`Teams manifest ${name} must be 1 to ${max} characters`);
  return value.trim();
};

export function teamsManifest(config) {
  const m = config.manifest;
  if (!m) throw Error('Teams manifest settings are missing: add a "manifest" object to the config');
  const shortName = sized(m.shortName, 30, 'shortName');
  const accentColor = m.accentColor ?? '#2F5D50';
  if (!/^#[0-9A-Fa-f]{6}$/.test(accentColor)) throw Error('Teams manifest accentColor must look like #2F5D50');
  const version = m.appVersion ?? '1.0.0';
  if (!/^\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(version)) throw Error('Teams manifest appVersion must look like 1.0.0');
  return {
    $schema: 'https://developer.microsoft.com/en-us/json-schemas/teams/v1.17/MicrosoftTeams.schema.json',
    manifestVersion: '1.17', version, id: config.appId,
    developer: { name: sized(m.developerName, 32, 'developerName'), websiteUrl: httpsUrl(m.websiteUrl, 'websiteUrl'),
      privacyUrl: httpsUrl(m.privacyUrl, 'privacyUrl'), termsOfUseUrl: httpsUrl(m.termsOfUseUrl, 'termsOfUseUrl') },
    name: { short: shortName, full: sized(m.fullName ?? shortName, 100, 'fullName') },
    description: { short: sized(m.shortDescription ?? 'Turn a Teams message into a See.', 80, 'shortDescription'),
      full: sized(m.fullDescription ?? 'Use "See it" on a channel message to file it as a See: you check a preview first, then its text is frozen. @mention the app in the thread to add to it. Only people your administrator mapped can use it.', 4000, 'fullDescription') },
    icons: { color: 'color.png', outline: 'outline.png' }, accentColor,
    bots: [{ botId: config.appId, scopes: ['team'], supportsFiles: false, isNotificationOnly: false }],
    composeExtensions: [{ botId: config.appId, commands: [{ id: 'seeIt', type: 'action', title: 'See it', description: 'File this message as a See',
      context: ['message'], fetchTask: false,
      parameters: [{ name: 'audience', title: 'Audience group (optional)', description: 'Leave empty for everyone', inputType: 'text' }] }] }],
    permissions: ['identity', 'messageTeamMembers'],
  };
}

// A minimal RGBA PNG writer (no dependency), for the two placeholder icons Teams requires.
function png(width, height, pixel) {
  const raw = Buffer.alloc((width * 4 + 1) * height);
  for (let y = 0; y < height; y++) {
    raw[y * (width * 4 + 1)] = 0;
    for (let x = 0; x < width; x++) Buffer.from(pixel(x, y)).copy(raw, y * (width * 4 + 1) + 1 + x * 4);
  }
  const chunk = (type, data) => {
    const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
    const typed = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(typed) >>> 0);
    return Buffer.concat([length, typed, crc]);
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}
const ring = (size, width) => (x, y) => {
  const edge = Math.min(x, y, size - 1 - x, size - 1 - y);
  return edge >= size / 4 && edge < size / 4 + width;
};

export function writeTeamsAppFolder(config, dir) {
  const manifest = teamsManifest(config);
  const accent = manifest.accentColor.slice(1).match(/../g).map(hex => parseInt(hex, 16));
  mkdirSync(dir, { recursive: true });
  const colorRing = ring(192, 16), outlineRing = ring(32, 3);
  writeFileSync(join(dir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  writeFileSync(join(dir, 'color.png'), png(192, 192, (x, y) => (colorRing(x, y) ? [255, 255, 255, 255] : [...accent, 255])));
  writeFileSync(join(dir, 'outline.png'), png(32, 32, (x, y) => (outlineRing(x, y) ? [255, 255, 255, 255] : [0, 0, 0, 0])));
  return ['manifest.json', 'color.png', 'outline.png'];
}
