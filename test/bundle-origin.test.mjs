import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { createHash, randomBytes } from 'node:crypto';
import { Store } from '../core/store.js';
import { createBundleServer, bundleUrl } from '../app/bundle-origin.js';
import { serveSettings } from '../cli.js';
import { fixture } from './helpers/gateway-fixture.mjs';
import { Worker } from '../worker/runner.js';

const hash = value => createHash('sha256').update(value).digest('hex');
function artifact(files) {
  const entries = Object.entries(files).map(([path, text]) => ({ path, bytes: Buffer.byteLength(text), sha256: hash(text) }));
  return JSON.stringify({ sss_bundle: 1, manifest: { version: 1, files: entries }, files: Object.fromEntries(Object.entries(files).map(([path, text]) => [path, Buffer.from(text).toString('base64')])) });
}
class Response { constructor() { this.headers = {}; this.status = 200; this.body = Buffer.alloc(0); } writeHead(status, headers = {}) { this.status = status; Object.assign(this.headers, headers); } end(data = '') { this.body = Buffer.concat([this.body, Buffer.isBuffer(data) ? data : Buffer.from(data)]); } }
async function call(server, method, host, path) { const req = Readable.from([]); req.method = method; req.url = path; req.headers = { host }; const res = new Response(); server.emit('request', req, res); return res; }

function readyBundle() {
  const f = fixture(); const bytes = artifact({ 'index.html': '<!doctype html><link rel="stylesheet" href="style.css"><script src="app.js"></script><textarea id="note"></textarea>', 'style.css': 'textarea{color:rgb(1,2,3)}', 'app.js': 'localStorage.setItem("x","1")', 'readme.md': 'synthetic' });
  const artifactHash = f.store.putArtifact('item', bytes);
  f.store.append('item', { type: 'tried', actor: f.run.run_actor, approval: f.run.approval, spec_hash: f.run.spec_hash, iteration: 0, artifact_hash: artifactHash, model_output: true, at: new Date().toISOString() }, { idem: 'bundle' });
  return { ...f, artifactHash, bytes };
}

test('bundle origin authenticates host labels and serves only manifest files with strict headers', async () => {
  const f = readyBundle(); const secret = randomBytes(32); const server = createBundleServer({ store: f.store, secret, hostSuffix: 'localhost', appOrigin: 'http://127.0.0.1:8080' });
  try {
    const url = new URL(bundleUrl(secret, f.artifactHash, 'localhost', 9090));
    const ok = await call(server, 'GET', url.host, '/');
    assert.equal(ok.status, 200); assert.match(ok.body.toString(), /textarea/); assert.equal(ok.headers['content-type'], 'text/html; charset=utf-8');
    assert.equal(ok.headers['x-content-type-options'], 'nosniff'); assert.equal(ok.headers['cache-control'], 'no-store'); assert.equal(ok.headers['referrer-policy'], 'no-referrer');
    assert.equal(ok.headers['content-security-policy'], "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; font-src 'self'; connect-src 'none'; form-action 'none'; base-uri 'none'; frame-ancestors http://127.0.0.1:8080; sandbox allow-scripts allow-same-origin");
    assert.equal((await call(server, 'HEAD', url.host, '/style.css')).headers['content-type'], 'text/css; charset=utf-8');
    for (const [method, host, path] of [['POST', url.host, '/'], ['GET', 'wrong.localhost', '/'], ['GET', url.host, '/../index.html'], ['GET', url.host, '/%2e%2e/index.html'], ['GET', url.host, '/%5cindex.html'], ['GET', url.host, '/.hidden'], ['GET', url.host, '/missing.js']]) assert.equal((await call(server, method, host, path)).status, 404, `${method} ${host}${path}`);
  } finally { f.store.close(); }
});

test('artifact hash prefix lookup is read-only and refuses ambiguous or short prefixes', () => {
  const { store, artifactHash } = readyBundle(); try {
    assert.equal(store.artifactByHashPrefix(artifactHash.slice(0, 31)), null);
    assert.equal(store.artifactByHashPrefix(artifactHash.slice(0, 32)).hash, artifactHash);
    store.db.prepare('UPDATE bodies SET erased=1 WHERE hash=?').run(artifactHash);
    assert.equal(store.artifactByHashPrefix(artifactHash.slice(0, 32)), null, 'an erased artifact is no longer served');
  } finally { store.close(); }
});

test('serve rejects a bundle listener that could share the app origin', () => {
  assert.throws(() => serveSettings(['--origin', 'http://anything.localhost:9001', '--bundle-port', '9001']), /bundle origin could equal/);
  assert.equal(serveSettings(['--bundle-port', '9001']).bundleHostSuffix, 'localhost');
});

test('runner delivers a bundle artifact and retains model-output attribution', () => {
  const f = fixture(); const bytes = artifact({ 'index.html': '<!doctype html><p>synthetic</p>' });
  const adapter = { modelOutput: true, start() {}, stop() { return { state: 'stopped' }; }, status() { return { state: 'ready', html: '<p>fallback</p>', bundleArtifact: bytes }; } };
  try {
    new Worker(f.store, adapter).reconcile();
    const event = f.store.events('item').find(row => row.type === 'tried');
    assert.equal(event.model_output, true); assert.equal(f.store.artifact('item', event.artifact_hash), bytes);
  } finally { f.store.close(); }
});

test('a label with the right artifact prefix but a wrong signature is refused', async () => {
  const f = readyBundle(); const secret = randomBytes(32); const server = createBundleServer({ store: f.store, secret, hostSuffix: 'localhost', appOrigin: 'http://127.0.0.1:8080' });
  const good = new URL(bundleUrl(secret, f.artifactHash, 'localhost', 9090)).host;
  assert.equal((await call(server, 'GET', good, '/')).status, 200);
  const [label, ...rest] = good.split('.');
  const forged = `${label.slice(0, 32)}${label.slice(32).split('').reverse().join('')}.${rest.join('.')}`;
  assert.notEqual(forged, good);
  assert.equal((await call(server, 'GET', forged, '/')).status, 404, 'knowing the artifact prefix is not enough');
  const otherSecret = new URL(bundleUrl(randomBytes(32), f.artifactHash, 'localhost', 9090)).host;
  assert.equal((await call(server, 'GET', otherSecret, '/')).status, 404, 'a label minted with another secret is refused');
});

test('isolated origin serves a delivered static model try with the static sandbox policy', async () => {
  const f = fixture();
  const html = '<!doctype html><html><body><h1>Working try</h1></body></html>';
  const artifactHash = f.store.putArtifact('item', html);
  f.store.append('item', { type: 'tried', actor: f.run.run_actor, approval: f.run.approval, spec_hash: f.run.spec_hash, iteration: 0, artifact_hash: artifactHash, model_output: true, at: new Date().toISOString() }, { idem: 'static-try' });
  const secret = randomBytes(32);
  const server = createBundleServer({ store: f.store, secret, hostSuffix: 'localhost', appOrigin: 'http://127.0.0.1:8080' });
  try {
    const host = new URL(bundleUrl(secret, artifactHash, 'localhost', 9090)).host;
    const response = await call(server, 'GET', host, '/');
    assert.equal(response.status, 200);
    assert.equal(response.body.toString(), html);
    assert.equal(response.headers['content-security-policy'], "sandbox; default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; frame-ancestors http://127.0.0.1:8080");
    assert.equal((await call(server, 'GET', host, '/other.html')).status, 404);
  } finally { f.store.close(); }
});

test('public mode: a static try is served only at the fixed host and signed path, with strict headers and no cookies', async () => {
  const f = fixture();
  const html = '<!doctype html><html><body><h1>Working try</h1></body></html>';
  const artifactHash = f.store.putArtifact('item', html);
  f.store.append('item', { type: 'tried', actor: f.run.run_actor, approval: f.run.approval, spec_hash: f.run.spec_hash, iteration: 0, artifact_hash: artifactHash, model_output: true, at: new Date().toISOString() }, { idem: 'static-public' });
  const secret = randomBytes(32);
  const server = createBundleServer({ store: f.store, secret, hostSuffix: 'localhost', appOrigin: 'https://app-words.trycloudflare.com', publicUrl: 'https://bundle-words.trycloudflare.com' });
  try {
    const url = new URL(server.bundleUrl(artifactHash));
    assert.equal(url.origin, 'https://bundle-words.trycloudflare.com');
    assert.match(url.pathname, /^\/[a-f0-9]{48}\/$/);
    const ok = await call(server, 'GET', url.host, url.pathname);
    assert.equal(ok.status, 200); assert.equal(ok.body.toString(), html);
    assert.equal(ok.headers['x-content-type-options'], 'nosniff');
    assert.equal(ok.headers['cache-control'], 'no-store');
    assert.equal(ok.headers['set-cookie'], undefined);
    assert.equal(ok.headers['content-security-policy'], "sandbox; default-src 'none'; style-src 'unsafe-inline'; script-src 'none'; frame-ancestors https://app-words.trycloudflare.com");
    assert.equal((await call(server, 'HEAD', url.host, url.pathname)).status, 200);
    assert.equal((await call(server, 'GET', url.host, `${url.pathname}index.html`)).status, 200);
    const label = url.pathname.slice(1, 49);
    const wrong = `${label.slice(0, 32)}${'0'.repeat(16)}`;
    for (const [method, host, path] of [
      ['GET', 'app-words.trycloudflare.com', url.pathname], ['GET', 'other.trycloudflare.com', url.pathname], ['POST', url.host, url.pathname],
      ['GET', url.host, '/'], ['GET', url.host, `/${wrong}/`], ['GET', url.host, `${url.pathname}other.html`], ['GET', url.host, `${url.pathname}../index.html`], ['GET', url.host, `${url.pathname}%2e%2e/index.html`],
    ]) assert.equal((await call(server, method, host, path)).status, 404, `${method} ${host}${path}`);
  } finally { f.store.close(); }
});

test('public mode refuses a bundle origin equal to the app origin, plain http and a path', () => {
  const f = fixture();
  try {
    const base = { store: f.store, secret: randomBytes(32), hostSuffix: 'localhost', appOrigin: 'https://app-words.trycloudflare.com' };
    assert.throws(() => createBundleServer({ ...base, publicUrl: 'https://app-words.trycloudflare.com' }), /differ/);
    assert.throws(() => createBundleServer({ ...base, publicUrl: 'http://bundle-words.trycloudflare.com' }), /invalid/);
    assert.throws(() => createBundleServer({ ...base, publicUrl: 'https://bundle-words.trycloudflare.com/x' }), /invalid/);
  } finally { f.store.close(); }
});

test('serve settings accept --bundle-public-url only with --bundle-port, https, and a different origin', () => {
  const ok = serveSettings(['--origin', 'https://app-words.trycloudflare.com', '--trusted-proxy', '--host', '0.0.0.0', '--bundle-port', '8081', '--bundle-public-url', 'https://bundle-words.trycloudflare.com']);
  assert.equal(ok.bundlePublicUrl, 'https://bundle-words.trycloudflare.com');
  for (const extra of [['--bundle-public-url', 'https://bundle-words.trycloudflare.com'], ['--bundle-port', '8081', '--bundle-public-url', 'http://b.trycloudflare.com'], ['--bundle-port', '8081', '--bundle-public-url', 'https://app-words.trycloudflare.com']])
    assert.throws(() => serveSettings(['--origin', 'https://app-words.trycloudflare.com', '--trusted-proxy', '--host', '0.0.0.0', ...extra]), /refused/);
});

test('a stored page that no model-output tried event names is never served from the bundle origin', async () => {
  const f = fixture();
  const hashOnly = f.store.putArtifact('item', '<!doctype html><h1>Not a try</h1>');
  const handWritten = f.store.putArtifact('item', '<!doctype html><h1>Hand written try</h1>');
  f.store.append('item', { type: 'tried', actor: f.run.run_actor, approval: f.run.approval, spec_hash: f.run.spec_hash, iteration: 0, artifact_hash: handWritten, at: new Date().toISOString() }, { idem: 'hand' });
  const secret = randomBytes(32);
  const server = createBundleServer({ store: f.store, secret, hostSuffix: 'localhost', appOrigin: 'http://127.0.0.1:8080' });
  try {
    for (const h of [hashOnly, handWritten]) assert.equal((await call(server, 'GET', new URL(bundleUrl(secret, h, 'localhost', 9090)).host, '/')).status, 404);
  } finally { f.store.close(); }
});
