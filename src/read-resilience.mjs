import { operationBudget } from './operation-budget.mjs';

// Only structured, recognized transport failures may degrade a recall. Unknown
// tool errors (including legacy untyped access errors) must fail closed.
export function temporaryReadFailure(error) {
  for (let current = error, depth = 0; current && depth < 5; current = current.cause, depth++) {
    const status = current.status ?? current.statusCode ?? current.response?.status ?? (typeof current.code === 'number' && current.code > 0 ? current.code : undefined) ?? (typeof current.upstreamCode === 'number' ? current.upstreamCode : undefined);
    if ([401, 403].includes(status) || ['AUTH_REQUIRED', 'UNAUTHORIZED', 'FORBIDDEN', 'ACCESS_DENIED', 'BINDING_CHANGED'].includes(current.code)
      || ['UNAUTHORIZED', 'FORBIDDEN', 'ACCESS_DENIED'].includes(current.upstreamCode)) return false;
  }
  for (let current = error, depth = 0; current && depth < 5; current = current.cause, depth++) {
    if (['AbortError', 'TimeoutError'].includes(current.name) || current.code === -32001
      || ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EPIPE', 'EAI_AGAIN', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_SOCKET', 'READ_TEMPORARY_FAILURE'].includes(current.code)
      || [408, 429, 500, 502, 503, 504].includes(current.status ?? current.statusCode ?? current.response?.status ?? (typeof current.code === 'number' && current.code > 0 ? current.code : undefined) ?? (typeof current.upstreamCode === 'number' ? current.upstreamCode : undefined))) return true;
  }
  return false;
}
export function readBudgetAvailable() {
  const budget = operationBudget();
  return !budget || (!budget.signal.aborted && budget.deadline - Date.now() >= 100);
}
export async function optionalReads(items, run, stage, warnings) {
  if (!readBudgetAvailable()) {
    if (items.length) warnings.push({ stage, code: 'READ_BUDGET_EXHAUSTED', count: items.length });
    return [];
  }
  const results = await Promise.allSettled(items.map(item => Promise.resolve().then(() => run(item))));
  // Inspect every rejection before delivering anything: a successful sibling
  // must not mask a revoked permission or changed binding.
  for (const result of results) if (result.status === 'rejected' && !temporaryReadFailure(result.reason)) throw result.reason;
  const values = [];
  for (const result of results) {
    if (result.status === 'fulfilled') values.push(result.value);
    else warnings.push({ stage, code: 'READ_TEMPORARY_FAILURE', count: 1 });
  }
  return values;
}
