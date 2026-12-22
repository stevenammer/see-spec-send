#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const root = new URL('../', import.meta.url);
const projects = [
  '.',
  'ci',
  ...readdirSync(new URL('worker/', root), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => `worker/${entry.name}`)
    .sort(),
].filter((project) => existsSync(new URL(`${project}/package-lock.json`, root)));

function countVulnerabilities(result) {
  if (result.error || result.signal || !result.stdout) return undefined;
  try {
    const report = JSON.parse(result.stdout);
    const count = report?.metadata?.vulnerabilities?.total;
    if (report?.error || !Number.isSafeInteger(count) || count < 0) return undefined;
    if (count === 0 && result.status !== 0) return undefined;
    return count;
  } catch {
    return undefined;
  }
}

let findings = false;
let incomplete = projects.length === 0;
if (incomplete) console.error('Dependency audit inconclusive. No npm lockfiles were found.');

for (const project of projects) {
  const directory = fileURLToPath(new URL(`${project}/`, root));
  const result = spawnSync('npm', ['audit', '--prefix', directory, '--json'], { encoding: 'utf8', timeout: 60_000 });
  const total = countVulnerabilities(result);
  if (total === undefined) {
    console.error(`${project}: dependency audit inconclusive. npm did not return a successful vulnerability report.`);
    incomplete = true;
  } else if (total > 0) {
    console.error(`${project}: dependency audit found ${total} known vulnerabilities.`);
    findings = true;
  } else {
    console.log(`${project}: dependency audit found no known vulnerable pinned dependencies.`);
  }
}

process.exitCode = incomplete ? 2 : findings ? 1 : 0;
