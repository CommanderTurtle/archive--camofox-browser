/**
 * Mock-HTTP contract tests for the shared tool contract module
 * (lib/mcp-tool-contracts.mjs).
 *
 * These tests are the "1:1 compatibility is verifiable" guard the reviewer
 * asked for: every tool's REST route, method, body shape, auth header, and
 * response decoding is asserted against a mock REST server. Because plugin.ts
 * (OpenClaw) and mcp/server.mjs both call the same runTool()/adaptResponse(),
 * passing these tests proves both hosts issue identical REST traffic.
 *
 * No network: globalThis.fetch is swapped per-test.
 */

import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';

import {
  TOOL_DEFS,
  TOOL_NAMES,
  buildRequest,
  buildCookieRequest,
  fetchSpec,
  runTool,
  adaptResponse,
  authHeaders,
} from '../../lib/mcp-tool-contracts.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BASE = 'http://localhost:9377';
const CTX = { userId: 'u1', sessionKey: 'default' };
const cfg = (overrides = {}) => ({
  apiKey: 'API-KEY',
  accessKey: 'ACCESS-KEY',
  cookiesDir: '/tmp/cookies',
  ...overrides,
});

// --- Minimal fetch mock -----------------------------------------------------
const originalFetch = globalThis.fetch;

function makeResponse(res) {
  const status = res.status ?? 200;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: {
      get: (k) => (res.headers ? res.headers[k.toLowerCase()] ?? null : null),
    },
    async text() {
      return typeof res.body === 'string' ? res.body : JSON.stringify(res.body ?? {});
    },
    async json() {
      return typeof res.body === 'string' ? JSON.parse(res.body) : res.body;
    },
    async arrayBuffer() {
      return res.buffer ?? Buffer.from(res.body ?? '');
    },
  };
}

function installFetch(routes) {
  globalThis.fetch = async (url, init = {}) => {
    const u = new URL(url);
    const rawHeaders = init.headers || {};
    const headers = rawHeaders instanceof Headers
      ? Object.fromEntries(rawHeaders.entries())
      : { ...rawHeaders };
    const req = {
      path: `${u.pathname}${u.search}`,
      method: (init.method || 'GET').toUpperCase(),
      headers,
      body: init.body,
    };
    const route = routes.find((r) => r.match(req));
    if (!route) {
      throw new Error(`no mock route for ${req.method} ${req.path}`);
    }
    return makeResponse(await route.respond(req));
  };
}

afterEach(() => {
  globalThis.fetch = originalFetch;
});

// --- Schema sanity ----------------------------------------------------------
describe('TOOL_DEFS', () => {
  test('exposes exactly 57 tools', () => {
    expect(TOOL_DEFS).toHaveLength(57);
  });

  test('hover, status, stats and session teardown reach their routes', () => {
    const hover = buildRequest('hover', { tabId: 'T1', ref: 'e7' }, CTX);
    expect(`${hover.method} ${hover.path}`).toBe('POST /tabs/T1/hover');
    expect(hover.body).toEqual({ userId: 'u1', ref: 'e7' });
    expect(buildRequest('hover', { tabId: 'T1', selector: '#menu' }, CTX).body).toEqual({
      userId: 'u1',
      selector: '#menu',
    });

    // /health is the one route the auth model leaves open.
    const status = buildRequest('server_status', {}, CTX);
    expect(`${status.method} ${status.path}`).toBe('GET /health');
    expect(status.auth).toBe('none');

    const stats = buildRequest('get_stats', { tabId: 'T1' }, CTX);
    expect(stats.path.split('?')[0]).toBe('/tabs/T1/stats');
    expect(new URL(stats.path, BASE).searchParams.get('userId')).toBe('u1');

    const session = buildRequest('close_session', {}, CTX);
    expect(`${session.method} ${session.path}`).toBe('DELETE /sessions/u1');
  });

  test('click accepts coordinates and semantic preconditions', () => {
    const schema = TOOL_DEFS.find((t) => t.name === 'click').inputSchema;
    expect(schema.required).toEqual(['tabId']);
    expect(schema.properties.coordinates.required).toEqual(['x', 'y']);
    expect(schema.properties.expected_role.type).toBe('string');
    expect(schema.properties.expected_accessible_name.type).toBe('string');
  });

  test('snapshot exposes an optional annotateScreenshot boolean', () => {
    const schema = TOOL_DEFS.find((t) => t.name === 'snapshot').inputSchema;
    expect(schema.properties.annotateScreenshot.type).toBe('boolean');
  });

  test('upload requires tabId + path and accepts a string or an array of paths', () => {
    const schema = TOOL_DEFS.find((t) => t.name === 'upload').inputSchema;
    expect(schema.required).toEqual(['tabId', 'path']);
    expect(schema.properties.path.anyOf).toEqual([
      { type: 'string' },
      { type: 'array', items: { type: 'string' }, minItems: 1 },
    ]);
    expect(Object.keys(schema.properties)).toEqual(['tabId', 'path', 'ref', 'selector', 'timeout', 'userId', 'sessionKey']);
  });

  test('screenshot exposes an optional fullPage boolean', () => {
    const schema = TOOL_DEFS.find((t) => t.name === 'screenshot').inputSchema;
    expect(schema.properties.fullPage.type).toBe('boolean');
    expect(schema.required).toEqual(['tabId']);
  });

  test('every def has a unique name and a valid JSON-Schema object', () => {
    const names = TOOL_DEFS.map((t) => t.name);
    expect(new Set(names).size).toBe(names.length);
    for (const t of TOOL_DEFS) {
      expect(t.inputSchema.type).toBe('object');
      expect(Array.isArray(t.inputSchema.required)).toBe(true);
    }
  });
});

// --- buildRequest: per-tool REST contract (source of truth assertions) -------
describe('network capture, console and identity contracts', () => {
  test('create_tab forwards capture and profile options, userId stays from ctx', () => {
    const r = buildRequest('create_tab', {
      url: 'https://x.com',
      networkCapture: { scope: 'session' },
      preset: 'japan',
      proxyProfile: 'tokyo',
      geoMode: 'proxy-locked',
      viewport: { width: 1440, height: 900 },
      userId: 'ignored',
      sessionKey: 'ignored',
    }, CTX);
    expect(r.method).toBe('POST');
    expect(r.path).toBe('/tabs');
    expect(r.body).toMatchObject({
      url: 'https://x.com',
      userId: 'u1',
      sessionKey: 'default',
      networkCapture: { scope: 'session' },
      preset: 'japan',
      proxyProfile: 'tokyo',
      geoMode: 'proxy-locked',
      viewport: { width: 1440, height: 900 },
    });
    // Options that were not asked for must not appear in the body at all.
    const minimal = buildRequest('create_tab', { url: 'https://x.com' }, CTX);
    expect(Object.keys(minimal.body).sort()).toEqual(['sessionKey', 'url', 'userId']);
  });

  test('network routes carry userId plus the private capture key', () => {
    const start = buildRequest('network_capture_start', { networkKey: 'KEY43' }, CTX);
    expect(`${start.method} ${start.path.split('?')[0]}`).toBe('POST /network/capture/start');
    const params = new URL(start.path, BASE).searchParams;
    expect(params.get('userId')).toBe('u1');
    expect(params.get('networkKey')).toBe('KEY43');

    for (const [name, method, route] of [
      ['network_capabilities', 'GET', '/network/capabilities'],
      ['network_capture_stop', 'POST', '/network/capture/stop'],
      ['network_list_requests', 'GET', '/network/requests'],
      ['network_export_har', 'GET', '/network/har'],
    ]) {
      const spec = buildRequest(name, { networkKey: 'KEY43' }, CTX);
      expect(`${spec.method} ${spec.path.split('?')[0]}`).toBe(`${method} ${route}`);
    }
  });

  test('request detail puts the id in the path and includeBody in the query', () => {
    const spec = buildRequest('network_get_response', { networkKey: 'KEY43', id: 7, includeBody: true }, CTX);
    expect(spec.path.split('?')[0]).toBe('/network/requests/7');
    expect(new URL(spec.path, BASE).searchParams.get('includeBody')).toBe('true');
  });

  test('intercept sends rules as the JSON body, empty array clears', () => {
    const rules = [{ url: 'https://x.com/a', method: 'GET', action: 'abort' }];
    const spec = buildRequest('network_intercept', { networkKey: 'KEY43', rules }, CTX);
    expect(spec.method).toBe('PUT');
    expect(spec.body).toEqual({ rules });
    expect(buildRequest('network_intercept', { networkKey: 'KEY43' }, CTX).body).toEqual({ rules: [] });
  });

  test('console tools address the tab by path and the user by query or body', () => {
    const read = buildRequest('get_console', { tabId: 'T1', type: 'error', limit: 5 }, CTX);
    expect(`${read.method} ${read.path.split('?')[0]}`).toBe('GET /tabs/T1/console');
    const params = new URL(read.path, BASE).searchParams;
    expect(params.get('type')).toBe('error');
    expect(params.get('limit')).toBe('5');
    expect(buildRequest('get_page_errors', { tabId: 'T1' }, CTX).path.split('?')[0]).toBe('/tabs/T1/errors');
    const clear = buildRequest('clear_console', { tabId: 'T1' }, CTX);
    expect(`${clear.method} ${clear.path}`).toBe('POST /tabs/T1/console/clear');
    expect(clear.body).toEqual({ userId: 'u1' });
  });

  test('preset and proxy-profile reads need no arguments', () => {
    expect(buildRequest('list_presets', {}, CTX).path).toBe('/presets');
    expect(buildRequest('list_proxy_profiles', {}, CTX).path).toBe('/proxy-profiles');
  });
});

describe('buildRequest', () => {
  test.each([
    ['create_tab', { url: 'https://x.com' }, { method: 'POST', path: '/tabs', auth: 'accessKey', kind: 'json' }],
    ['snapshot', { tabId: 't1' }, { method: 'GET', path: '/tabs/t1/snapshot?userId=u1&includeScreenshot=true', auth: 'accessKey', kind: 'snapshot' }],
    ['snapshot', { tabId: 't1', offset: 40 }, { method: 'GET', path: '/tabs/t1/snapshot?userId=u1&includeScreenshot=true&offset=40', auth: 'accessKey', kind: 'snapshot' }],
    ['click', { tabId: 't1', ref: 'e1' }, { method: 'POST', path: '/tabs/t1/click', auth: 'accessKey', kind: 'json' }],
    ['type_text', { tabId: 't1', text: 'hi', pressEnter: true }, { method: 'POST', path: '/tabs/t1/type', auth: 'accessKey', kind: 'json' }],
    ['navigate', { tabId: 't1', url: 'https://y.com' }, { method: 'POST', path: '/tabs/t1/navigate', auth: 'accessKey', kind: 'json' }],
    ['scroll', { tabId: 't1', direction: 'down', amount: 200 }, { method: 'POST', path: '/tabs/t1/scroll', auth: 'accessKey', kind: 'json' }],
    ['upload', { tabId: 't1', path: '/uploads/a.pdf', ref: 'e3' }, { method: 'POST', path: '/tabs/t1/upload', auth: 'accessKey', kind: 'json' }],
    ['screenshot', { tabId: 't1' }, { method: 'GET', path: '/tabs/t1/screenshot?userId=u1', auth: 'accessKey', kind: 'image' }],
    ['screenshot', { tabId: 't1', fullPage: true }, { method: 'GET', path: '/tabs/t1/screenshot?userId=u1&fullPage=true', auth: 'accessKey', kind: 'image' }],
    ['screenshot', { tabId: 't1', fullPage: false }, { method: 'GET', path: '/tabs/t1/screenshot?userId=u1', auth: 'accessKey', kind: 'image' }],
    ['close_tab', { tabId: 't1' }, { method: 'DELETE', path: '/tabs/t1?userId=u1', auth: 'accessKey', kind: 'json' }],
    ['evaluate_js', { tabId: 't1', expression: '1+1' }, { method: 'POST', path: '/tabs/t1/evaluate', auth: 'accessKey', kind: 'json' }],
    ['list_tabs', {}, { method: 'GET', path: '/tabs?userId=u1', auth: 'accessKey', kind: 'json' }],
    ['activate', { tabId: 't1' }, { method: 'POST', path: '/tabs/t1/activate', auth: 'accessKey', kind: 'json' }],
    ['ax', { tabId: 't1' }, { method: 'GET', path: '/tabs/t1/ax?userId=u1', auth: 'accessKey', kind: 'json' }],
    ['actionables', { tabId: 't1' }, { method: 'GET', path: '/tabs/t1/actionables?userId=u1', auth: 'accessKey', kind: 'json' }],
    ['actionables', { tabId: 't1', limit: 50 }, { method: 'GET', path: '/tabs/t1/actionables?userId=u1&limit=50', auth: 'accessKey', kind: 'json' }],
    ['table_rows', { tabId: 't1', tableId: 'table-0' }, { method: 'GET', path: '/tabs/t1/tables/table-0/rows?userId=u1', auth: 'accessKey', kind: 'json' }],
    ['table_rows', { tabId: 't1', tableId: 'table-0', offset: 20, limit: 10 }, { method: 'GET', path: '/tabs/t1/tables/table-0/rows?userId=u1&offset=20&limit=10', auth: 'accessKey', kind: 'json' }],
    ['mouse_wheel', { tabId: 't1', ref: 'e1', deltaY: 300 }, { method: 'POST', path: '/tabs/t1/mouse-wheel', auth: 'accessKey', kind: 'json' }],
    ['drag', { tabId: 't1', start: { x: 1, y: 2 }, end: { x: 3, y: 4 } }, { method: 'POST', path: '/tabs/t1/drag', auth: 'accessKey', kind: 'json' }],
    ['init_script', { tabId: 't1', script: 'window.x=1' }, { method: 'POST', path: '/tabs/t1/init-script', auth: 'accessKey', kind: 'json' }],
    ['export_storage_state', {}, { method: 'GET', path: '/sessions/u1/storage_state', auth: 'accessKey', kind: 'json' }],
    ['import_local_storage', { origins: [{ origin: 'https://x.com', localStorage: [{ name: 'a', value: 'b' }] }] }, { method: 'POST', path: '/sessions/u1/local-storage', auth: 'accessKey', kind: 'json' }],
    ['go_back', { tabId: 't1' }, { method: 'POST', path: '/tabs/t1/back', auth: 'accessKey', kind: 'json' }],
    ['go_forward', { tabId: 't1' }, { method: 'POST', path: '/tabs/t1/forward', auth: 'accessKey', kind: 'json' }],
    ['refresh', { tabId: 't1' }, { method: 'POST', path: '/tabs/t1/refresh', auth: 'accessKey', kind: 'json' }],
    ['press_key', { tabId: 't1', key: 'Enter' }, { method: 'POST', path: '/tabs/t1/press', auth: 'accessKey', kind: 'json' }],
    ['select', { tabId: 't1', ref: 'e1', option: 'US' }, { method: 'POST', path: '/tabs/t1/select', auth: 'accessKey', kind: 'json' }],
    ['viewport', { tabId: 't1', width: 800, height: 600 }, { method: 'POST', path: '/tabs/t1/viewport', auth: 'accessKey', kind: 'json' }],
    ['wait_for', { tabId: 't1', timeout: 5000 }, { method: 'POST', path: '/tabs/t1/wait', auth: 'accessKey', kind: 'json' }],
    ['extract_structured', { tabId: 't1', schema: { type: 'object' } }, { method: 'POST', path: '/tabs/t1/extract', auth: 'accessKey', kind: 'json' }],
    ['get_links', { tabId: 't1' }, { method: 'GET', path: '/tabs/t1/links?userId=u1', auth: 'accessKey', kind: 'json' }],
    ['get_links', { tabId: 't1', limit: 10, offset: 20 }, { method: 'GET', path: '/tabs/t1/links?userId=u1&limit=10&offset=20', auth: 'accessKey', kind: 'json' }],
    ['images', { tabId: 't1' }, { method: 'GET', path: '/tabs/t1/images?userId=u1', auth: 'accessKey', kind: 'json' }],
    ['images', { tabId: 't1', includeData: true, maxBytes: 1000, limit: 5 }, { method: 'GET', path: '/tabs/t1/images?userId=u1&limit=5&includeData=true&maxBytes=1000', auth: 'accessKey', kind: 'json' }],
    ['snapshot', { tabId: 't1', annotateScreenshot: true }, { method: 'GET', path: '/tabs/t1/snapshot?userId=u1&includeScreenshot=true&annotateScreenshot=true', auth: 'accessKey', kind: 'snapshot' }],
  ])('%s → %s %s (auth=%s)', (name, args, expected) => {
    const spec = buildRequest(name, args, CTX);
    expect(spec.method).toBe(expected.method);
    expect(spec.path).toBe(expected.path);
    expect(spec.auth).toBe(expected.auth);
    expect(spec.responseKind).toBe(expected.kind);
  });

  test('create_tab body carries url + userId + sessionKey', () => {
    const spec = buildRequest('create_tab', { url: 'https://x.com' }, CTX);
    expect(spec.body).toEqual({ url: 'https://x.com', userId: 'u1', sessionKey: 'default' });
  });

  test('click/type/navigate/scroll forward all non-routing args + userId in body', () => {
    const spec = buildRequest('type_text', { tabId: 't1', ref: 'e2', text: 'hi', pressEnter: true }, CTX);
    expect(spec.body).toEqual({ ref: 'e2', text: 'hi', pressEnter: true, userId: 'u1' });
    expect(spec.body.tabId).toBeUndefined();
  });

  test('upload forwards path/ref/selector/timeout + userId in body', () => {
    const spec = buildRequest(
      'upload',
      { tabId: 't1', path: ['/uploads/a.pdf', '/uploads/b.png'], selector: 'button.attach', timeout: 5000 },
      CTX
    );
    expect(spec.body).toEqual({
      path: ['/uploads/a.pdf', '/uploads/b.png'],
      selector: 'button.attach',
      timeout: 5000,
      userId: 'u1',
    });
    expect(spec.body.tabId).toBeUndefined();
  });

  test('upload body userId comes from the session context, not tool args', () => {
    const spec = buildRequest('upload', { tabId: 't1', path: '/uploads/a.pdf', userId: 'other' }, CTX);
    expect(spec.body.userId).toBe('u1');
  });

  test('evaluate body is exactly { userId, expression }', () => {
    const spec = buildRequest('evaluate_js', { tabId: 't1', expression: 'document.title' }, CTX);
    expect(spec.body).toEqual({ userId: 'u1', expression: 'document.title' });
  });

  test('evaluate forwards timeoutMs when given', () => {
    const spec = buildRequest('evaluate_js', { tabId: 't1', expression: '1', timeoutMs: 60000 }, CTX);
    expect(spec.body).toEqual({ userId: 'u1', expression: '1', timeoutMs: 60000 });
  });

  test('import_cookies is NOT synchronous (must use buildCookieRequest)', () => {
    expect(() => buildRequest('import_cookies', {}, CTX)).toThrow(/buildCookieRequest/);
  });

  test('scroll_element posts the element target through unchanged', () => {
    const spec = buildRequest('scroll_element', { tabId: 'T7', selector: '#late', frameSelector: 'iframe.viewer', block: 'end' }, CTX);
    expect(spec.method).toBe('POST');
    expect(spec.path).toBe('/tabs/T7/scroll/element');
    expect(spec.body).toEqual({
      userId: 'u1',
      selector: '#late',
      frameSelector: 'iframe.viewer',
      block: 'end',
    });
  });

  test('resolve_blobs omits blobUrls so the page is scanned', () => {
    expect(buildRequest('resolve_blobs', { tabId: 'T7' }, CTX).body).toEqual({ userId: 'u1' });
    const withUrls = buildRequest('resolve_blobs', { tabId: 'T7', blobUrls: ['blob:https://x/1'] }, CTX);
    expect(withUrls.path).toBe('/tabs/T7/resolve-blobs');
    expect(withUrls.body).toEqual({ userId: 'u1', blobUrls: ['blob:https://x/1'] });
  });

  test('images forwards kind to the query string', () => {
    const spec = buildRequest('images', { tabId: 'T7', kind: 'script', limit: 40 }, CTX);
    expect(spec.path).toContain('/tabs/T7/images?');
    expect(new URL(spec.path, BASE).searchParams.get('kind')).toBe('script');
    expect(new URL(spec.path, BASE).searchParams.get('limit')).toBe('40');
    expect(new URL(spec.path, BASE).searchParams.get('userId')).toBe('u1');
  });

  test('unknown tool throws', () => {
    expect(() => buildRequest('bogus_tool', {}, CTX)).toThrow(/Unknown tool/);
  });
});

// --- authHeaders: accessKey vs apiKey vs none -------------------------------
describe('authHeaders', () => {
  test('accessKey present → Bearer accessKey', () => {
    expect(authHeaders({ auth: 'accessKey' }, cfg())).toEqual({
      Authorization: 'Bearer ACCESS-KEY',
    });
  });
  test('accessKey absent on ungated server → no header (pass-through)', () => {
    expect(authHeaders({ auth: 'accessKey' }, cfg({ accessKey: '' }))).toEqual({});
  });
  test('apiKey → Bearer apiKey', () => {
    expect(authHeaders({ auth: 'apiKey' }, cfg())).toEqual({
      Authorization: 'Bearer API-KEY',
    });
  });
  test('none → empty', () => {
    expect(authHeaders({ auth: 'none' }, cfg())).toEqual({});
  });
});

// --- adaptResponse: content-block shaping -----------------------------------
describe('adaptResponse', () => {
  test('json → single text block', () => {
    const spec = { responseKind: 'json' };
    const c = adaptResponse(spec, { ok: true });
    expect(c).toHaveLength(1);
    expect(c[0].type).toBe('text');
    expect(JSON.parse(c[0].text)).toEqual({ ok: true });
  });
  test('snapshot → text block + screenshot image block', () => {
    const spec = { responseKind: 'snapshot' };
    const c = adaptResponse(spec, { url: 'u', snapshot: 's', screenshot: { data: 'IMG', mimeType: 'image/png' } });
    expect(c).toHaveLength(2);
    expect(c[0].type).toBe('text');
    expect(c[1]).toEqual({ type: 'image', data: 'IMG', mimeType: 'image/png' });
    expect(JSON.parse(c[0].text).screenshot).toBeUndefined();
  });
  test('snapshot without screenshot → text only', () => {
    const c = adaptResponse({ responseKind: 'snapshot' }, { snapshot: 's' });
    expect(c).toHaveLength(1);
  });
  test('image → passes the prebuilt image block through', () => {
    const block = { type: 'image', data: 'IMG', mimeType: 'image/png' };
    expect(adaptResponse({ responseKind: 'image' }, block)).toEqual([block]);
  });
  test('cookie import → surfaces imported count', () => {
    const spec = { responseKind: 'json', meta: { imported: 3, userId: 'u1' } };
    const c = adaptResponse(spec, { ok: true });
    expect(JSON.parse(c[0].text)).toEqual({ imported: 3, userId: 'u1', result: { ok: true } });
  });
});

// --- fetchSpec: wire-level behavior with a mocked REST server ----------------
describe('fetchSpec (mock REST)', () => {
  test('attaches accessKey bearer to an accessKey request', async () => {
    let seen;
    installFetch([
      { match: (r) => r.method === 'POST' && r.path === '/tabs', respond: (r) => { seen = r; return { body: { tabId: 't1' } }; } },
    ]);
    const spec = buildRequest('create_tab', { url: 'https://x.com' }, CTX);
    await fetchSpec(BASE, spec, cfg());
    expect(seen.headers.Authorization).toBe('Bearer ACCESS-KEY');
    expect(JSON.parse(seen.body)).toEqual({ url: 'https://x.com', userId: 'u1', sessionKey: 'default' });
  });

  test('omits Authorization when server has no accessKey', async () => {
    let seen;
    installFetch([{ match: (r) => r.method === 'GET' && r.path === '/tabs?userId=u1', respond: (r) => { seen = r; return { body: [] }; } }]);
    await fetchSpec(BASE, buildRequest('list_tabs', {}, CTX), cfg({ accessKey: '' }));
    expect(seen.headers.Authorization).toBeUndefined();
  });

  test('throws on non-2xx with status + body', async () => {
    installFetch([{ match: () => true, respond: () => ({ status: 403, body: { error: 'Forbidden' } }) }]);
    await expect(fetchSpec(BASE, buildRequest('list_tabs', {}, CTX), cfg())).rejects.toThrow(/403/);
  });

  test('screenshot decodes image bytes to a base64 image block', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    installFetch([
      { match: (r) => r.method === 'GET' && r.path === '/tabs/t1/screenshot?userId=u1', respond: () => ({ headers: { 'content-type': 'image/png' }, buffer: pngBytes }) },
    ]);
    const out = await fetchSpec(BASE, buildRequest('screenshot', { tabId: 't1' }, CTX), cfg());
    expect(out).toMatchObject({ type: 'image', mimeType: 'image/png' });
    expect(out.data).toBe(pngBytes.toString('base64'));
  });

  test('full-page screenshot sends fullPage=true and decodes the image', async () => {
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
    let seen;
    installFetch([
      {
        match: (r) => r.method === 'GET' && r.path === '/tabs/t1/screenshot?userId=u1&fullPage=true',
        respond: (r) => { seen = r; return { headers: { 'content-type': 'image/png' }, buffer: pngBytes }; },
      },
    ]);
    const out = await fetchSpec(BASE, buildRequest('screenshot', { tabId: 't1', fullPage: true }, CTX), cfg());
    expect(seen.headers.Authorization).toBe('Bearer ACCESS-KEY');
    expect(out).toEqual({ type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' });
  });

  test('screenshot that returns JSON (error with 200) is not base64-encoded', async () => {
    installFetch([
      { match: () => true, respond: () => ({ headers: { 'content-type': 'application/json' }, body: { error: 'tab closed' } }) },
    ]);
    await expect(fetchSpec(BASE, buildRequest('screenshot', { tabId: 't1' }, CTX), cfg())).rejects.toThrow(/Screenshot failed/);
  });
});

// --- runTool end-to-end: a few representative tools -------------------------
describe('runTool (end-to-end)', () => {
  test('a per-call userId and sessionKey replace the host defaults and stay out of the body', async () => {
    let seen;
    installFetch([{ match: (r) => r.method === 'POST' && r.path === '/tabs/t1/evaluate', respond: (r) => { seen = r; return { body: { ok: true } }; } }]);
    const allowed = cfg({ allowedUserIds: ['shared'] });
    await runTool('evaluate_js', { tabId: 't1', expression: '1', userId: 'shared' }, CTX, BASE, allowed);
    expect(JSON.parse(seen.body)).toEqual({ userId: 'shared', expression: '1' });
    installFetch([{ match: (r) => r.method === 'POST' && r.path === '/tabs', respond: (r) => { seen = r; return { body: { tabId: 't2' } }; } }]);
    await runTool('create_tab', { url: 'https://x.com', userId: 'shared', sessionKey: 's2' }, CTX, BASE, allowed);
    expect(JSON.parse(seen.body)).toEqual({ url: 'https://x.com', userId: 'shared', sessionKey: 's2' });
    expect(TOOL_DEFS.every((t) => t.inputSchema.properties.userId && !t.inputSchema.required.includes('userId'))).toBe(true);
  });

  test('a long evaluate starts a server job and waits for it in short polls', async () => {
    const seen = [];
    let polls = 0;
    installFetch([
      { match: (r) => r.method === 'POST' && r.path === '/tabs/t1/evaluate', respond: (r) => { seen.push(JSON.parse(r.body)); return { status: 202, body: { jobId: 'j1', state: 'running' } }; } },
      { match: (r) => r.method === 'GET' && r.path === '/tabs/t1/evaluate/j1?userId=u1&waitMs=60000',
        respond: () => (++polls < 2 ? { body: { jobId: 'j1', state: 'running' } } : { body: { ok: true, jobId: 'j1', state: 'done', result: 7 } }) },
    ]);
    const { payload } = await runTool('evaluate_js', { tabId: 't1', expression: 'x', timeoutMs: 600000 }, CTX, BASE, cfg());
    expect(seen[0]).toEqual({ userId: 'u1', expression: 'x', timeoutMs: 600000, async: true });
    expect(payload.result).toBe(7);
    expect(polls).toBe(2);
  });

  test('a long evaluate that times out on the server throws 504 evaluate_timeout', async () => {
    installFetch([
      { match: (r) => r.method === 'POST', respond: () => ({ status: 202, body: { jobId: 'j1', state: 'running' } }) },
      { match: (r) => r.method === 'GET', respond: () => ({ body: { jobId: 'j1', state: 'timeout', code: 'evaluate_timeout', tabKept: true } }) },
    ]);
    await expect(runTool('evaluate_js', { tabId: 't1', expression: 'x', timeoutMs: 60000 }, CTX, BASE, cfg()))
      .rejects.toThrow(/^504: .*evaluate_timeout/);
  });

  test('a job still running past timeoutMs plus grace stops waiting with 504', async () => {
    let now = 1_000_000;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      installFetch([
        { match: (r) => r.method === 'POST', respond: () => ({ status: 202, body: { jobId: 'j1', state: 'running' } }) },
        { match: (r) => r.method === 'GET', respond: () => { now += 60000; return { body: { jobId: 'j1', state: 'running' } }; } },
      ]);
      await expect(runTool('evaluate_js', { tabId: 't1', expression: 'x', timeoutMs: 60000 }, CTX, BASE, cfg()))
        .rejects.toThrow(/^504: .*evaluate_timeout.*past its deadline/);
    } finally {
      Date.now = realNow;
    }
  });

  test('a server without jobs answers the start request directly', async () => {
    installFetch([{ match: (r) => r.method === 'POST', respond: () => ({ body: { ok: true, result: 3 } }) }]);
    const { payload } = await runTool('evaluate_js', { tabId: 't1', expression: 'x', timeoutMs: 60000 }, CTX, BASE, cfg());
    expect(payload).toEqual({ ok: true, result: 3 });
  });

  test('a per-call userId outside CAMOFOX_MCP_USER_IDS is refused before any request', async () => {
    installFetch([]);
    await expect(runTool('evaluate_js', { tabId: 't1', expression: '1', userId: 'shared' }, CTX, BASE, cfg()))
      .rejects.toThrow(/not in CAMOFOX_MCP_USER_IDS/);
    installFetch([{ match: () => true, respond: () => ({ body: { ok: true } }) }]);
    await expect(runTool('evaluate_js', { tabId: 't1', expression: '1', userId: 'u1' }, CTX, BASE, cfg())).resolves.toBeTruthy();
  });

  test('create_tab round-trips through the real REST shape', async () => {
    installFetch([{ match: (r) => r.method === 'POST' && r.path === '/tabs', respond: () => ({ body: { tabId: 't9', url: 'https://x.com' } }) }]);
    const { spec, payload } = await runTool('create_tab', { url: 'https://x.com' }, CTX, BASE, cfg());
    expect(payload).toEqual({ tabId: 't9', url: 'https://x.com' });
    const content = adaptResponse(spec, payload);
    expect(content[0].type).toBe('text');
  });

  test('snapshot splits the embedded screenshot into an image block', async () => {
    installFetch([
      { match: (r) => r.method === 'GET' && r.path.startsWith('/tabs/t1/snapshot'), respond: () => ({ body: { url: 'u', snapshot: 's', screenshot: { data: 'IMG', mimeType: 'image/png' } } }) },
    ]);
    const { spec, payload } = await runTool('snapshot', { tabId: 't1' }, CTX, BASE, cfg());
    const content = adaptResponse(spec, payload);
    expect(content).toHaveLength(2);
    expect(content[1]).toMatchObject({ type: 'image', data: 'IMG' });
  });

  test('upload POSTs the REST upload body with accessKey bearer', async () => {
    let seen;
    installFetch([
      {
        match: (r) => r.method === 'POST' && r.path === '/tabs/t1/upload',
        respond: (r) => { seen = r; return { body: { ok: true, attached: ['/uploads/a.pdf'], via: 'input' } }; },
      },
    ]);
    const { spec, payload } = await runTool('upload', { tabId: 't1', path: '/uploads/a.pdf', ref: 'e3' }, CTX, BASE, cfg());
    expect(seen.headers.Authorization).toBe('Bearer ACCESS-KEY');
    expect(JSON.parse(seen.body)).toEqual({ path: '/uploads/a.pdf', ref: 'e3', userId: 'u1' });
    expect(JSON.parse(adaptResponse(spec, payload)[0].text)).toEqual({ ok: true, attached: ['/uploads/a.pdf'], via: 'input' });
  });

  test('upload surfaces REST validation errors', async () => {
    installFetch([
      { match: (r) => r.path === '/tabs/t1/upload', respond: () => ({ status: 400, body: { error: 'path resolves outside the upload directory' } }) },
    ]);
    await expect(
      runTool('upload', { tabId: 't1', path: '/etc/passwd' }, CTX, BASE, cfg())
    ).rejects.toThrow(/400: .*outside the upload directory/);
  });
});

// --- Cookie import: the core contract fix ----------------------------------
// Reviewer: MCP previously POSTed { cookiesPath } but the REST route requires a
// parsed { cookies: [...] } payload. This proves the MCP path now parses the
// Netscape file locally (like OpenClaw) and sends { cookies } + Bearer apiKey.
describe('cookie import contract', () => {
  let tmpDir;
  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'camofox-browser-mcp-'));
  });
  afterEach(() => {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  });

  const NETSCAPE = [
    '# Netscape HTTP Cookie File',
    '#HttpOnly_.example.com\tTRUE\t/\tTRUE\t9999999999\tsess\tabc123',
    '.other.com\tTRUE\t/\tFALSE\t0\tunwanted\tnope',
  ].join('\n');

  test('parses Netscape locally and sends { cookies } body with apiKey bearer', async () => {
    fs.writeFileSync(path.join(tmpDir, 'cookies.txt'), NETSCAPE);
    let seen;
    installFetch([
      {
        match: (r) => r.method === 'POST' && r.path === '/sessions/u1/cookies',
        respond: (r) => { seen = r; return { body: { ok: true, userId: 'u1', count: 1 } }; },
      },
    ]);
    const { spec, payload } = await runTool(
      'import_cookies',
      { cookiesPath: 'cookies.txt', domainSuffix: 'example.com' },
      CTX,
      BASE,
      cfg({ cookiesDir: tmpDir })
    );
    // REST route receives the PARSED cookie array, never a path.
    expect(spec.body.cookies).toEqual([
      expect.objectContaining({ name: 'sess', value: 'abc123', domain: '.example.com', httpOnly: true, secure: true }),
    ]);
    expect(spec.body.cookiesPath).toBeUndefined();
    expect(spec.auth).toBe('apiKey');
    expect(seen.headers.Authorization).toBe('Bearer API-KEY');
    expect(JSON.parse(seen.body)).toEqual({ cookies: spec.body.cookies });
    // Response surfaces the parsed count.
    expect(JSON.parse(adaptResponse(spec, payload)[0].text).imported).toBe(1);
  });

  test('throws when CAMOFOX_API_KEY is unset (cookie import disabled)', async () => {
    await expect(
      buildCookieRequest({ cookiesPath: 'cookies.txt' }, CTX, cfg({ apiKey: '' }))
    ).rejects.toThrow(/CAMOFOX_API_KEY/);
  });

  test('rejects cookiesPath outside the cookies directory (path traversal)', async () => {
    await expect(
      buildCookieRequest({ cookiesPath: '../escape.txt' }, CTX, cfg({ cookiesDir: tmpDir }))
    ).rejects.toThrow(/within the cookies directory/);
  });
});

// --- Cross-host equivalence: every tool name resolves via both entry points --
describe('host equivalence', () => {
  test('every tool name is buildable and listed', () => {
    for (const name of TOOL_NAMES) {
      if (name === 'import_cookies') {
        expect(() => buildRequest(name, {}, CTX)).toThrow(/buildCookieRequest/);
      } else {
        expect(() => buildRequest(name, { tabId: 't1', url: 'u', expression: 'e', text: 'x', direction: 'down' }, CTX)).not.toThrow();
      }
    }
  });
});

// --- Composite tools --------------------------------------------------------
describe('composite tools', () => {
  const run = (name, args) => runTool(name, args, CTX, BASE, cfg());

  test('batch_click keeps going after a failed click', async () => {
    const seen = [];
    installFetch([
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/click',
        respond: (req) => {
          const { ref } = JSON.parse(req.body);
          seen.push(ref);
          if (ref === 'e2') return { status: 500, body: { error: 'element detached' } };
          return { body: { ok: true, navigated: ref === 'e3' } };
        },
      },
    ]);
    const { payload } = await run('batch_click', {
      tabId: 'T1',
      delayMs: 0,
      clicks: [{ ref: 'e1' }, { ref: 'e2' }, { ref: 'e3' }],
    });
    expect(seen).toEqual(['e1', 'e2', 'e3']);
    expect(payload).toMatchObject({ clicked: 2, failed: 1 });
    expect(payload.results[1]).toMatchObject({
      ok: false,
      target: 'e2',
      error: expect.stringContaining('element detached'),
    });
    expect(payload.results[2]).toMatchObject({ ok: true, navigated: true });
  });

  test('batch_click refuses an empty list and more than 10 clicks', async () => {
    await expect(run('batch_click', { tabId: 'T1', clicks: [] })).rejects.toThrow(/non-empty/);
    await expect(
      run('batch_click', { tabId: 'T1', clicks: Array.from({ length: 11 }, () => ({ ref: 'e1' })) }),
    ).rejects.toThrow(/at most 10/);
  });

  test('fill_form types every field then clicks submit', async () => {
    const calls = [];
    installFetch([
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/type',
        respond: (req) => {
          calls.push(['type', JSON.parse(req.body).text]);
          return { body: { ok: true } };
        },
      },
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/click',
        respond: (req) => {
          calls.push(['click', JSON.parse(req.body).ref]);
          return { body: { ok: true } };
        },
      },
    ]);
    const { payload } = await run('fill_form', {
      tabId: 'T1',
      fields: [
        { ref: 'e1', text: 'ada' },
        { ref: 'e2', text: 'lovelace' },
      ],
      submit: { ref: 'e3' },
    });
    expect(calls).toEqual([['type', 'ada'], ['type', 'lovelace'], ['click', 'e3']]);
    expect(payload).toMatchObject({ filled: 2, total: 2, submitted: true });
  });

  test('fill_form stops at the first field that refuses the text', async () => {
    const seen = [];
    installFetch([
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/type',
        respond: (req) => {
          const { text } = JSON.parse(req.body);
          seen.push(text);
          return text === 'nope' ? { status: 400, body: { error: 'stale ref' } } : { body: { ok: true } };
        },
      },
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/click',
        respond: () => {
          seen.push('submit');
          return { body: { ok: true } };
        },
      },
    ]);
    const { payload } = await run('fill_form', {
      tabId: 'T1',
      fields: [
        { ref: 'e1', text: 'ok' },
        { ref: 'e2', text: 'nope' },
        { ref: 'e3', text: 'never typed' },
      ],
      submit: { ref: 'e4' },
    });
    expect(seen).toEqual(['ok', 'nope']);
    expect(payload).toMatchObject({ filled: 1, total: 3, submitted: false });
  });

  test('type_and_submit presses Enter unless told otherwise', async () => {
    const bodies = [];
    installFetch([
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/type',
        respond: (req) => {
          bodies.push(JSON.parse(req.body));
          return { body: { ok: true } };
        },
      },
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/press',
        respond: (req) => {
          bodies.push(JSON.parse(req.body));
          return { body: { ok: true } };
        },
      },
    ]);
    const { payload } = await run('type_and_submit', { tabId: 'T1', ref: 'e1', text: 'query' });
    expect(payload).toEqual({ tabId: 'T1', typed: true, key: 'Enter' });
    expect(bodies[0]).toMatchObject({ ref: 'e1', text: 'query' });
    expect(bodies[1]).toMatchObject({ key: 'Enter' });
  });

  test('wait_for_text polls until the text lands', async () => {
    let probes = 0;
    installFetch([
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/evaluate',
        respond: () => {
          probes += 1;
          return { body: { ok: true, result: probes >= 2 } };
        },
      },
    ]);
    const { payload } = await run('wait_for_text', { tabId: 'T1', text: 'Sign in', timeout: 3000 });
    expect(payload).toMatchObject({ found: true });
    expect(probes).toBeGreaterThanOrEqual(2);
  });

  test('wait_for_text times out with an actionable message', async () => {
    installFetch([
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/evaluate',
        respond: () => ({ body: { ok: true, result: false } }),
      },
    ]);
    await expect(run('wait_for_text', { tabId: 'T1', text: 'never', timeout: 1000 })).rejects.toThrow(
      /Timed out after 1000ms waiting for text "never"/,
    );
  });

  test('wait_for_selector quotes the selector into the probe expression', async () => {
    let expression;
    installFetch([
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/evaluate',
        respond: (req) => {
          expression = JSON.parse(req.body).expression;
          return { body: { ok: true, result: true } };
        },
      },
    ]);
    await run('wait_for_selector', { tabId: 'T1', selector: '#results li[lang="en"]' });
    // The selector travels as a JSON string literal, so embedded quotes are escaped.
    expect(expression).toContain(JSON.stringify('#results li[lang="en"]'));
    expect(expression).toMatch(/document\.querySelector\(/);
  });

  test('navigate_and_snapshot settles, optionally waits, and reads without a screenshot', async () => {
    const paths = [];
    installFetch([
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/navigate',
        respond: () => {
          paths.push('navigate');
          return { body: { ok: true, url: 'https://x.test/a' } };
        },
      },
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/wait',
        respond: () => {
          paths.push('wait');
          return { body: { ok: true } };
        },
      },
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/evaluate',
        respond: () => {
          paths.push('probe');
          return { body: { ok: true, result: true } };
        },
      },
      {
        match: (req) => req.method === 'GET' && req.path.startsWith('/tabs/T1/snapshot'),
        respond: (req) => {
          paths.push(req.path);
          return { body: { url: 'https://x.test/a', snapshot: 'heading hi', refsCount: 3, truncated: false } };
        },
      },
    ]);
    const { payload } = await run('navigate_and_snapshot', {
      tabId: 'T1',
      url: 'https://x.test/a',
      waitForText: 'hi',
    });
    expect(paths[0]).toBe('navigate');
    expect(paths[1]).toBe('wait');
    expect(paths[2]).toBe('probe');
    expect(paths[3]).toContain('includeScreenshot=false');
    expect(payload).toMatchObject({ url: 'https://x.test/a', snapshot: 'heading hi', refsCount: 3 });
  });

  test('scroll_and_snapshot settles before reading the page', async () => {
    const steps = [];
    installFetch([
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/scroll',
        respond: (req) => {
          steps.push(JSON.parse(req.body));
          return { body: { ok: true } };
        },
      },
      {
        match: (req) => req.method === 'GET' && req.path.startsWith('/tabs/T1/snapshot'),
        respond: () => {
          steps.push('snapshot');
          return { body: { snapshot: 'page two', refsCount: 7 } };
        },
      },
    ]);
    const { payload } = await run('scroll_and_snapshot', { tabId: 'T1', direction: 'down', amount: 800, waitMs: 0 });
    expect(steps[0]).toMatchObject({ direction: 'down', amount: 800 });
    expect(steps[1]).toBe('snapshot');
    expect(payload).toMatchObject({ scrolled: { direction: 'down', amount: 800 }, snapshot: 'page two', refsCount: 7 });
  });

  test('web_search routes through the engine macro and returns the results page', async () => {
    const bodies = [];
    installFetch([
      {
        match: (req) => req.method === 'POST' && req.path === '/tabs/T1/navigate',
        respond: (req) => {
          bodies.push(JSON.parse(req.body));
          return { body: { ok: true } };
        },
      },
      { match: (req) => req.method === 'POST' && req.path === '/tabs/T1/wait', respond: () => ({ body: { ok: true } }) },
      {
        match: (req) => req.method === 'GET' && req.path.startsWith('/tabs/T1/snapshot'),
        respond: () => ({ body: { url: 'https://x.test/search', snapshot: 'results', refsCount: 12 } }),
      },
    ]);
    const { payload } = await run('web_search', { tabId: 'T1', engine: 'google', query: 'camofox' });
    expect(bodies[0]).toMatchObject({ macro: '@google_search', query: 'camofox' });
    expect(payload).toMatchObject({ url: 'https://x.test/search', snapshot: 'results', refsCount: 12 });
    await expect(run('web_search', { tabId: 'T1', engine: 'nope', query: 'x' })).rejects.toThrow(
      /unknown search engine/,
    );
  });
});
