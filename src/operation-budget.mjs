import { AsyncLocalStorage } from 'node:async_hooks';
const budgets = new AsyncLocalStorage();
export const operationBudget = () => budgets.getStore();
export function withOperationBudget(ms, run) {
  return budgets.run({ signal: AbortSignal.timeout(ms), startedAt: Date.now(), deadline: Date.now() + ms, authWaitMs: 200 }, run);
}
export function requestTimeout() {
  const budget = operationBudget();
  budget?.signal.throwIfAborted();
  return budget ? Math.max(1, Math.min(6000, budget.deadline - Date.now())) : 6000;
}
