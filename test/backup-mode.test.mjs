import test from 'node:test';
import assert from 'node:assert/strict';
import fs, { existsSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Store } from '../core/store.js';
import { restoreBackup, verifyBackup, writeBackup } from '../core/backup.js';

const mode = path => statSync(path).mode & 0o777;

test('a backup, its manifest and its key are owner-only even under a permissive umask', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sss-backup-mode-'));
  const store = new Store(join(dir, 'db.sqlite')); t.after(() => store.close());
  store.registerPerson('nick');
  const previous = process.umask(0);
  try {
    const plain = join(dir, 'plain.sqlite');
    writeBackup(store, plain);
    assert.equal(mode(plain).toString(8), '600', 'the plain backup');
    assert.equal(mode(`${plain}.manifest.json`).toString(8), '600', 'its manifest');
    const sealed = join(dir, 'sealed.sqlite'), keyFile = join(dir, 'backup.key');
    writeBackup(store, sealed, { keyFile });
    assert.equal(mode(sealed).toString(8), '600', 'the encrypted backup');
    assert.equal(mode(`${sealed}.manifest.json`).toString(8), '600', 'its manifest');
    assert.equal(mode(keyFile).toString(8), '600', 'the key file');
  } finally {
    process.umask(previous);
  }
});

test('verification refuses occupied scratch paths without removing existing files', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sss-backup-scratch-'));
  const store = new Store(join(dir, 'db.sqlite')); t.after(() => store.close());
  const source = join(dir, 'backup.sqlite'), existing = join(dir, 'existing.sqlite');
  const scratch = join(dir, 'scratch.sqlite');
  writeBackup(store, source);
  const backupBytes = readFileSync(source);
  assert.throws(() => verifyBackup(source, source), /restore target already exists/);
  assert.deepEqual(readFileSync(source), backupBytes);

  writeFileSync(existing, 'Fictional pre-existing database');
  writeFileSync(`${existing}-wal`, 'Fictional sidecar');
  assert.throws(() => verifyBackup(source, existing), /restore target already exists/);
  assert.equal(readFileSync(existing, 'utf8'), 'Fictional pre-existing database');
  assert.equal(readFileSync(`${existing}-wal`, 'utf8'), 'Fictional sidecar');
  symlinkSync('missing-fictional-sidecar', `${scratch}-shm`);
  assert.throws(() => verifyBackup(source, scratch), /stray -shm/);
  assert.equal(readlinkSync(`${scratch}-shm`), 'missing-fictional-sidecar');
  assert.equal(existsSync(scratch), false, 'a refused restore leaves no target file behind');

  const empty = join(dir, 'temporary.sqlite');
  assert.equal(verifyBackup(source, empty).ok, true);
  assert.equal(existsSync(empty), false);
});

test('restore writes the verified bytes even if the source path changes after reading', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sss-verified-restore-'));
  const store = new Store(join(dir, 'db.sqlite')); t.after(() => store.close());
  const source = join(dir, 'backup.sqlite'), replacement = join(dir, 'other.sqlite');
  const target = join(dir, 'restored.sqlite');
  store.registerPerson('fictional-original');
  writeBackup(store, source);
  store.registerPerson('fictional-later');
  writeBackup(store, replacement);
  const replacementBytes = readFileSync(replacement);
  const originalRead = fs.readFileSync;
  fs.readFileSync = (path, ...args) => {
    const bytes = originalRead(path, ...args);
    if (path === source) writeFileSync(source, replacementBytes);
    return bytes;
  };
  syncBuiltinESMExports();
  try { restoreBackup(source, target); }
  finally { fs.readFileSync = originalRead; syncBuiltinESMExports(); }
  const restored = new Store(target); t.after(() => restored.close());
  assert.ok(restored.db.prepare('SELECT id FROM actors WHERE id=?').get('fictional-original'));
  assert.equal(restored.db.prepare('SELECT id FROM actors WHERE id=?').get('fictional-later'), undefined);
});

test('an encrypted backup leaves a file at the old staging path intact', t => {
  // Staging used to be `${target}.plain`; it now lives in a private mkdtemp directory, so a file there is never touched.
  const dir = mkdtempSync(join(tmpdir(), 'sss-backup-staging-'));
  const store = new Store(join(dir, 'db.sqlite')); t.after(() => store.close());
  const target = join(dir, 'encrypted.sqlite');
  writeFileSync(`${target}.plain`, 'Fictional staging file already here');
  assert.equal(writeBackup(store, target, { keyFile: join(dir, 'backup.key') }).encrypted, true);
  assert.equal(readFileSync(`${target}.plain`, 'utf8'), 'Fictional staging file already here');
  assert.equal(existsSync(`${target}.manifest.json`), true);
});

test('restore refuses a copy whose database stop latch cannot be written', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sss-backup-stop-'));
  const store = new Store(join(dir, 'db.sqlite')); t.after(() => store.close());
  store.db.exec(`CREATE TRIGGER fixture_refuse_stop BEFORE UPDATE ON worker_control
    BEGIN SELECT RAISE(ABORT, 'Synthetic stop-latch write failure'); END`);
  const source = join(dir, 'backup.sqlite'), target = join(dir, 'restored.sqlite');
  writeBackup(store, source);
  assert.throws(() => restoreBackup(source, target), /could not be put into a stopped state/);
  assert.equal(existsSync(target), false);
  assert.equal(existsSync(source), true);
});

test('an encrypted backup stages privately: a stray file beside the target is left alone and nothing is left behind', t => {
  const dir = mkdtempSync(join(tmpdir(), 'sss-backup-staging-'));
  const store = new Store(join(dir, 'db.sqlite')); t.after(() => store.close());
  const target = join(dir, 'sealed.sqlite'), keyFile = join(dir, 'backup.key');
  writeFileSync(`${target}.plain-wal`, 'Fictional stray sidecar');
  const before = new Set(readdirSync(dir));
  const manifest = writeBackup(store, target, { keyFile });
  assert.equal(manifest.encrypted, true);
  assert.equal(readFileSync(`${target}.plain-wal`, 'utf8'), 'Fictional stray sidecar');
  const added = readdirSync(dir).filter(name => !before.has(name)).sort();
  assert.deepEqual(added, ['backup.key', 'sealed.sqlite', 'sealed.sqlite.manifest.json'], 'only the key, the backup and its manifest are new');
  const scratch = join(dir, 'restored.sqlite');
  assert.equal(verifyBackup(target, scratch, { keyFile }).ok, true);
});
