import { chmodSync, closeSync, existsSync, fchmodSync, lstatSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { Store } from './store.js';
import { userVersion } from './migrations.js';
import { setKill } from '../worker/control.js';

// A backup is a VACUUM INTO snapshot: one read transaction, so writers that keep appending
// cannot tear the copy. The copy is verified before it is named a backup, and a manifest
// records what was verified so a restore can check the bytes before it opens them.
const FORMAT = 'sss-backup-v1';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const manifestPath = file => `${file}.manifest.json`;
const remove = file => { for (const path of [file, `${file}-wal`, `${file}-shm`]) rmSync(path, { force: true }); };

function requireNoSidecars(file, label) {
  for (const suffix of ['-wal', '-shm']) {
    if (lstatSync(`${file}${suffix}`, { throwIfNoEntry: false })) throw new Error(`${label} has a stray ${suffix} file; move it aside first`);
  }
}

// Encrypted backups: AES-256-GCM with a 32-byte key kept in a key file the operator stores apart
// from the backup. The key is never written into the backup or its manifest.
const MAGIC = Buffer.from('SSS-BACKUP-AES256GCM-1\n');
const NONCE_BYTES = 12;
const TAG_BYTES = 16;

function backupKey(keyFile, { create }) {
  if (create && !existsSync(keyFile)) writeFileSync(keyFile, randomBytes(32), { mode: 0o600, flag: 'wx' });
  const key = readFileSync(keyFile);
  if (key.length !== 32) throw new Error('backup key file must hold exactly 32 bytes');
  return key;
}

function sealBackup(plain, key) {
  const nonce = randomBytes(NONCE_BYTES);
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, nonce, cipher.getAuthTag(), body]);
}

function openBackup(sealed, keyFile) {
  const head = MAGIC.length + NONCE_BYTES + TAG_BYTES;
  if (sealed.length < head || !sealed.subarray(0, MAGIC.length).equals(MAGIC)) throw new Error('encrypted backup is malformed');
  const key = backupKey(keyFile, { create: false });
  const decipher = createDecipheriv('aes-256-gcm', key, sealed.subarray(MAGIC.length, MAGIC.length + NONCE_BYTES));
  decipher.setAuthTag(sealed.subarray(MAGIC.length + NONCE_BYTES, head));
  try {
    return Buffer.concat([decipher.update(sealed.subarray(head)), decipher.final()]);
  } catch {
    throw new Error('backup key does not open this backup');
  }
}

function integrityOf(store) {
  return store.db.prepare('PRAGMA integrity_check').get().integrity_check;
}

function snapshot(store, target) {
  store.db.prepare('VACUUM INTO ?').run(target);
}

// Opens the copy through Store so the same chain, cache and state checks run as `verify`.
function verifyCopy(file) {
  const store = new Store(file);
  try {
    const integrity = integrityOf(store);
    const rows = store.verifyAll();
    const bad = rows.filter(row => !row.ok);
    if (integrity !== 'ok' || bad.length) {
      throw new Error(`copy failed verification: integrity ${integrity}, ${bad.length} item(s) not ok`);
    }
    return {
      events: Number(store.db.prepare('SELECT count(*) AS n FROM events').get().n),
      items: rows.length,
      schema_version: userVersion(store.db),
    };
  } finally {
    store.close();
  }
}

// With keyFile, the plaintext snapshot is staged in a private temporary directory beside the target, sealed into the target, and
// the staging files are removed. Without it, the snapshot is the target, as before.
export function writeBackup(store, target, { keyFile = null } = {}) {
  if (existsSync(target) || existsSync(manifestPath(target))) throw new Error('backup target exists');
  requireNoSidecars(target, 'backup target');
  const key = keyFile ? backupKey(keyFile, { create: true }) : null;
  // An encrypted backup stages its plaintext in a fresh private directory (mode 0700, made by
  // mkdtemp next to the target), so no other path is checked by name and nothing outside it is touched.
  let stagingDir = null;
  let staging = target;
  const latch = {
    database: store.db.prepare('SELECT killed FROM worker_control WHERE id=1').get().killed === 1,
    file: Boolean(store.killFile && existsSync(store.killFile)),
  };
  closeSync(openSync(target, 'wx', 0o600));
  try {
    if (keyFile) {
      stagingDir = mkdtempSync(join(dirname(target), '.sss-backup-'));
      staging = join(stagingDir, 'plain.sqlite');
    }
    snapshot(store, staging);
    const counts = verifyCopy(staging);
    const bytes = readFileSync(staging);
    if (keyFile) writeFileSync(target, sealBackup(bytes, key), { mode: 0o600 });
    chmodSync(target, 0o600);
    const manifest = {
      format: FORMAT, created_at: new Date().toISOString(), sha256: sha(bytes), bytes: bytes.length,
      events: counts.events, items: counts.items, schema_version: counts.schema_version, latch,
      ...(keyFile ? { encrypted: true } : {}),
    };
    writeFileSync(manifestPath(target), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
    return manifest;
  } catch (error) {
    remove(target);
    throw error;
  } finally {
    if (stagingDir) rmSync(stagingDir, { recursive: true, force: true });
  }
}

export function restoreBackup(source, file, { keyFile = null } = {}) {
  if (!existsSync(source)) throw new Error('backup missing');
  // Claim the target exclusively before anything else, so there's no gap between checking the
  // name and creating it. Until the restore succeeds, a failure removes only this file.
  let fd;
  try { fd = openSync(file, 'wx', 0o600); } catch (error) {
    if (error.code === 'EEXIST') throw new Error('restore target already exists');
    throw error;
  }
  let manifest, bytes;
  try {
    requireNoSidecars(file, 'restore target');
    if (!existsSync(manifestPath(source))) throw new Error('backup manifest missing; refusing to restore an unverified backup');
    try { manifest = JSON.parse(readFileSync(manifestPath(source), 'utf8')); } catch { throw new Error('backup manifest is unreadable'); }
    const raw = readFileSync(source);
    if (manifest.encrypted && !keyFile) throw new Error('encrypted backup needs --key-file; refusing to restore');
    bytes = manifest.encrypted ? openBackup(raw, keyFile) : raw;
    if (manifest.format !== FORMAT || manifest.sha256 !== sha(bytes) || manifest.bytes !== bytes.length) {
      throw new Error('backup manifest mismatch; refusing to restore');
    }
  } catch (error) {
    closeSync(fd);
    rmSync(file, { force: true });
    throw error;
  }
  // Restore the very bytes we verified. Opening the source path again could
  // copy a replacement file after the checksum check.
  let store = null;
  try {
    try { writeFileSync(fd, bytes); fchmodSync(fd, 0o600); }
    finally { closeSync(fd); }
    store = new Store(file);
    const integrity = integrityOf(store);
    const rows = store.verifyAll();
    if (integrity !== 'ok' || rows.some(row => !row.ok)) throw new Error('restored copy failed verification');
    const events = Number(store.db.prepare('SELECT count(*) AS n FROM events').get().n);
    if (events !== manifest.events) throw new Error('restored event count does not match the manifest');
    // A restored copy starts stopped. An operator clears the stop only after checking the restore.
    const stop = setKill(store, true);
    const stopped = store.db.prepare('SELECT killed FROM worker_control WHERE id=1').get()?.killed;
    if (!stop.database.ok || stopped !== 1) throw new Error('restored copy could not be put into a stopped state');
  } catch (error) {
    if (store) store.close();
    remove(file);
    throw error;
  }
  store.close();
  return manifest;
}

// A drill always restores to an operator-provided empty scratch path. It never
// opens, replaces, or changes the live database.
export function verifyBackup(source, scratch, { keyFile = null } = {}) {
  const manifest = restoreBackup(source, scratch, { keyFile });
  remove(scratch);
  return { ok: true, manifest };
}
