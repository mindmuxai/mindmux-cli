import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { readdirSync, statSync } from 'node:fs';
import { skillBundle } from '../src/skill-bundle.mjs';

const { contents, names, releases, revision, minCLI } = skillBundle();
const root = 'skills/mindmux-cli/';
const files = readdirSync(root, { recursive: true }).filter(n => statSync(root + n).isFile());
assert.deepEqual(files.sort(), [...names].sort(), 'Include every packaged Skill file');
const skill = contents['SKILL.md'];
assert.ok(skill.length <= 3072);
assert.match(skill.toString(), /^---\nname: mindmux-cli\ndescription: .+\n---\n/);
assert.deepEqual(Object.keys(releases), Array.from({ length: revision }, (_, i) => String(i + 1)));
for (const release of Object.values(releases)) {
  assert.ok(release['SKILL.md']);
  for (const hash of Object.values(release)) assert.match(hash, /^[a-f0-9]{64}$/);
}
const base = process.argv[2];
if (base) {
  const file = 'docs/agent/skill-manifest.json';
  const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });
  if (git('ls-tree', '--name-only', base, '--', file).trim()) {
    const old = JSON.parse(git('show', base + ':' + file));
    for (const [id, release] of Object.entries(old.releases))
      assert.deepEqual(releases[id], release, 'Preserve previous releases and increment revision');
    if (old.minCLI !== minCLI) assert.ok(revision > old.revision);
  }
}
