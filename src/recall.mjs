import { MEMORY_POLICY } from './agent-policy.mjs';
export { MEMORY_POLICY, PAGE_WRITING_POLICY, PAGE_UPDATE_POLICY, MEMORY_DELEGATION_POLICY } from './agent-policy.mjs';
import { optionalReads } from './read-resilience.mjs';
import { indexSnapshot, indexContext } from './brain-index.mjs';
const STOP_WORDS = new Set('the this that with from have what when where how please help implement change update project brain mindmux mmx can you for and are our use into then'.split(' '));
export function keywords(prompt) {
  const words = [...new Intl.Segmenter('zh', { granularity: 'word' }).segment(prompt.toLowerCase())]
    .filter(item => item.isWordLike).map(item => item.segment)
    .filter(word => word.length > 1 && !STOP_WORDS.has(word));
  return [...new Set(words)].sort((a, b) => b.length - a.length).slice(0, 6);
}
export function rankPages(pages, terms) {
  return pages.map(page => {
    const title = `${page.id} ${page.title} ${(page.tags || []).join(' ')}`.toLowerCase();
    const body = `${page.summary || ''} ${page.compiledTruth || ''}`.toLowerCase();
    return { page, score: terms.reduce((sum, term) => sum + (title.includes(term) ? 4 : 0) + (body.includes(term) ? 1 : 0), 0) };
  }).filter(item => item.score > 0).sort((a, b) => b.score - a.score).map(item => item.page);
}
export function truncateBytes(text, maxBytes = 8192) {
  if (Buffer.byteLength(text) <= maxBytes) return text;
  const notice = '\n[Truncated. Read the referenced Brain pages for full, current details.]';
  let result = '', bytes = 0;
  const limit = maxBytes - Buffer.byteLength(notice);
  for (const char of text) { const n = Buffer.byteLength(char); if (bytes + n > limit) break; result += char; bytes += n; }
  return result + notice;
}
export async function recall(brain, prompt = '', { includePolicy = true, maxBytes = 8192, showCoverage = false } = {}) {
  const warnings = [];
  const terms = keywords(prompt);
  const index = await indexSnapshot(brain);
  const pages = index.pages;
  let selected = rankPages(pages, terms);
  if (brain.search && terms.length) {
    const activeIds = new Set(pages.map(page => page.id));
    const matches = (await optionalReads(terms.slice(0, 3), term => brain.search(term), 'search', warnings))
      .map(hits => hits.filter(page => activeIds.has(page.id) && (!page.status || page.status === 'active')));
    const union = [...new Map([...selected, ...matches.flat()].map(page => [page.id, page])).values()];
    const ranked = rankPages(union, terms);
    // The server searched full text; a short summary need not contain its match.
    selected = [...new Map([...ranked, ...matches.flat()].map(page => [page.id, page])).values()];
  }
  const roots = index.rootPages.filter(page => ['background', 'architecture', 'stack'].includes(page.slug)).slice(0, 2);
  const docs = await optionalReads(selected.slice(0, 3), async page => {
    const result = await brain.read(page.id);
    return { id: page.id, title: page.title, version: result.version,
      body: result.page?.compiledTruth ?? result.compiledTruth ?? result.text ?? '' };
  }, 'pages', warnings);
  const rootDocs = await optionalReads(roots, async page => {
    const result = await brain.readRoot(page.slug);
    return { id: page.slug, body: result.rootPage?.body ?? result.body ?? result.text ?? '' };
  }, 'roots', warnings);
  const label = brain.target.kind === 'cloud' ? `Cloud ${brain.target.brainId}` : `Local ${brain.target.directory}`;
  const sections = [`MindMux Brain: ${label}`, ...(includePolicy ? [MEMORY_POLICY] : [])];
  if (warnings.length) sections.push('MindMux recall is partial: some optional reads failed or exceeded the time budget. Available current index/content follows. Missing content is unknown; read relevant Pages explicitly before decisions or updates.');
  const bytes = text => Buffer.byteLength(text);
  const remaining = () => maxBytes - bytes(sections.join('\n\n')) - 2;
  const indexHeader = `Active Brain index (${pages.length} pages; source: ${index.source || 'cloud-index'}):\n`
    + (showCoverage ? '' : 'Use brain read <id> for relevant pages; run brain index for the complete directory.\n');
  const pageIds = [], rootSlugs = [];
  const coverage = 'Selected bodies: ';
  const coverageIndex = sections.length;
  if (showCoverage) sections.push(coverage + 'budget-limited');
  let limited = false;
  // Reserve navigation space, then fairly divide the rest among exact matches.
  // No final blind truncation: selected bodies cannot be displaced by filler rows.
  const directoryReserve = bytes(indexHeader) + 350;
  const perDoc = Math.max(0, Math.floor((remaining() - directoryReserve) / Math.max(1, docs.length)) - 2);
  for (const doc of docs) {
    const heading = `Page [[${doc.id}]] (${String(doc.title).slice(0, 100)}; version ${doc.version}):\n`;
    if (bytes(heading) + 100 > perDoc) continue;
    const budget = Math.min(1400, perDoc - bytes(heading));
    limited ||= bytes(doc.body) > budget;
    sections.push(heading + truncateBytes(doc.body, budget));
    pageIds.push(doc.id);
  }
  const indexBudget = Math.min(3500, remaining() - bytes(indexHeader));
  if (indexBudget >= 100) sections.push(indexHeader + indexContext(index, indexBudget));
  for (const doc of rootDocs) {
    const heading = `Root ${doc.id}:\n`;
    const budget = Math.min(700, remaining() - bytes(heading));
    if (budget < 120) continue;
    limited ||= bytes(doc.body) > budget;
    sections.push(heading + truncateBytes(doc.body, budget)); rootSlugs.push(doc.id);
  }
  if (showCoverage && !limited && docs.length === pageIds.length && rootDocs.length === rootSlugs.length)
    sections[coverageIndex] = coverage + (warnings.length ? 'partial' : docs.length || rootDocs.length ? 'included' : 'none');
  return { context: sections.join('\n\n'), indexSource: index.source || 'cloud-index', pageIds,
    retrievedPageIds: docs.map(doc => doc.id), rootSlugs, count: pages.length, ...(warnings.length ? { partial: true, warnings } : {}) };
}
