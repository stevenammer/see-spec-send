import { ScimError } from './provisioning.js';

// SCIM 2.0 (RFC 7643 resources, RFC 7644 protocol) at /scim/v2, shaped for what Okta and Microsoft Entra send.
// Authentication is a per-organization bearer token; every read and write is confined to that organization.
// Session cookies are never read here, so a browser cannot be used to drive provisioning.

export const CORE_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
export const ENTERPRISE = 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User';
export const CORE_GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
const LIST = 'urn:ietf:params:scim:api:messages:2.0:ListResponse';
export const PATCH_OP = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
const ERROR = 'urn:ietf:params:scim:api:messages:2.0:Error';
const SPC = 'urn:ietf:params:scim:schemas:core:2.0:ServiceProviderConfig';
const RESOURCE_TYPE = 'urn:ietf:params:scim:schemas:core:2.0:ResourceType';
const SCHEMA = 'urn:ietf:params:scim:schemas:core:2.0:Schema';

export const MAX_PAGE = 200;
const DEFAULT_PAGE = 100;
const MAX_BODY = 256 * 1024;
const MAX_OPERATIONS = 1000;
const MAX_MEMBERS = 10_000;
const FAILURES_PER_MINUTE = 20;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const invalidValue = detail => new ScimError(400, 'invalidValue', detail);
const invalidPath = detail => new ScimError(400, 'invalidPath', detail);
const invalidFilter = detail => new ScimError(400, 'invalidFilter', detail);
const invalidSyntax = detail => new ScimError(400, 'invalidSyntax', detail);
const mutability = detail => new ScimError(400, 'mutability', detail);
const noTarget = detail => new ScimError(400, 'noTarget', detail);

// ---- Attribute model ----

const STRINGS = ['displayName', 'nickName', 'profileUrl', 'title', 'userType', 'preferredLanguage', 'locale', 'timezone'];
const NAME_SUBS = ['formatted', 'familyName', 'givenName', 'middleName', 'honorificPrefix', 'honorificSuffix'];
const PLAIN_SUBS = ['value', 'type', 'primary', 'display'];
const MULTI = {
  emails: PLAIN_SUBS, phoneNumbers: PLAIN_SUBS, ims: PLAIN_SUBS, photos: PLAIN_SUBS,
  addresses: ['formatted', 'streetAddress', 'locality', 'region', 'postalCode', 'country', 'type', 'primary'],
};
const ENTERPRISE_STRINGS = ['employeeNumber', 'costCenter', 'organization', 'division', 'department'];
// Readable but never written by a client. An attempt is a `mutability` error, as RFC 7644 section 3.5.2 says.
const READ_ONLY = new Set(['id', 'meta', 'groups']);
// Not supported, on purpose: a role or entitlement in a provisioning request would be a way to grant authority
// that skips the operator's mapping. Leadership comes only from group mappings (see docs/SCIM.md).
const REFUSED = new Set(['roles', 'entitlements', 'x509Certificates']);
// Accepted and dropped. Okta sends a password when password push is on; this app never stores one from SCIM.
const IGNORED = new Set(['password', 'schemas']);
const canonical = names => new Map(names.map(name => [name.toLowerCase(), name]));
const USER_ATTRS = canonical(['userName', 'externalId', 'active', 'name', ...STRINGS, ...Object.keys(MULTI), ...READ_ONLY, ...REFUSED, ...IGNORED]);
const ENTERPRISE_ATTRS = canonical([...ENTERPRISE_STRINGS, 'manager']);
const GROUP_ATTRS = canonical(['displayName', 'externalId', 'members', 'id', 'meta', 'schemas']);
const SUBS = {
  name: canonical(NAME_SUBS), manager: canonical(['value', 'displayName', '$ref']),
  members: canonical(['value', 'display', 'type', '$ref']),
  ...Object.fromEntries(Object.entries(MULTI).map(([name, subs]) => [name, canonical(subs)])),
};

const text = (value, label, max = 1024) => {
  if (typeof value !== 'string' || value.length > max) throw invalidValue(`${label} must be text of at most ${max} characters`);
  return value;
};
// Entra has sent booleans as the strings "True" and "False". Both forms mean the same thing here; nothing else does.
const bool = (value, label) => {
  if (typeof value === 'boolean') return value;
  if (typeof value === 'string' && /^(true|false)$/i.test(value)) return value.toLowerCase() === 'true';
  throw invalidValue(`${label} must be true or false`);
};
const identifier = (value, label) => {
  text(value, label, 256);
  if (!value || CONTROL.test(value)) throw invalidValue(`${label} must be 1 to 256 printable characters`);
  return value;
};

function multiValue(name, value) {
  const list = Array.isArray(value) ? value : [value];
  if (list.length > 50) throw invalidValue(`${name} has too many values`);
  return list.map(entry => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalidValue(`${name} values must be objects`);
    const out = {};
    for (const [key, sub] of Object.entries(entry)) {
      const subName = SUBS[name].get(key.toLowerCase());
      if (!subName || sub === null) continue;
      out[subName] = subName === 'primary' ? bool(sub, `${name}.primary`) : text(sub, `${name}.${subName}`);
    }
    return out;
  });
}

function enterprise(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidValue('the enterprise extension must be an object');
  const out = {};
  for (const [key, entry] of Object.entries(value)) {
    const name = ENTERPRISE_ATTRS.get(key.toLowerCase());
    if (!name || entry === null) continue;
    if (name === 'manager') {
      // Entra sends the manager as a bare ID string on PATCH and as {value} elsewhere.
      const manager = typeof entry === 'string' ? { value: entry } : entry;
      if (!manager || typeof manager !== 'object' || Array.isArray(manager)) throw invalidValue('manager must be an object or an ID');
      const kept = {};
      for (const [sub, subValue] of Object.entries(manager)) {
        const subName = SUBS.manager.get(sub.toLowerCase());
        if (subName && subName !== '$ref' && subValue !== null) kept[subName] = text(subValue, `manager.${subName}`, 256);
      }
      if (Object.keys(kept).length) out.manager = kept;
    } else out[name] = text(entry, name);
  }
  return out;
}

// The one validator for a stored user. POST, PUT and the result of every PATCH all pass through here.
export function normalizeUser(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalidSyntax('a user must be a JSON object');
  const out = {};
  for (const [key, value] of Object.entries(input)) {
    if (key === ENTERPRISE) { if (value !== null) out[ENTERPRISE] = enterprise(value); continue; }
    // Other schema extensions have no meaning here and are dropped, so they cannot carry anything in.
    if (key.startsWith('urn:')) continue;
    const name = USER_ATTRS.get(key.toLowerCase());
    if (!name || READ_ONLY.has(name) || IGNORED.has(name)) continue;
    if (REFUSED.has(name)) {
      if (value === null || (Array.isArray(value) && value.length === 0)) continue;
      throw mutability(`${name} are not provisioned here; roles come only from the operator's group mappings`);
    }
    if (value === null) continue;
    if (name === 'userName' || name === 'externalId') out[name] = identifier(value, name);
    else if (name === 'active') out.active = bool(value, 'active');
    else if (name === 'name') {
      if (typeof value !== 'object' || Array.isArray(value)) throw invalidValue('name must be an object');
      const kept = {};
      for (const [sub, subValue] of Object.entries(value)) {
        const subName = SUBS.name.get(sub.toLowerCase());
        if (subName && subValue !== null) kept[subName] = text(subValue, `name.${subName}`, 512);
      }
      if (Object.keys(kept).length) out.name = kept;
    } else if (MULTI[name]) out[name] = multiValue(name, value);
    else out[name] = text(value, name);
  }
  if (typeof out.userName !== 'string') throw invalidValue('userName is required');
  if (out.active === undefined) out.active = true;
  if (out[ENTERPRISE] && !Object.keys(out[ENTERPRISE]).length) delete out[ENTERPRISE];
  return out;
}

export function normalizeGroup(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw invalidSyntax('a group must be a JSON object');
  const out = { members: [] };
  for (const [key, value] of Object.entries(input)) {
    const name = GROUP_ATTRS.get(key.toLowerCase());
    if (!name || ['id', 'meta', 'schemas'].includes(name) || value === null) continue;
    if (name === 'displayName' || name === 'externalId') out[name] = identifier(value, name);
    else if (name === 'members') out.members = memberList(value);
  }
  if (typeof out.displayName !== 'string') throw invalidValue('displayName is required');
  return out;
}

function memberList(value) {
  const list = Array.isArray(value) ? value : [value];
  if (list.length > MAX_MEMBERS) throw invalidValue('too many members');
  const seen = new Set(), out = [];
  for (const entry of list) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.value !== 'string') throw invalidValue('a member needs a value');
    // Nested groups are not supported: a member is always a user of this organization.
    if (entry.type !== undefined && entry.type !== null && String(entry.type).toLowerCase() !== 'user') throw invalidValue('only users can be group members');
    if (!seen.has(entry.value)) { seen.add(entry.value); out.push({ value: entry.value }); }
  }
  return out;
}

// ---- Filters: exactly `attribute eq "value"`, nothing else ----

const FILTER = /^\s*([A-Za-z][A-Za-z0-9._:-]*)\s+[eE][qQ]\s+"((?:[^"\\]|\\["\\/bfnrtu])*)"\s*$/;
export function parseFilter(raw, kind) {
  if (raw === null) return null;
  if (raw.length > 512) throw invalidFilter('filter is too long');
  const match = FILTER.exec(raw);
  if (!match) throw invalidFilter('only `userName eq "..."`, `externalId eq "..."` (users) and `displayName eq "..."` (groups) are supported');
  let value;
  try { value = JSON.parse(`"${match[2]}"`); } catch { throw invalidFilter('filter value is not a valid string'); }
  if (CONTROL.test(value) || value.length > 256) throw invalidFilter('filter value is not allowed');
  const attribute = match[1].toLowerCase().replace(kind === 'User' ? `${CORE_USER.toLowerCase()}:` : `${CORE_GROUP.toLowerCase()}:`, '');
  const columns = kind === 'User'
    ? { username: ['user_name_key', value.toLowerCase()], externalid: ['external_id', value], id: ['id', value] }
    : { displayname: ['display_key', value.toLowerCase()], externalid: ['external_id', value], id: ['id', value] };
  if (!columns[attribute]) throw invalidFilter(`filtering on ${match[1]} is not supported`);
  return { column: columns[attribute][0], value: columns[attribute][1] };
}

// startIndex is one-based and anything below 1 means 1. count above the maximum is cut to the maximum, so no client can
// ask for an unbounded page (RFC 7644 section 3.4.2.4 lets a server return fewer than asked).
export function parsePage(params) {
  const read = (name, fallback) => {
    const values = params.getAll(name);
    if (values.length > 1) throw invalidValue(`${name} given more than once`);
    if (!values.length) return fallback;
    if (!/^-?\d{1,10}$/.test(values[0])) throw invalidValue(`${name} must be a whole number`);
    return Number(values[0]);
  };
  const startIndex = Math.max(1, read('startIndex', 1));
  const count = Math.min(MAX_PAGE, Math.max(0, read('count', DEFAULT_PAGE)));
  return { startIndex, count };
}

// ---- PATCH (RFC 7644 section 3.5.2), with the forms Okta and Entra actually send ----

const PATH = /^([A-Za-z][A-Za-z0-9_$-]*)(?:\[\s*([A-Za-z][A-Za-z0-9_$-]*)\s+[eE][qQ]\s+("(?:[^"\\]|\\.)*"|true|false|True|False)\s*\])?(?:\.([A-Za-z$][A-Za-z0-9_$-]*))?$/;

function parsePath(path, kind) {
  if (typeof path !== 'string' || !path || path.length > 512) throw invalidPath('path is invalid');
  let rest = path, extension = false;
  const core = kind === 'User' ? CORE_USER : CORE_GROUP;
  if (rest.toLowerCase().startsWith(`${core.toLowerCase()}:`)) rest = rest.slice(core.length + 1);
  else if (kind === 'User' && rest.toLowerCase() === ENTERPRISE.toLowerCase()) return { extension: true, attr: null };
  else if (kind === 'User' && rest.toLowerCase().startsWith(`${ENTERPRISE.toLowerCase()}:`)) { rest = rest.slice(ENTERPRISE.length + 1); extension = true; }
  else if (rest.toLowerCase().startsWith('urn:')) throw invalidPath('that schema is not supported');
  const match = PATH.exec(rest);
  if (!match) throw invalidPath('path is invalid');
  const names = extension ? ENTERPRISE_ATTRS : kind === 'User' ? USER_ATTRS : GROUP_ATTRS;
  const attr = names.get(match[1].toLowerCase());
  if (!attr) throw invalidPath(`${match[1]} is not an attribute here`);
  // A read-only or refused attribute is a mutability error whatever filter or sub-attribute is attached to it.
  if (!extension && (match[2] || match[4])) {
    if (READ_ONLY.has(attr)) throw mutability(`${attr} cannot be changed`);
    if (REFUSED.has(attr)) throw mutability(`${attr} are not provisioned here; roles come only from the operator's group mappings`);
  }
  let filter = null, sub = null;
  if (match[2]) {
    if (!SUBS[attr] || attr === 'name' || attr === 'manager') throw invalidPath('a filter needs a multi-valued attribute');
    const on = SUBS[attr].get(match[2].toLowerCase());
    if (!on) throw invalidFilter('filter attribute is not a sub-attribute');
    let value;
    try { value = JSON.parse(match[3].toLowerCase() === 'true' || match[3].toLowerCase() === 'false' ? match[3].toLowerCase() : match[3]); }
    catch { throw invalidFilter('filter value is invalid'); }
    filter = { on, value };
  }
  if (match[4]) {
    if (!SUBS[attr]) throw invalidPath(`${attr} has no sub-attributes`);
    sub = SUBS[attr].get(match[4].toLowerCase());
    if (!sub) throw invalidPath(`${match[4]} is not a sub-attribute of ${attr}`);
  }
  return { extension, attr, filter, sub };
}

const matches = (entry, filter) => {
  const actual = entry?.[filter.on];
  return typeof filter.value === 'string' && typeof actual === 'string' && filter.on !== 'value'
    ? actual.toLowerCase() === filter.value.toLowerCase() : actual === filter.value;
};

function applyOperation(resource, operation, kind, id) {
  if (!operation || typeof operation !== 'object' || Array.isArray(operation)) throw invalidSyntax('each operation must be an object');
  const op = typeof operation.op === 'string' ? operation.op.toLowerCase() : null;
  if (!['add', 'replace', 'remove'].includes(op)) throw invalidSyntax('op must be add, replace or remove');
  const { path, value } = operation;
  if (path === undefined || path === null || path === '') {
    if (op === 'remove') throw noTarget('remove needs a path');
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidValue('an operation without a path needs an object value');
    for (const [key, entry] of Object.entries(value)) {
      // Okta repeats the resource id in a no-path replace. The same id is harmless; any other is a change of id.
      if (key.toLowerCase() === 'id') { if (entry !== id) throw mutability('id cannot change'); continue; }
      if (key.toLowerCase() === 'schemas' || key.toLowerCase() === 'meta') continue;
      if (kind === 'User' && key.toLowerCase() === ENTERPRISE.toLowerCase() && entry && typeof entry === 'object' && !Array.isArray(entry)) {
        for (const [extensionKey, extensionValue] of Object.entries(entry)) applyPath(resource, op, `${ENTERPRISE}:${extensionKey}`, extensionValue, kind, id);
        continue;
      }
      applyPath(resource, op, key, entry, kind, id);
    }
    return;
  }
  applyPath(resource, op, path, value, kind, id, operation);
}

function applyPath(resource, op, path, value, kind, id, operation = { value }) {
  const target = parsePath(path, kind);
  if (target.extension && !target.attr) {
    if (op === 'remove') { delete resource[ENTERPRISE]; return; }
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw invalidValue('the enterprise extension must be an object');
    resource[ENTERPRISE] = { ...(resource[ENTERPRISE] || {}), ...value };
    return;
  }
  const { attr, filter, sub } = target;
  if (!target.extension) {
    if (READ_ONLY.has(attr)) {
      if (attr === 'id' && op !== 'remove' && value === id) return;
      throw mutability(`${attr} cannot be changed`);
    }
    if (REFUSED.has(attr)) throw mutability(`${attr} are not provisioned here; roles come only from the operator's group mappings`);
    if (attr === 'schemas') return;
    if (attr === 'password') return;
  }
  const container = target.extension ? (resource[ENTERPRISE] ||= {}) : resource;
  const has = Object.prototype.hasOwnProperty;
  if (op === 'remove') {
    if (attr === 'userName' || (attr === 'displayName' && kind === 'Group')) throw mutability(`${attr} is required`);
    if (attr === 'active') throw mutability('active cannot be removed; set it to false');
    if (attr === 'members') {
      if (filter) { container.members = (container.members || []).filter(entry => !matches(entry, filter)); return; }
      // Entra removes members with a value list instead of a filter.
      if (has.call(operation, 'value') && operation.value !== null) {
        const drop = new Set(memberList(operation.value).map(entry => entry.value));
        container.members = (container.members || []).filter(entry => !drop.has(entry.value));
      } else container.members = [];
      return;
    }
    if (filter) {
      const list = Array.isArray(container[attr]) ? container[attr] : [];
      container[attr] = sub ? list.map(entry => { if (matches(entry, filter)) { const copy = { ...entry }; delete copy[sub]; return copy; } return entry; }) : list.filter(entry => !matches(entry, filter));
      return;
    }
    if (sub) { if (container[attr] && typeof container[attr] === 'object') delete container[attr][sub]; return; }
    delete container[attr];
    return;
  }
  if (value === undefined) throw invalidValue(`${op} needs a value`);
  if (filter) {
    // `emails[type eq "work"].value`: set that field on every match, or add one entry with the filter's field if none.
    const list = Array.isArray(container[attr]) ? container[attr].map(entry => ({ ...entry })) : [];
    const hit = list.filter(entry => matches(entry, filter));
    const patch = sub ? { [sub]: value } : (value && typeof value === 'object' && !Array.isArray(value) ? value : null);
    if (!patch) throw invalidValue('a filtered path needs a sub-attribute or an object value');
    if (hit.length) for (const entry of hit) Object.assign(entry, patch);
    else list.push({ [filter.on]: filter.value, ...patch });
    container[attr] = list;
    return;
  }
  if (sub) {
    if (Array.isArray(container[attr])) throw invalidPath(`${attr}.${sub} needs a filter`);
    container[attr] = { ...(container[attr] && typeof container[attr] === 'object' ? container[attr] : {}), [sub]: value };
    return;
  }
  if (attr === 'members' || MULTI[attr]) {
    const incoming = Array.isArray(value) ? value : [value];
    if (op === 'replace') { container[attr] = incoming; return; }
    const list = Array.isArray(container[attr]) ? [...container[attr]] : [];
    for (const entry of incoming) {
      if (!list.some(existing => existing?.value !== undefined && existing.value === entry?.value && existing.type === entry?.type)) list.push(entry);
    }
    container[attr] = list;
    return;
  }
  if ((attr === 'name' || attr === 'manager') && value && typeof value === 'object' && !Array.isArray(value)) {
    container[attr] = { ...(container[attr] && typeof container[attr] === 'object' ? container[attr] : {}), ...value };
    return;
  }
  container[attr] = value;
}

export function applyPatch(resource, body, kind, id) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw invalidSyntax('PATCH needs a JSON object');
  if (!Array.isArray(body.schemas) || !body.schemas.includes(PATCH_OP)) throw invalidSyntax(`PATCH needs the ${PATCH_OP} schema`);
  const operations = body.Operations ?? body.operations;
  if (!Array.isArray(operations) || !operations.length || operations.length > MAX_OPERATIONS) throw invalidSyntax('Operations must be a list of 1 to 1000 operations');
  const working = structuredClone(resource);
  for (const operation of operations) applyOperation(working, operation, kind, id);
  return working;
}

// ---- Representation ----

const version = row => `W/"${row.version}"`;

function safeJson(value) {
  if (value === null || typeof value !== 'object') return true;
  if (Array.isArray(value)) return value.every(safeJson);
  return Object.keys(value).every(key => !UNSAFE_KEYS.has(key) && safeJson(value[key]));
}

export class ScimServer {
  constructor({ provisioning, origin, clock = Date.now }) {
    this.provisioning = provisioning;
    this.base = `${String(origin).replace(/\/$/, '')}/scim/v2`;
    this.clock = clock;
    this.failures = new Map();
    this.windows = new Map();
  }

  send(res, status, body, extra = {}) {
    res.writeHead(status, { 'content-type': 'application/scim+json; charset=utf-8', 'cache-control': 'no-store', ...extra });
    res.end(body === null ? '' : JSON.stringify(body));
  }

  error(res, status, detail, scimType = null, extra = {}) {
    this.send(res, status, { schemas: [ERROR], status: String(status), ...(scimType ? { scimType } : {}), detail }, extra);
  }

  // Unauthenticated attempts from one address are limited before any token lookup, so guessing is slow. The map is
  // bounded: once it is full, the oldest addresses are forgotten first.
  failedRecently(ip) {
    const entry = this.failures.get(ip);
    return Boolean(entry && this.clock() - entry.start < 60_000 && entry.count >= FAILURES_PER_MINUTE);
  }

  recordFailure(ip) {
    const now = this.clock(), entry = this.failures.get(ip);
    if (!entry || now - entry.start >= 60_000) { this.failures.delete(ip); this.failures.set(ip, { start: now, count: 1 }); }
    else entry.count += 1;
    while (this.failures.size > 10_000) this.failures.delete(this.failures.keys().next().value);
  }

  // A fixed one-minute window per organization, at the organization's configured rate.
  allow(org) {
    const now = this.clock(), entry = this.windows.get(org.org);
    if (!entry || now - entry.start >= 60_000) { this.windows.set(org.org, { start: now, count: 1 }); return true; }
    entry.count += 1;
    return entry.count <= org.rate_limit;
  }

  async body(req) {
    const type = req.headers['content-type'];
    if (typeof type !== 'string' || !/^application\/(scim\+)?json\s*(;.*)?$/i.test(type)) throw new ScimError(415, null, 'content type must be application/scim+json');
    const chunks = []; let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) throw new ScimError(413, null, 'request body is too large');
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    let value;
    try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')); } catch { throw invalidSyntax('body is not JSON'); }
    if (!value || typeof value !== 'object' || Array.isArray(value) || !safeJson(value)) throw invalidSyntax('body must be a JSON object');
    return value;
  }

  async handle(req, res, { url, ip, context = {} }) {
    try {
      if (!this.provisioning.configured()) return this.error(res, 404, 'SCIM is not configured on this server');
      if (this.failedRecently(ip)) return this.error(res, 429, 'too many failed attempts; try again in a minute', null, { 'retry-after': '60' });
      const header = req.headers.authorization;
      const token = typeof header === 'string' && /^Bearer [A-Za-z0-9._~+/=-]{1,512}$/.test(header) ? header.slice(7) : null;
      const org = token ? this.provisioning.authenticate(token) : null;
      if (!org) {
        this.recordFailure(ip);
        return this.error(res, 401, 'a valid bearer token is required', null, { 'www-authenticate': 'Bearer realm="scim"' });
      }
      context.person = `scim:${org.org}`;
      if (!this.allow(org)) return this.error(res, 429, 'rate limit reached; try again in a minute', null, { 'retry-after': '60' });
      return await this.route(req, res, url, org);
    } catch (error) {
      if (error instanceof ScimError) return this.error(res, error.status, error.message, error.scimType);
      if (/busy|locked/i.test(String(error?.message))) return this.error(res, 503, 'busy; try again', null, { 'retry-after': '1' });
      throw error;
    }
  }

  async route(req, res, url, org) {
    const parts = url.pathname.split('/').filter(Boolean).slice(2);
    const [collection, id, ...extra] = parts;
    const method = req.method;
    if (extra.length) return this.error(res, 404, 'resource not found');
    if (collection === 'ServiceProviderConfig' && !id) return method === 'GET' ? this.send(res, 200, this.serviceProviderConfig()) : this.methodNotAllowed(res, 'GET');
    if (collection === 'ResourceTypes') return method === 'GET' ? this.resourceTypes(res, id) : this.methodNotAllowed(res, 'GET');
    if (collection === 'Schemas') return method === 'GET' ? this.schemas(res, id) : this.methodNotAllowed(res, 'GET');
    if (collection === 'Bulk' || collection === 'Me') return this.error(res, 501, `${collection} is not supported`);
    if (collection !== 'Users' && collection !== 'Groups') return this.error(res, 404, 'resource not found');
    const kind = collection === 'Users' ? 'User' : 'Group';
    if (!id) {
      if (method === 'GET') return this.list(res, url, org, kind);
      if (method === 'POST') return this.create(req, res, org, kind);
      return this.methodNotAllowed(res, 'GET, POST');
    }
    if (!ID.test(id)) return this.error(res, 404, 'resource not found');
    if (method === 'GET') return this.read(res, url, org, kind, id);
    if (method === 'PUT') return this.replace(req, res, org, kind, id);
    if (method === 'PATCH') return this.patch(req, res, org, kind, id);
    if (method === 'DELETE') {
      if (kind === 'User') this.provisioning.deleteUser(org, id); else this.provisioning.deleteGroup(org, id);
      return this.send(res, 204, null);
    }
    return this.methodNotAllowed(res, 'GET, PUT, PATCH, DELETE');
  }

  methodNotAllowed(res, allow) { return this.error(res, 405, 'method not allowed', null, { allow }); }

  userJson(row) {
    const resource = JSON.parse(row.resource);
    const { userName, externalId, active, ...rest } = resource;
    const extension = rest[ENTERPRISE];
    return {
      schemas: extension ? [CORE_USER, ENTERPRISE] : [CORE_USER], id: row.id,
      ...(row.external_id ? { externalId: row.external_id } : {}), userName: row.user_name, ...rest, active: row.active === 1,
      groups: this.provisioning.groupsOfUser(row.id).map(group => ({ value: group.id, display: group.display_name, $ref: `${this.base}/Groups/${group.id}`, type: 'direct' })),
      meta: { resourceType: 'User', created: row.created, lastModified: row.modified, location: `${this.base}/Users/${row.id}`, version: version(row) },
    };
  }

  groupJson(row, { members = true } = {}) {
    return {
      schemas: [CORE_GROUP], id: row.id, displayName: row.display_name, ...(row.external_id ? { externalId: row.external_id } : {}),
      ...(members ? { members: this.provisioning.members(row.id).map(member => ({ value: member.id, display: member.user_name, $ref: `${this.base}/Users/${member.id}`, type: 'User' })) } : {}),
      meta: { resourceType: 'Group', created: row.created, lastModified: row.modified, location: `${this.base}/Groups/${row.id}`, version: version(row) },
    };
  }

  withoutMembers(url) {
    const excluded = (url.searchParams.get('excludedAttributes') || '').split(',').map(name => name.trim().toLowerCase());
    return excluded.includes('members');
  }

  list(res, url, org, kind) {
    const filters = url.searchParams.getAll('filter');
    if (filters.length > 1) throw invalidFilter('give one filter');
    const filter = parseFilter(filters[0] ?? null, kind);
    const { startIndex, count } = parsePage(url.searchParams);
    const page = kind === 'User'
      ? this.provisioning.listUsers(org.org, filter, startIndex - 1, count)
      : this.provisioning.listGroups(org.org, filter, startIndex - 1, count);
    const members = !this.withoutMembers(url);
    const resources = page.rows.map(row => (kind === 'User' ? this.userJson(row) : this.groupJson(row, { members })));
    return this.send(res, 200, { schemas: [LIST], totalResults: page.total, startIndex, itemsPerPage: resources.length, Resources: resources });
  }

  read(res, url, org, kind, id) {
    const row = kind === 'User' ? this.provisioning.userRow(org.org, id) : this.provisioning.groupRow(org.org, id);
    if (!row) return this.error(res, 404, 'resource not found');
    return this.send(res, 200, kind === 'User' ? this.userJson(row) : this.groupJson(row, { members: !this.withoutMembers(url) }));
  }

  async create(req, res, org, kind) {
    const input = await this.body(req);
    const row = kind === 'User'
      ? this.provisioning.createUser(org, normalizeUser(input))
      : this.provisioning.createGroup(org, this.groupInput(normalizeGroup(input)));
    const body = kind === 'User' ? this.userJson(row) : this.groupJson(row);
    return this.send(res, 201, body, { location: body.meta.location, etag: body.meta.version });
  }

  groupInput(group) {
    return { displayName: group.displayName, externalId: group.externalId ?? null, members: group.members.map(member => member.value) };
  }

  async replace(req, res, org, kind, id) {
    const input = await this.body(req);
    if (input.id !== undefined && input.id !== id) throw mutability('id cannot change');
    if (kind === 'User') {
      if (!this.provisioning.userRow(org.org, id)) return this.error(res, 404, 'resource not found');
      return this.send(res, 200, this.userJson(this.provisioning.replaceUser(org, id, normalizeUser(input))));
    }
    if (!this.provisioning.groupRow(org.org, id)) return this.error(res, 404, 'resource not found');
    return this.send(res, 200, this.groupJson(this.provisioning.replaceGroup(org, id, this.groupInput(normalizeGroup(input)))));
  }

  async patch(req, res, org, kind, id) {
    const input = await this.body(req);
    if (kind === 'User') {
      const row = this.provisioning.userRow(org.org, id);
      if (!row) return this.error(res, 404, 'resource not found');
      const current = { ...JSON.parse(row.resource), userName: row.user_name, active: row.active === 1, ...(row.external_id ? { externalId: row.external_id } : {}) };
      const next = normalizeUser(applyPatch(current, input, 'User', id));
      return this.send(res, 200, this.userJson(this.provisioning.replaceUser(org, id, next)));
    }
    const row = this.provisioning.groupRow(org.org, id);
    if (!row) return this.error(res, 404, 'resource not found');
    const current = { displayName: row.display_name, ...(row.external_id ? { externalId: row.external_id } : {}), members: this.provisioning.members(id).map(member => ({ value: member.id })) };
    const next = normalizeGroup(applyPatch(current, input, 'Group', id));
    this.provisioning.replaceGroup(org, id, this.groupInput(next));
    // Okta and Entra both accept 204 for a group PATCH, and it avoids sending back a large member list.
    return this.send(res, 204, null);
  }

  serviceProviderConfig() {
    return {
      schemas: [SPC],
      patch: { supported: true }, bulk: { supported: false, maxOperations: 0, maxPayloadSize: 0 },
      filter: { supported: true, maxResults: MAX_PAGE }, changePassword: { supported: false },
      sort: { supported: false }, etag: { supported: false },
      authenticationSchemes: [{ type: 'oauthbearertoken', name: 'OAuth Bearer Token', description: 'A per-organization token made with `node cli.js scim token create`.', primary: true }],
      meta: { resourceType: 'ServiceProviderConfig', location: `${this.base}/ServiceProviderConfig` },
    };
  }

  resourceTypes(res, id) {
    const types = [
      { schemas: [RESOURCE_TYPE], id: 'User', name: 'User', endpoint: '/Users', description: 'A person', schema: CORE_USER,
        schemaExtensions: [{ schema: ENTERPRISE, required: false }], meta: { resourceType: 'ResourceType', location: `${this.base}/ResourceTypes/User` } },
      { schemas: [RESOURCE_TYPE], id: 'Group', name: 'Group', endpoint: '/Groups', description: 'A group of people', schema: CORE_GROUP,
        meta: { resourceType: 'ResourceType', location: `${this.base}/ResourceTypes/Group` } },
    ];
    if (id) {
      const found = types.find(type => type.id === id);
      return found ? this.send(res, 200, found) : this.error(res, 404, 'resource not found');
    }
    return this.send(res, 200, { schemas: [LIST], totalResults: types.length, startIndex: 1, itemsPerPage: types.length, Resources: types });
  }

  schemas(res, id) {
    const all = schemaDefinitions(this.base);
    if (id) {
      const found = all.find(schema => schema.id === id);
      return found ? this.send(res, 200, found) : this.error(res, 404, 'resource not found');
    }
    return this.send(res, 200, { schemas: [LIST], totalResults: all.length, startIndex: 1, itemsPerPage: all.length, Resources: all });
  }
}

function attribute(name, { type = 'string', multiValued = false, required = false, caseExact = false, mutability: mutable = 'readWrite', returned = 'default', uniqueness = 'none', subAttributes } = {}) {
  return { name, type, multiValued, description: name, required, caseExact, mutability: mutable, returned, uniqueness, ...(subAttributes ? { subAttributes } : {}) };
}
const plain = subs => subs.map(sub => attribute(sub, sub === 'primary' ? { type: 'boolean' } : {}));

function schemaDefinitions(base) {
  const meta = id => ({ resourceType: 'Schema', location: `${base}/Schemas/${id}` });
  return [
    { schemas: [SCHEMA], id: CORE_USER, name: 'User', description: 'User account', meta: meta(CORE_USER), attributes: [
      attribute('userName', { required: true, uniqueness: 'server' }),
      attribute('name', { type: 'complex', subAttributes: plain(NAME_SUBS) }),
      ...STRINGS.map(name => attribute(name, name === 'profileUrl' ? { type: 'reference' } : {})),
      attribute('active', { type: 'boolean' }),
      ...Object.entries(MULTI).map(([name, subs]) => attribute(name, { type: 'complex', multiValued: true, subAttributes: plain(subs) })),
      attribute('groups', { type: 'complex', multiValued: true, mutability: 'readOnly', subAttributes: plain(['value', 'display', 'type']) }),
    ] },
    { schemas: [SCHEMA], id: ENTERPRISE, name: 'EnterpriseUser', description: 'Enterprise user', meta: meta(ENTERPRISE), attributes: [
      ...ENTERPRISE_STRINGS.map(name => attribute(name)),
      attribute('manager', { type: 'complex', subAttributes: plain(['value', 'displayName']) }),
    ] },
    { schemas: [SCHEMA], id: CORE_GROUP, name: 'Group', description: 'Group', meta: meta(CORE_GROUP), attributes: [
      attribute('displayName', { required: true, uniqueness: 'server' }),
      attribute('members', { type: 'complex', multiValued: true, subAttributes: plain(['value', 'display', 'type']) }),
    ] },
  ];
}
