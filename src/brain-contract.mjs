import { usageError } from './errors.mjs';

// Portable brain.md categories. The contract test compares this list with the
// installed reference implementation to catch future taxonomy drift.
export const PAGE_CATEGORIES = ['project', 'concept', 'decision', 'person', 'organization', 'reference'];
export const ROOT_BODY_DESCRIPTION = 'Complete root Markdown through stdin. New roots and roots already containing an H1 must start with an authored # Title (1–200 characters), followed by meaningful content. Only a local legacy root whose stored body has no H1 may reuse its stored title on its next write. Do not JSON-escape the body.';

const normalized = body => body.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n').trim();
const headingTitle = body => normalized(body).split('\n', 1)[0].match(/^#\s+(.+?)\s*$/)?.[1]?.trim();

// Match brain.md's Root contract, including its one-time pre-H1 migration.
// This is input validation, not a serializer: brain.md/Cloud still own storage.
export function rootBodyForWrite(body, legacyRoot) {
  let value = normalized(body);
  let title = headingTitle(value);
  if (!title && legacyRoot && !headingTitle(legacyRoot.body || '')) {
    const legacyTitle = String(legacyRoot.frontmatter?.title || '').trim();
    if (legacyTitle) { title = legacyTitle; value = `# ${title}\n\n${value}`; }
  }
  if (!title) throw usageError('Root body must start with an authored Markdown H1: # Title.');
  if (title.length > 200) throw usageError('Root title must contain 1 to 200 characters.');
  // Same meaningful-content rule as brain.md's cmdUpdateRoot: headings,
  // comments, fences and separator-only scaffolds do not populate a Root slot.
  const remainder = value.split('\n').slice(1).join('\n').replace(/<!--[\s\S]*?-->/g, '');
  const meaningful = remainder.split('\n').some(line => {
    if (/^\s{0,3}#{1,6}\s+/.test(line) || /^\s*```/.test(line)) return false;
    const visible = line.replace(/^\s*(?:[-*+]|\d+[.)])\s+/, '').trim();
    return Boolean(visible) && !/^(?:[-*_]\s*){3,}$/.test(visible);
  });
  if (!meaningful) throw usageError('Root body must contain meaningful content after its title.');
  return value;
}
