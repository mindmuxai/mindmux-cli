import { usageError } from './errors.mjs';
import { readFileSync } from 'node:fs';

// Resolve from the installed package, independent of the caller's project or login.
export function readSkill() {
  return readFileSync(new URL('../docs/agent/guide.md', import.meta.url), 'utf8');
}

// Derive topic views from the same shipped manual, so safety sections cannot
// drift between the portable --skill output and the shorter views.
const topics = {
  recall: ['1.', '2.'],
  write: ['1.', '3.', '4.', 'If a write'],
  review: ['1.', '4.', 'If useful'],
  recovery: ['1.', '4.', 'If a write'],
  setup: ['Requested setup'],
  uninstall: ['Requested uninstall'],
};

export function readGuide(topic) {
  const guide = readSkill();
  if (topic === undefined) return guide;
  if (!Object.hasOwn(topics, topic)) throw usageError('Choose a guide topic: ' + Object.keys(topics).join(', '));
  const sections = guide.split(/(?=^## )/m);
  return '# MindMux CLI — ' + topic + '\n\n' + topics[topic].map(prefix => {
    const section = sections.find(text => text.startsWith('## ' + prefix));
    if (!section) throw new Error('Incomplete installed guide. Check the CLI installation.');
    return section;
  }).join('');
}
