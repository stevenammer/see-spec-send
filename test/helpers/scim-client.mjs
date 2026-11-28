// A scripted SCIM client and an in-process environment for the SCIM tests. No sockets, no network: requests go
// straight into the app's request handler, the way test/oidc-stepup.test.mjs drives it.
import { Readable } from 'node:stream';
import { Store } from '../../core/store.js';
import { Auth } from '../../app/auth.js';
import { FakeOidcProvider, OidcLogin } from '../../app/oidc.js';
import { createHandler } from '../../app/http.js';

export const ORIGIN = 'https://sss.example.test';
export const PATCH_OP = 'urn:ietf:params:scim:api:messages:2.0:PatchOp';
export const CORE_USER = 'urn:ietf:params:scim:schemas:core:2.0:User';
export const CORE_GROUP = 'urn:ietf:params:scim:schemas:core:2.0:Group';
export const ENTERPRISE = 'urn:ietf:params:scim:schemas:extension:enterprise:2.0:User';

class Res {
  constructor() { this.headers = {}; this.status = 200; this.text = ''; }
  setHeader(key, value) { this.headers[key.toLowerCase()] = value; }
  writeHead(status, headers = {}) { this.status = status; for (const [key, value] of Object.entries(headers)) this.headers[key.toLowerCase()] = value; }
  end(value = '') { this.text += value; }
  get json() { return this.text ? JSON.parse(this.text) : null; }
}

export async function request(handler, method, path, { headers = {}, body, raw, ip = '192.0.2.10' } = {}) {
  const payload = raw !== undefined ? Buffer.from(raw) : body === undefined ? null : Buffer.from(JSON.stringify(body));
  const req = Readable.from(payload ? [payload] : []);
  req.method = method; req.url = path; req.socket = { remoteAddress: ip };
  req.headers = { host: 'sss.example.test', ...(payload ? { 'content-type': 'application/scim+json' } : {}), ...headers };
  const res = new Res();
  await handler(req, res);
  return res;
}

// Wraps one organization's token. Every call is recorded so a test can show the sequence it replayed.
export class ScimClient {
  constructor(handler, token, { ip = '192.0.2.10' } = {}) { this.handler = handler; this.token = token; this.ip = ip; this.log = []; }
  async call(method, path, body, headers = {}) {
    const res = await request(this.handler, method, `/scim/v2${path}`, { body, ip: this.ip, headers: { authorization: `Bearer ${this.token}`, ...headers } });
    this.log.push(`${method} ${path} -> ${res.status}`);
    return res;
  }
  get(path) { return this.call('GET', path); }
  post(path, body) { return this.call('POST', path, body); }
  put(path, body) { return this.call('PUT', path, body); }
  patch(path, operations) { return this.call('PATCH', path, { schemas: [PATCH_OP], Operations: operations }); }
  delete(path) { return this.call('DELETE', path); }
}

export const filter = (attribute, value) => `filter=${encodeURIComponent(`${attribute} eq ${JSON.stringify(value)}`)}`;

// One store, one auth with a fake OIDC provider, one handler, and organizations configured the way the CLI does.
export function environment(t, { autoProvision = false } = {}) {
  const clock = { now: 1_800_000_000_000 };
  const issuer = 'https://idp.example.test';
  const provider = new FakeOidcProvider({ issuer, clock: () => clock.now });
  const store = new Store(); t.after(() => store.close());
  const config = { ...provider.configuration(`${ORIGIN}/api/oidc/callback`), autoProvision };
  const auth = new Auth(store, { clock: () => clock.now, oidc: new OidcLogin(config, { clock: () => clock.now }) });
  const handler = createHandler({ store, auth, secure: true, origin: ORIGIN, clock: () => clock.now });
  return { clock, issuer, provider, store, auth, handler, provisioning: auth.provisioning };
}

// Signs in through the same HTTP routes a browser uses and returns the session cookie.
export async function browserSignIn(env, subject, extra = {}) {
  const start = await request(env.handler, 'GET', '/api/oidc/start');
  const url = new URL(start.headers.location);
  const code = env.provider.issue({ codeChallenge: url.searchParams.get('code_challenge'), nonce: url.searchParams.get('nonce'), subject, extra });
  const binder = [].concat(start.headers['set-cookie']).map(cookie => cookie.split(';')[0]).join('; ');
  const back = await request(env.handler, 'GET', `/api/oidc/callback?state=${url.searchParams.get('state')}&code=${code}`, { headers: { cookie: binder } });
  const session = [].concat(back.headers['set-cookie'] || []).map(cookie => cookie.split(';')[0]).find(cookie => cookie.startsWith('__Host-sss='));
  return { status: back.status, cookie: session && session !== '__Host-sss=' ? session : null };
}

export async function me(env, cookie) {
  const res = await request(env.handler, 'GET', '/api/me', { headers: { cookie } });
  return res.status === 200 ? res.json : null;
}
