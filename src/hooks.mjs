import { automation, automationMatches } from './automation.mjs';
import { createHash } from 'node:crypto';
import { join } from 'node:path';
import { binding, readJson, writeJson, homeDir } from './storage.mjs';
import { withBrain } from './brain.mjs';
import { recall } from './recall.mjs';
import { beginReview, currentReview, reviewSnapshot, stopReview, targetKey } from './review.mjs';
import { CLI_BIN, shellQuote, agentGuidance } from './integrations.mjs';
import { hookProjectMatches } from './hook-scope.mjs';
import { operationBudget, withOperationBudget } from './operation-budget.mjs';

const digest = text => createHash('sha256').update(text).digest('hex');
export { targetKey } from './review.mjs';
const statePath = (root, agent, input) => join(root, '.mindmux/cli/sessions', `${agent}-${digest(String(input.session_id || input.conversation_id || 'default'))}.json`);
export function recordHook(root, agent, event, values) {
  const budget = operationBudget();
  writeJson(join(root, `.mindmux/cli/last-${agent}-${event}.json`), { ...(budget ? { durationMs: Date.now() - budget.startedAt } : {}), time: new Date().toISOString(), targetKey: targetKey(root), agent, event, ...values });
}

const unboundContext = 'MindMux: this project has no selected Brain. Ask the user to choose an existing Cloud Brain, create a Project in an explicitly selected Workspace, or use mmx init --local. Do not infer a Brain from the folder name.';

function reviewInstructions(root, state) {
  const prefix = `env ${shellQuote('MINDMUX_HOME=' + homeDir())} ${shellQuote(process.execPath)} ${shellQuote(CLI_BIN)} --project ${shellQuote(root)}`;
  return `${state.receipt ? 'MindMux: this turn already has a registered review; repeat it only after new knowledge or another Brain write.\n' : ''}MindMux memory review: BEFORE your final answer, check for uncaptured confirmed durable knowledge. Do not store guesses or routine progress. Use the bound Brain and pass --review-token ${state.token} (MCP: reviewToken) on mutations. saved requires actual verified writes; raw Cloud writes do not provide this evidence.
Register locally: ${prefix} brain review --review-token ${state.token} --outcome <saved|no-changes|already-covered|deferred> --reason "short factual reason in the user's language" [--id existing-page]. already-covered requires an existing Page id. no-changes needs no write. If persistence fails, use deferred and do not claim success.
MCP equivalent: mindmux_brain operation=review, reviewToken=${state.token}, outcome, reason, and id for already-covered. Review is local metadata, not a Brain Page. Give one substantive final answer to the user's task; never replace it with a memory-check report. Memory failures must not prevent the answer.`;
}

function contextOutput(event, context) {
  return { hookSpecificOutput: { hookEventName: event === 'prompt' ? 'UserPromptSubmit' : 'SessionStart', additionalContext: context } };
}
function hookContract(root, state) {
  return agentGuidance(root) + (state ? '\n' + reviewInstructions(root, state) : '');
}
function hookBudget(root, state) { return Math.max(256, 9500 - Buffer.byteLength(hookContract(root, state)) - 2); }
function hookContext(root, knowledge, state) {
  return hookContract(root, state) + '\n\n' + knowledge;
}
function failureContext(root, event, state) {
  return contextOutput(event, hookContext(root, 'MindMux recall failed. No knowledge was retrieved. Do not infer missing knowledge or switch Brains. Use mmx doctor to inspect the connection.', state));
}

async function codexHook(root, event, input) {
  if (event === 'stop' || event === 'interrupt') {
    const result = await stopReview(root, event === 'interrupt' ? { ...input, hook_event_name: 'Interrupt' } : input);
    recordHook(root, 'codex', event, result);
    return {};
  }
  if (event === 'pre-tool') return {};
  const previous = await currentReview(root, input);
  // Some hosts resubmit the Stop reason as a prompt in the same turn.
  if (event === 'prompt' && previous?.status === 'recovering' && (input.stop_hook_active || String(input.prompt).startsWith('MindMux memory review:'))) return {};
  const state = event === 'prompt' ? await beginReview(root, input) : previous;
  let result;
  try {
    result = binding(root).kind === 'unbound' ? { context: unboundContext, pageIds: [] }
      : await withBrain(root, brain => recall(brain, event === 'prompt' ? String(input.prompt || '').slice(0, 12000) : '', { includePolicy: false, maxBytes: hookBudget(root, state) }));
  } catch (error) {
    recordHook(root, 'codex', event, { status: operationBudget()?.signal.aborted ? 'timeout' : 'error', ...(error.code ? { code: error.code } : {}), error: error.message.slice(0, 500) });
    // Preserve review instructions even if recall failed; never reuse cached knowledge.
    return failureContext(root, event, state);
  }
  const context = hookContext(root, result.context, state);
  writeJson(statePath(root, 'codex', input), { targetKey: targetKey(root), ...result, recalledAt: Date.now() });
  recordHook(root, 'codex', event, { status: 'emitted', pageIds: result.pageIds, retrievedPageIds: result.retrievedPageIds || [], indexCount: result.count, indexSource: result.indexSource,
    bytes: Buffer.byteLength(context), review: state ? state.receipt ? 'registered' : 'pending' : 'unavailable', note: 'Returned to host; model usage is not observable.' });
  return { hookSpecificOutput: { hookEventName: event === 'prompt' ? 'UserPromptSubmit' : 'SessionStart',
    additionalContext: context } };
}

async function handleHookActive(root, agent, event, input) {
  if (!['cursor', 'claude-code', 'codex'].includes(agent)) throw new Error('Hooks support cursor, claude-code and codex.');
  if (!['session-start', 'prompt', 'pre-tool', 'stop', 'interrupt'].includes(event)) throw new Error('Unknown hook event.');
  if (agent !== 'cursor' && !hookProjectMatches(root, input)) return {};
  if (agent === 'codex') return codexHook(root, event, input);
  const path = statePath(root, agent, input);
  let state = readJson(path, {});
  const key = targetKey(root) + ':' + automation(root).revision;
  if (state.targetKey !== key) state = { targetKey: key };
  const outputContext = (context, hookEventName) => agent === 'cursor' ? { additional_context: context }
    : { hookSpecificOutput: { hookEventName, additionalContext: context } };
  if (event === 'stop') {
    if (state.turnActive !== true || state.stopped || input.stop_hook_active || Number(input.loop_count || 0) > 0 || ['aborted', 'error'].includes(input.status)) return {};
    state.stopped = true;
    state.turnActive = false;
    writeJson(path, state);
    recordHook(root, agent, event, { status: 'review-unverified' });
    return {};
  }
  if (event === 'pre-tool') {
    if (agent !== 'cursor' || !state.context || state.delivered) return {};
    if (Date.now() - state.recalledAt > 10 * 60 * 1000) return {};
    state.delivered = true;
    writeJson(path, state);
    recordHook(root, agent, event, { status: 'emitted', pageIds: state.pageIds || [], bytes: Buffer.byteLength(state.context),
      note: 'Returned to host; model usage is not observable.' });
    return outputContext(state.context);
  }
  // Only a prompt arms an end-of-turn check. Startup/compaction can retain
  // a current turn, but missing or old-revision state must not start one.
  const turnActive = event === 'prompt' || state.turnActive === true;
  const stopped = event === 'prompt' ? false : Boolean(state.stopped);
  // Invalidate previous-turn context before any retrieval that may fail.
  writeJson(path, { targetKey: key, stopped, turnActive });
  let result;
  try { result = binding(root).kind === 'unbound' ? { context: unboundContext, pageIds: [] }
    : await withBrain(root, brain => recall(brain, event === 'prompt' ? String(input.prompt || '').slice(0, 12000) : '', { includePolicy: agent === 'cursor', maxBytes: agent === 'cursor' ? 8192 : hookBudget(root) }));
  } catch (error) {
    recordHook(root, agent, event, { status: 'error', error: error.message.slice(0, 500) });
    if (agent === 'claude-code') return failureContext(root, event);
    throw error;
  }
  if (agent === 'claude-code') result.context = hookContext(root, result.context);
  state = { targetKey: key, context: result.context, pageIds: result.pageIds, retrievedPageIds: result.retrievedPageIds || [], indexCount: result.count, indexSource: result.indexSource, recalledAt: Date.now(), stopped, turnActive,
    delivered: agent !== 'cursor' || event === 'session-start' };
  writeJson(path, state);
  recordHook(root, agent, event, { status: state.delivered ? 'emitted' : 'retrieved', pageIds: result.pageIds,
    indexCount: result.count, indexSource: result.indexSource, bytes: Buffer.byteLength(result.context), note: state.delivered ? 'Returned to host; model usage is not observable.' : 'Awaiting Cursor preToolUse; tool-free turns receive startup context only.' });
  if (agent === 'cursor' && event === 'prompt') return { continue: true };
  return outputContext(result.context, event === 'session-start' ? 'SessionStart' : 'UserPromptSubmit');
}

export async function handleHook(root, agent, event, input) {
  const state = automation(root);
  if (state.paused) return {};
  const result = await handleHookActive(root, agent, event, input);
  return automationMatches(root, state.revision) ? result : {};
}

export async function runHook(root, agent, event, input) {
  if (['claude-code', 'codex'].includes(agent) && !hookProjectMatches(root, input)) return {};
  let revision;
  try {
    const state = automation(root);
    if (state.paused) return {};
    revision = state.revision;
  } catch { return {}; } // Corrupt policy must never reactivate automatic memory.
  const fallback = () => {
    try { if (!automationMatches(root, revision)) return {}; } catch { return {}; }
    let state;
    try { if (agent === 'codex') state = reviewSnapshot(root, input); } catch {}
    return ['codex', 'claude-code'].includes(agent) && ['session-start', 'prompt'].includes(event) ? failureContext(root, event, state) : agent === 'cursor' && event === 'prompt' ? { continue: true } : {};
  };
  // No failing hook should block a task. Bound the entire process as well as individual requests.
  const timer = setTimeout(() => {
    try { recordHook(root, agent, event, { status: 'timeout', error: 'Hook exceeded 8 seconds.' }); } catch {}
    console.log(JSON.stringify(fallback()));
    process.exit(0);
  }, 8000);
  try { return await withOperationBudget(6500, () => handleHook(root, agent, event, input)); }
  catch (error) {
    try { recordHook(root, agent, event, { status: 'error', error: error.message.slice(0, 500) }); } catch {}
    return fallback();
  } finally { clearTimeout(timer); }
}
