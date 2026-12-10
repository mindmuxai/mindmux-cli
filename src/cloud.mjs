import { CliError, upstreamError } from './errors.mjs';
import { VERSION } from './version.mjs';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isDeepStrictEqual } from 'node:util';
import { createServer } from 'node:http';
import { spawn } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { acquireProcessLock } from './process-lock.mjs';
import { tryAuthResetGate, authBusyError } from './auth-reset-gate.mjs';
import { operationBudget, requestTimeout } from './operation-budget.mjs';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { auth } from '@modelcontextprotocol/sdk/client/auth.js';
import { OAuthTokensSchema } from '@modelcontextprotocol/sdk/shared/auth.js';
import { homeDir, readJson, writeJson, serverUrl } from './storage.mjs';

export const credentialPath = server => join(homeDir(), 'auth', `${createHash('sha256').update(server).digest('hex')}.json`);
export const timedFetch = (url, options = {}) => fetch(url, { ...options,
  signal: AbortSignal.any([options.signal, operationBudget()?.signal, AbortSignal.timeout(requestTimeout())].filter(Boolean)) });

export function authorizationSuccessPage() {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light dark">
  <title>Connected to MindMux</title>
  <style>
    :root { color-scheme: light dark; }
    * { box-sizing: border-box; }
    body { align-items: center; background: #f7f7f8; color: #1c1c1f; display: flex; font-family: Inter, ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; justify-content: center; margin: 0; min-height: 100vh; padding: 24px; }
    main { text-align: center; width: min(100%, 440px); }
    .brand { display: block; height: auto; margin: 0 auto 28px; width: 132px; }
    article { background: #fff; border: 1px solid #e5e5e8; border-radius: 14px; box-shadow: 0 10px 28px rgb(20 20 24 / 8%); padding: 34px 32px; }
    .mark { align-items: center; background: rgb(39 166 68 / 10%); border-radius: 999px; color: #27a644; display: inline-flex; height: 56px; justify-content: center; margin-bottom: 22px; width: 56px; }
    h1 { font-size: 24px; letter-spacing: -0.03em; line-height: 1.2; margin: 0; }
    p { color: #6b6b73; font-size: 15px; line-height: 1.6; margin: 12px auto 0; max-width: 310px; }
  </style>
</head>
<body>
  <main>
    <img class="brand" src="https://mindmux.ai/logo.svg" alt="MindMux">
    <article>
      <div class="mark" aria-hidden="true"><svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" stroke-linejoin="round"><path d="m5 12 4.2 4.2L19 6.5"/></svg></div>
      <h1>Connected to MindMux</h1>
      <p>Authorization is complete. Return to your terminal to continue.</p>
    </article>
  </main>
</body>
</html>`;
}

const activeLocks = new Set();
function releaseOnSignal(signal) {
  for (const release of activeLocks) { try { release(); } catch {} }
  process.exit(signal === 'SIGINT' ? 130 : 143);
}
const onInterrupt = () => releaseOnSignal('SIGINT');
const onTerminate = () => releaseOnSignal('SIGTERM');

// Only credential commits and explicit login/logout own this legacy-compatible
// lock. Cloud connections, business RPCs and refresh HTTP requests never own it.
export async function withAuthLock(server, run, { waitMs = operationBudget()?.authWaitMs ?? 15000 } = {}) {
  const path = `${credentialPath(server)}.lock`;
  const end = Date.now() + waitMs;
  let release;
  for (;;) {
    operationBudget()?.signal.throwIfAborted();
    const releaseGate = tryAuthResetGate();
    if (releaseGate) {
      try {
        mkdirSync(join(homeDir(), 'auth'), { recursive: true, mode: 0o700 });
        release = acquireProcessLock(path);
        if (release) {
          if (!activeLocks.size) { process.on('SIGINT', onInterrupt); process.on('SIGTERM', onTerminate); }
          activeLocks.add(release);
          process.once('exit', release);
        }
      } finally { releaseGate(); }
    }
    if (release) break;
    if (Date.now() >= end) throw authBusyError();
    await new Promise(resolve => setTimeout(resolve, 20));
  }
  try { return await run(); } finally {
    process.removeListener('exit', release);
    try { release(); } finally {
      activeLocks.delete(release);
      if (!activeLocks.size) { process.removeListener('SIGINT', onInterrupt); process.removeListener('SIGTERM', onTerminate); }
    }
  }
}

export class AuthProvider {
  constructor(server, { interactive = false, redirectUrl, onRedirect } = {}) {
    this.server = server;
    this.path = credentialPath(server);
    this.data = readJson(this.path, {});
    this.expectedTokens = this.data.tokens;
    this.scopes = new AsyncLocalStorage();
    this.interactive = interactive;
    this.callback = redirectUrl || this.data.redirectUrl;
    this.onRedirect = onRedirect;
    this.oauthState = randomBytes(32).toString('hex');
  }
  get snapshot() { return this.scopes.getStore()?.data ?? this.data; }
  get tokenBaseline() { const scope = this.scopes.getStore(); return scope ? scope.expectedTokens : this.expectedTokens; }
  get failure() { return this.scopes.getStore()?.failure; }
  adopt(data) {
    const scope = this.scopes.getStore();
    if (scope) scope.data = data;
    this.data = data;
  }
  assertSession(expected, current) {
    if (!current || !Object.keys(current).length ||
        (expected.sessionId ? expected.sessionId !== current.sessionId
          : current.sessionId && current.legacyOrigin !== legacyOrigin(expected)) ||
        expected.client?.client_id !== current.client?.client_id || expected.redirectUrl !== current.redirectUrl) {
      throw new CliError('AUTH_SESSION_CHANGED', 'CLI login changed while this request was running. Retry with the current login.',
        { retryable: true, outcome: 'unknown', next: 'Read the target before retrying a write; retry reads with the current CLI login.' });
    }
  }
  async withSnapshot(run) {
    const data = readJson(this.path, {});
    this.assertSession(this.data, data);
    return this.scopes.run({ data, expectedTokens: data.tokens }, async () => {
      try { return await run(); }
      catch (error) { throw this.failure || error; }
    });
  }
  async commit(change) {
    if (this.failure) throw this.failure;
    const expected = this.snapshot;
    if (this.staging) { this.adopt(change(expected, expected)); return; }
    try {
      await withAuthLock(this.server, () => {
        const current = readJson(this.path, {});
        this.assertSession(expected, current);
        const next = change(current, expected);
        if (!isDeepStrictEqual(current, next)) writeJson(this.path, { ...next,
          ...(current.sessionId ? {} : { sessionId: randomUUID(), legacyOrigin: legacyOrigin(current) }) });
        this.adopt(readJson(this.path));
      });
    } catch (error) {
      // The SDK may swallow a non-OAuth error from saveTokens while attempting
      // refresh. Preserve it instead of turning a commit failure into login UI.
      const scope = this.scopes.getStore();
      if (scope) scope.failure = error;
      throw error;
    }
  }
  get redirectUrl() { return this.callback; }
  get clientMetadata() { return { client_name: 'MindMux CLI', redirect_uris: [this.callback],
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'],
    token_endpoint_auth_method: 'none', scope: 'mindmux:brain:read mindmux:brain:write' }; }
  state() { return this.oauthState; }
  clientInformation() { return this.snapshot.client; }
  saveClientInformation(client) {
    return this.commit((current, expected) => isDeepStrictEqual(current.client, expected.client) ? { ...current, client } : current);
  }
  tokens() { return this.snapshot.tokens; }
  async saveTokens(tokens) {
    if (this.failure) throw this.failure;
    const expected = this.tokenBaseline;
    await this.commit(current => this.staging || isDeepStrictEqual(current.tokens, expected) ? { ...current, tokens } : current);
    const scope = this.scopes.getStore();
    if (scope) scope.expectedTokens = this.snapshot.tokens;
    else this.expectedTokens = this.data.tokens;
  }
  saveCodeVerifier(verifier) {
    if (this.failure) throw this.failure;
    if (!this.interactive) throw new CliError('AUTH_REQUIRED', 'Cloud login required. Run mmx login.', { next: 'Run mmx login --non-interactive --json to authorize, then retry.' });
    this.verifier = verifier;
  }
  codeVerifier() { if (!this.verifier) throw new Error('Missing OAuth verifier. Run mmx login again.'); return this.verifier; }
  redirectToAuthorization(url) {
    if (!this.interactive) throw new CliError('AUTH_REQUIRED', 'Cloud login required. Run mmx login.', { next: 'Run mmx login --non-interactive --json to authorize, then retry.' });
    this.onRedirect(url);
  }
  async invalidateCredentials(scope) {
    if (this.failure) throw this.failure;
    if (scope === 'verifier') { this.verifier = undefined; return; }
    const expectedTokens = this.tokenBaseline;
    await this.commit((current, expected) => {
      // An error for an older token/client is not evidence against the winner.
      if (!isDeepStrictEqual(current.tokens, expectedTokens) || !isDeepStrictEqual(current.client, expected.client)) return current;
      const next = { ...current };
      if (scope === 'all' || scope === 'tokens') delete next.tokens;
      if (scope === 'all' || scope === 'client') delete next.client;
      return next;
    });
    const context = this.scopes.getStore();
    if (context) context.expectedTokens = this.snapshot.tokens;
    else this.expectedTokens = this.data.tokens;
  }
  // Only explicit login publishes a new session, while it owns withAuthLock.
  publish() { writeJson(this.path, { ...this.data, redirectUrl: this.callback, sessionId: randomUUID() }); }
  async fetch(url, options = {}) {
    const refresh = options.body instanceof URLSearchParams && options.body.get('grant_type') === 'refresh_token';
    const failed = cause => {
      const error = new CliError('AUTH_REFRESH_FAILED', 'Cloud credential refresh is temporarily unavailable. Retry later; your saved login was kept.',
        { retryable: true, outcome: 'unknown', cause, next: 'Retry reads later. Before retrying a write, read the target to verify whether it completed.' });
      const scope = this.scopes.getStore();
      if (scope) scope.failure = error;
      return error;
    };
    let response;
    try { response = await timedFetch(url, options); }
    catch (error) { throw refresh ? failed(error) : error; }
    if (response.status === 401 && String(url) === this.server) {
      const current = readJson(this.path, {});
      this.assertSession(this.snapshot, current);
      const headers = new Headers(options.headers);
      const access = current.tokens?.access_token;
      if (access && headers.get('authorization') !== `Bearer ${access}`) {
        // Another request already renewed this login. Retry only an explicitly
        // rejected request once, never a timeout, 5xx, or lost write response.
        // This also avoids the SDK's transport-wide auth-loop flag treating a
        // delayed old-token 401 as a rejection of the newly refreshed token.
        await response.body?.cancel();
        this.adopt(current);
        const context = this.scopes.getStore();
        if (context) context.expectedTokens = current.tokens;
        else this.expectedTokens = current.tokens;
        headers.set('authorization', `Bearer ${access}`);
        return timedFetch(url, { ...options, headers });
      }
    }
    if (refresh && (response.status >= 500 || response.status === 429)) throw failed();
    if (refresh && response.ok) {
      try { OAuthTokensSchema.omit({ issuer: true }).parse(await response.clone().json()); }
      catch (error) { throw failed(error); }
    }
    return response;
  }
}

// Tokens and issuer stamps change within one session. A migration records only
// its stable legacy identity; explicit login never carries this marker forward.
function legacyOrigin(data) {
  return createHash('sha256').update(JSON.stringify([data.client?.client_id, data.redirectUrl])).digest('hex');
}

export async function withCloud(server, run) {
  server = serverUrl(server);
  const provider = new AuthProvider(server);
  if (!provider.tokens()) throw new CliError('AUTH_REQUIRED', `Cloud login required. Run mmx login --server ${server}.`, { next: `Run mmx login --server ${server} --non-interactive --json to authorize, then retry.` });
  const client = new Client({ name: 'mindmux-cli', version: VERSION });
  const transport = new StreamableHTTPClientTransport(new URL(server), { authProvider: provider,
    fetch: provider.fetch.bind(provider), reconnectionOptions: { maxRetries: 0 } });
  // Public transport composition gives concurrent sends independent auth
  // snapshots, including the SSE work started by initialization notifications.
  const send = transport.send.bind(transport);
  transport.send = (...args) => provider.withSnapshot(() => send(...args));
  try {
    await client.connect(transport, { timeout: requestTimeout() });
    const call = async (name, args = {}) => {
      const result = await call.raw(name, args);
      const text = result.content?.filter(item => item.type === 'text').map(item => item.text).join('\n') || '';
      if (result.isError) throw upstreamError(result, `MCP ${name} failed`);
      if (result.structuredContent) return result.structuredContent;
      try { return JSON.parse(text); } catch { return { text }; }
    };
    call.raw = (name, args = {}) => client.callTool({ name, arguments: args }, undefined, { timeout: requestTimeout() });
    call.listTools = async () => {
      const tools = []; let cursor;
      do { const result = await client.listTools({ cursor }, { timeout: requestTimeout() }); tools.push(...result.tools); cursor = result.nextCursor; } while (cursor);
      return { tools };
    };
    return await run(call);
  } finally { await client.close().catch(() => {}); }
}

export const listCloudTools = server => withCloud(server, call => call.listTools());

export async function login(server, { open = true, output = console.error, onAuthorization, onAuthorized } = {}) {
  server = serverUrl(server);
  return withAuthLock(server, async () => {
    let provider, resolveCode, rejectCode;
    const codePromise = new Promise((resolve, reject) => { resolveCode = resolve; rejectCode = reject; });
    // A callback may reject while discovery is still running.
    codePromise.catch(() => {});
    const callbackServer = createServer((request, response) => {
      const url = new URL(request.url, 'http://127.0.0.1');
      if (url.pathname !== '/callback') { response.writeHead(404).end(); return; }
      if (url.searchParams.get('state') !== provider.oauthState) { response.writeHead(400).end('Invalid OAuth state'); return; }
      if (url.searchParams.has('error')) {
        response.writeHead(400).end('Authorization declined. Return to the terminal.');
        rejectCode(new Error('Authorization declined.')); return;
      }
      const code = url.searchParams.get('code');
      if (!code) { response.writeHead(400).end('Missing code'); return; }
      response.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' }).end(authorizationSuccessPage());
      resolveCode(code);
    });
    await new Promise((resolve, reject) => { callbackServer.once('error', reject); callbackServer.listen(0, '127.0.0.1', resolve); });
    const redirectUrl = `http://127.0.0.1:${callbackServer.address().port}/callback`;
    provider = new AuthProvider(server, { interactive: true, redirectUrl, onRedirect: url => {
      output(`Authorize MindMux CLI in your browser:\n${url.href}`);
      onAuthorization?.(url);
      if (open) {
        const command = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer.exe' : 'xdg-open';
        const child = spawn(command, [url.href], { stdio: 'ignore' });
        child.on('error', () => output('Open the authorization URL above manually.'));
        child.unref();
      }
    } });
    // A fresh loopback port needs a fresh dynamic registration. Preserve old credentials until successful login.
    provider.data = {};
    provider.staging = true;
    const timer = setTimeout(() => rejectCode(new Error('Login timed out after 3 minutes.')), 180000);
    try {
      const result = await auth(provider, { serverUrl: server, fetchFn: timedFetch });
      if (result === 'REDIRECT') {
        const code = await codePromise;
        const done = await auth(provider, { serverUrl: server, authorizationCode: code, fetchFn: timedFetch });
        if (done !== 'AUTHORIZED') throw new Error('OAuth authorization did not complete.');
      }
      provider.publish();
      provider.staging = false;
      await onAuthorized?.();
      output('MindMux CLI is signed in.');
    } finally { clearTimeout(timer); await new Promise(resolve => callbackServer.close(resolve)); }
  });
}
