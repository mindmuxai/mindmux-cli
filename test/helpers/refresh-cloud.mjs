import { createServer } from 'node:http';

// Real SDK wire protocol, isolated OAuth credentials and deterministic race seams.
export async function refreshCloud({ onRefresh, onCall, validAccess = 'access-1' } = {}) {
  let origin, access = validAccess;
  const refreshes = [], calls = [];
  const json = (res, value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, origin);
      if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) return json(res, { resource: origin + '/mcp', authorization_servers: [origin] });
      if (url.pathname.startsWith('/.well-known/oauth-authorization-server')) return json(res, {
        issuer: origin, authorization_endpoint: origin + '/authorize', token_endpoint: origin + '/token',
        response_types_supported: ['code'], grant_types_supported: ['refresh_token', 'authorization_code'], token_endpoint_auth_methods_supported: ['none'],
      });
      let body = ''; for await (const chunk of req) body += chunk;
      if (url.pathname === '/token') {
        const form = new URLSearchParams(body); refreshes.push(form.get('refresh_token'));
        const result = await onRefresh?.(form, refreshes.length);
        return json(res, result?.body || { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 604800, token_type: 'Bearer' }, result?.status || 200);
      }
      if (url.pathname !== '/mcp') return json(res, {}, 404);
      if (req.headers.authorization !== `Bearer ${access}`) {
        res.writeHead(401, { 'WWW-Authenticate': `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"` }); return res.end();
      }
      if (req.method === 'GET' || req.method === 'DELETE') return json(res, {}, 405);
      const rpc = JSON.parse(body);
      if (!('id' in rpc)) { res.writeHead(202); return res.end(); }
      let result;
      if (rpc.method === 'initialize') result = { protocolVersion: rpc.params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'refresh-fixture', version: '1' } };
      else if (rpc.method === 'tools/list') result = { tools: [] };
      else if (rpc.method === 'tools/call') {
        calls.push(rpc.params.name); await onCall?.(rpc.params);
        const values = { list_pages: { pages: [] }, list_root_pages: { rootPages: [] }, get_brain_index: { body: '# Brain Index\n', pages: [], rootPages: [], count: 0 }, resolve_brain: { status: 'resolved', brain: { name: 'Test' } } };
        result = { content: [{ type: 'text', text: JSON.stringify(values[rpc.params.name] || { ok: true }) }] };
      }
      return json(res, { jsonrpc: '2.0', id: rpc.id, result });
    } catch (error) { if (!res.headersSent) json(res, { error: error.message }, 500); else res.end(); }
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  origin = `http://127.0.0.1:${server.address().port}`;
  return { serverUrl: origin + '/mcp', origin, refreshes, calls, setAccess: value => { access = value; },
    close: () => new Promise(resolve => { server.close(resolve); server.closeAllConnections(); }) };
}
