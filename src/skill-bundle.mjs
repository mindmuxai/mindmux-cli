import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import semver from 'semver';
import { VERSION } from './version.mjs';

export const digest = value => createHash('sha256').update(value).digest('hex');
let cached;
export function skillBundle() {
  if (cached) return cached;
  const manifest = JSON.parse(readFileSync(new URL('../docs/agent/skill-manifest.json', import.meta.url)));
  const { revision, minCLI, releases } = manifest;
  const hashes = releases[revision];
  const names = Object.keys(hashes);
  const history = new Set(Object.values(releases).flatMap(files => Object.keys(files)));

  // Only package-declared paths may be managed, including retired references.
  if (manifest.schema !== 1 || !Number.isSafeInteger(revision) || revision < 1 ||
      !semver.valid(minCLI) || semver.lt(VERSION, minCLI) || !names.includes('SKILL.md') ||
      [...history].some(n => n !== 'SKILL.md' && !/^references\/[a-z0-9_-]+\.md$/.test(n)))
    throw new Error('Incompatible Skill manifest. Check the management CLI version.');
  const contents = Object.fromEntries(names.map(name => {
    const content = readFileSync(new URL('../skills/mindmux-cli/' + name, import.meta.url));
    if (digest(content) !== hashes[name]) throw new Error('Skill package checksum mismatch: ' + name);
    return [name, content];
  }));
  return cached = { manifest, names, history, hashes, revision, releases, minCLI, contents };
}
