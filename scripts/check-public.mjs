// Publication guard. Fails if the tree (or its git history) contains secrets,
// private paths, personal emails, backup files, or any term on the denylist.
// The denylist is stored as salted hashes (denylist.json) so this repo never
// publishes the names it blocks. Add terms with scripts/denylist-add.mjs.
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join, relative } from 'node:path';
import { homedir } from 'node:os';
import { pathToFileURL } from 'node:url';

const sha = (s) => createHash('sha256').update(s).digest('hex');
export const normalize = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim();

export function termHash(salt, term) {
  return sha(`${salt}:${normalize(term).replace(/ /g, '')}`);
}

// Every 1 to 3 word window, joined without spaces, so "blue sky", "BlueSky"
// and "BLUE_SKY" all hash the same way.
export function windows(text) {
  const out = new Set();
  const words = normalize(text).split(' ').filter(Boolean);
  for (let i = 0; i < words.length; i++) {
    let joined = '';
    for (let n = 0; n < 3 && i + n < words.length; n++) { joined += words[i + n]; out.add(joined); }
  }
  return out;
}

const SECRET_RULES = [
  ['openai-style-key', /\bsk-(?:proj-)?[A-Za-z0-9_-]{24,}/],
  ['google-api-key', /\bAIza[0-9A-Za-z_-]{30,}/],
  ['github-token', /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ['aws-access-key', /\bAKIA[0-9A-Z]{16}\b/],
  ['private-key', /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ['slack-token', /\bxox[abprs]-[A-Za-z0-9-]{20,}/],
  ['bearer-token', /\bBearer\s+[A-Za-z0-9._~+/-]{32,}/],
  ['private-path', /\/home\/[a-z][a-z0-9_-]*\//],
  ['private-network-host', /\b[a-z0-9-]+\.ts\.net\b/],
  ['claude-session-link', /claude\.ai\/code\/session_/],
];
const EMAIL = /\b[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})\b/g;
const SAFE_EMAIL_DOMAINS = new Set(['example.com', 'example.org', 'example.net', 'example.test', 'example.invalid', 'users.noreply.github.com', 'github.com', 'anthropic.com', 'openai.com']);
// RFC 2606 reserved names can never belong to anyone: any domain under .test, .invalid, .example or .localhost.
const RESERVED_TLD = /\.(test|invalid|example|localhost)$/i;
const safeEmailDomain = (d) => SAFE_EMAIL_DOMAINS.has(d.toLowerCase()) || RESERVED_TLD.test(d);

// Exact values that look like secrets or personal emails but are known to be safe to publish: synthetic fixtures the
// privacy screen has to catch. Stored as hashes so this file doesn't repeat them. An allowed value passes only as that exact string; any other value of the same shape still fails.
export const allowHash = (value) => sha(`sss-public-allow:${value}`);
const ALLOWED = new Map([
  ['67df2820d13c8d450a64ea736d89d0bb0b30b231baf7ef6c5dcdb7c6add7ab9c', "GitHub's own documented example token, in the privacy-screen eval set"],
  ['beb890edbf38780104b6a1b1bede261d7811e34fa128a0b53384506207fb3483', "AWS's own documented example key, in the privacy-screen tests and eval set"],
  ['904f6f6376470c9038380a3ecd541ee67c30910fca8c605a62d0374549b39598', "a made-up bearer token in the privacy-screen eval set"],
  ['6f3761cba2d7b794b90d66075c760d4dd9e131a5c3847fb8049764f8b3f30577', "made-up address the privacy screen must catch (tests)"],
  ['bd5a1ce8a72b3da69b1a5c9c025852712f1fd6b9154132a055ee8080cef17d7c', "made-up address the privacy screen must catch (tests)"],
  ['8c75cefee2ec56c6fc4e5f8a85315062ae9f41c97d14cffe900ae4efee268b87', "made-up address in the privacy-screen eval set"],
  ['1e31a1e014966be014b3a6461080a900eadf3fed9d9d04aed57d06ffa1775785', "made-up address in the privacy-screen eval set"],
  ['e50939fe56b40ad551482cddf4c3ffceea705bd140119f7b7c5cdc221c9300a9', "made-up address in the privacy-screen eval set"],
]);
const allowed = (value) => ALLOWED.has(allowHash(value));
const FORBIDDEN_FILE = /(^|\/)(\.env(\..*)?|.*\.bak(-.*)?|.*\.pem|.*\.key|\.claude\/.*)$/;

// The denylist is private: it lives on the maintainer's machine, never in this repo.
// Set SSS_DENYLIST to its path, or put it at ~/.config/sss/denylist.json.
export const denylistPath = () => process.env.SSS_DENYLIST || join(homedir(), '.config', 'sss', 'denylist.json');

export function loadDenylist(path = denylistPath()) {
  if (!existsSync(path)) return { salt: '', hashes: new Set() };
  const j = JSON.parse(readFileSync(path, 'utf8'));
  return { salt: j.salt, hashes: new Set(j.hashes) };
}

export function scanText(name, text, denylist) {
  const findings = [];
  if (FORBIDDEN_FILE.test(name) && !/\.env\.example$/.test(name)) findings.push({ rule: 'forbidden-file', name });
  for (const [rule, re] of SECRET_RULES) {
    const all = new RegExp(re.source, re.flags.includes('g') ? re.flags : re.flags + 'g');
    for (const m of text.matchAll(all)) if (!allowed(m[0])) { findings.push({ rule, name }); break; }
  }
  for (const m of text.matchAll(EMAIL)) {
    if (!safeEmailDomain(m[1]) && !allowed(m[0].toLowerCase())) { findings.push({ rule: 'personal-email', name }); break; }
  }
  if (denylist.hashes.size) {
    for (const w of windows(text + ' ' + name)) {
      if (denylist.hashes.has(sha(`${denylist.salt}:${w}`))) { findings.push({ rule: 'denylist', name }); break; }
    }
  }
  return findings;
}

function trackedFiles(root) {
  try {
    return execFileSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'utf8' }).split('\0').filter(Boolean);
  } catch {
    const out = [];
    const walk = (d) => { for (const e of readdirSync(d)) { if (e === '.git' || e === 'node_modules') continue; const p = join(d, e); statSync(p).isDirectory() ? walk(p) : out.push(relative(root, p)); } };
    walk(root); return out;
  }
}

export function scanTree(root, denylist) {
  const findings = [];
  for (const f of trackedFiles(root)) {
    if (f === 'scripts/check-public.mjs') continue;
    let buf; try { buf = readFileSync(join(root, f)); } catch { continue; }
    if (buf.includes(0)) { findings.push(...scanText(f, '', denylist)); continue; }
    findings.push(...scanText(f, buf.toString('utf8'), denylist));
  }
  return findings;
}

// GitHub builds a temporary merge commit for every pull request ("Merge <sha> into <sha>"),
// committed by GitHub and authored by whoever opened the PR, with that account's email. It
// exists only in the checkout CI makes for the PR and never lands in the repository. Skip
// exactly that shape, so a PR opened from a personal account doesn't fail this check. A
// commit that merely looks similar but isn't committed by GitHub is still scanned.
const COMMIT_MARK = '@@sss-commit@@';
const GITHUB_PR_MERGE = /^Merge [0-9a-f]{40} into [0-9a-f]{40}$/;
export function dropGithubPrMerge(log) {
  return log.split(COMMIT_MARK + '\n').filter((chunk) => {
    const [, , , committerEmail, subject] = chunk.split('\n');
    return !(committerEmail === 'noreply@github.com' && GITHUB_PR_MERGE.test(subject ?? ''));
  }).join('');
}

// Commit author or committer addresses already published in this repo's history (one squash merge, #30, Nov 30).
// They pass only in a commit's author/committer field, never in file contents or messages.
const HISTORY_AUTHORS = new Set(['cf4da0356d55f20851b807059bdf57c1876cc5a01536416189eae05b6f97e832']);
export function dropKnownAuthors(log) {
  return log.split(COMMIT_MARK + '\n').map((chunk) => {
    const lines = chunk.split('\n');
    for (const i of [2, 3]) if (lines[i] && HISTORY_AUTHORS.has(allowHash(lines[i].toLowerCase()))) lines[i] = 'known-author';
    return lines.join('\n');
  }).join(COMMIT_MARK + '\n');
}

export function scanHistory(root, denylist) {
  let log;
  try { log = execFileSync('git', ['-C', root, 'log', '--all', '-p', `--format=${COMMIT_MARK}%n%H%n%an%n%ae%n%ce%n%s%n%b`], { encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 }); } catch { return []; }
  return scanText('git-history', dropGithubPrMerge(dropKnownAuthors(log)), denylist);
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const root = new URL('..', import.meta.url).pathname;
  const dl = loadDenylist();
  const findings = [...scanTree(root, dl), ...scanHistory(root, dl)];
  if (findings.length) {
    for (const f of findings) console.error(`FAIL ${f.rule}: ${f.name}`);
    process.exit(1);
  }
  console.log(`PASS: tree and history checked (${dl.hashes.size ? `${dl.hashes.size} private denylisted terms` : 'no private denylist configured'}, secret formats, private paths, personal emails, backup files).`);
}
