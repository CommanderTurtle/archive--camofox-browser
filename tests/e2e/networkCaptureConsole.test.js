/**
 * End-to-end proof for the ported network capture, HAR export and console
 * buffers (adapted from the CamoFox 2.5.0 line's tests/e2e/network-capture.test.js).
 *
 * Runs against the single server that tests/e2e/globalSetup.js shares across the
 * lane, which does not enable CAMOFOX_NETWORK_BODY_CAPTURE / _INTERCEPTION, so the
 * operator gates are asserted here as well as the recording itself. The fixture
 * site is local to this file: it needs a redirect chain, a frame, a failing
 * request and a secret that must never reach a record.
 */

import { afterAll, beforeAll, describe, expect, test } from '@jest/globals';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { createClient } from '../helpers/client.js';
import { getSharedEnv } from './sharedEnv.js';

const SECRET = 'e2e-network-capture-secret';

let serverUrl;
let client;
// Every other e2e file in this lane works under the per-client random user, so
// the capture calls here use the same user as the tab helper instead of a fixed
// name -- a fixed name makes client.closeTab/navigate look tabs up under another
// user and report "Tab no longer exists".
let userId;
let sessionKey;
let fixture;
let base;

async function api(method, path, { body, key } = {}) {
  const response = await fetch(`${serverUrl}${path}`, {
    method,
    headers: {
      'content-type': 'application/json',
      ...(key ? { 'x-camofox-network-key': key } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return { status: response.status, headers: response.headers, data: text ? JSON.parse(text) : null };
}

const open = (path, options = {}, key) => api('POST', '/tabs', {
  key,
  body: { userId, sessionKey, url: `${base}${path}`, ...options },
});

const list = (key, extra = '') => api('GET', `/network/requests?userId=${userId}${extra}`, { key });

async function waitFor(predicate, attempts = 60, delayMs = 250) {
  for (let attempt = 0; attempt < attempts; attempt++) {
    if (await predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, delayMs));
  }
  return false;
}

beforeAll(async () => {
  serverUrl = getSharedEnv().serverUrl;
  client = createClient(serverUrl);
  userId = client.userId;
  sessionKey = client.sessionKey;

  fixture = createServer((req, res) => {
    const url = new URL(req.url, 'http://localhost');
    const path = url.pathname;
    if (path === '/redirect') {
      res.writeHead(302, { Location: `/page?auth=${SECRET}`, 'Set-Cookie': `sid=${SECRET}` });
      res.end();
    } else if (path === '/page') {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<script>
fetch("/missing?auth=${SECRET}", { headers: { Authorization: "Bearer ${SECRET}" } }).catch(() => {});
fetch("/disconnect").catch(() => {});
</script><iframe src="/frame"></iframe>`);
    } else if (path === '/console-page') {
      res.setHeader('Content-Type', 'text/html');
      res.end(`<script>
console.log("e2e console ok");
console.warn("e2e console careful");
console.error("e2e console bad");
setTimeout(() => { window.__probe = fetch("/missing").then(r => r.status); }, 0);
setTimeout(() => { null.e2eBoom; }, 30);
</script>`);
    } else if (path === '/frame') {
      res.end('frame');
    } else if (path === '/missing') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end(SECRET);
    } else if (path === '/disconnect') {
      req.socket.destroy();
    } else {
      res.end('fixture');
    }
  });
  fixture.listen(0, '127.0.0.1');
  await once(fixture, 'listening');
  base = `http://127.0.0.1:${fixture.address().port}`;
}, 60_000);

afterAll(async () => {
  await client?.cleanup();
  if (fixture?.listening) await new Promise((resolve) => fixture.close(resolve));
});

describe('network capture over the wire', () => {
  let tabId;
  let key;

  test('records navigation, redirect, frame, XHR and failures without leaking the secret', async () => {
    const created = await open('/redirect?auth=' + SECRET, { networkCapture: { scope: 'session' } });
    expect(created.status).toBe(200);
    ({ tabId, networkKey: key } = created.data);
    expect(key).toMatch(/^[a-zA-Z0-9_-]{43}$/);

    const settled = await waitFor(async () => {
      const { requests } = (await list(key)).data;
      return requests.some((item) => item.url.endsWith('/disconnect') && item.state === 'failed')
        && requests.some((item) => item.url.endsWith('/missing') && item.state === 'finished')
        && requests.some((item) => item.url.endsWith('/frame'));
    });
    expect(settled).toBe(true);

    const { requests, state, dropped } = (await list(key)).data;
    expect(state).toBe('recording');
    expect(dropped).toBe(0);
    // Captures are ephemeral; a cached page of them would mislead an agent.
    expect((await list(key)).headers.get('cache-control')).toBe('no-store');

    const initial = requests.find((item) => item.url === `${base}/redirect`);
    expect(initial).toMatchObject({ tabId, status: 302, state: 'finished' });
    expect(requests).toEqual(expect.arrayContaining([
      expect.objectContaining({ url: `${base}/page`, redirectedFrom: initial.id, status: 200 }),
      expect.objectContaining({ url: `${base}/missing`, state: 'finished', status: 404 }),
      expect.objectContaining({ url: `${base}/frame` }),
      expect.objectContaining({ url: `${base}/disconnect`, state: 'failed' }),
    ]));
    // The failure carries a machine-readable code, not a prose message.
    const failed = requests.find((item) => item.url.endsWith('/disconnect'));
    expect(failed.failure).toMatch(/^(NS_(ERROR|BINDING)_[A-Z0-9_]+|net::ERR_[A-Z0-9_]+)$/);

    // Query strings, cookies, Authorization headers and the path's secret value are
    // all gone from every record.
    const serialized = JSON.stringify(requests);
    expect(serialized).not.toContain(SECRET);
    expect(serialized).not.toContain('sid=');
    expect(requests.every((item) => !item.url.includes('?'))).toBe(true);

    const har = await api('GET', `/network/har?userId=${userId}`, { key });
    expect(har.headers.get('content-disposition')).toContain('camofox-network.har');
    expect(har.data.log.version).toBe('1.2');
    expect(har.data.log.creator.name).toBe('CamoFox Browser');
    expect(har.data.log.entries.length).toBe(requests.length);
    expect(har.data.log.entries.every((entry) => entry._camofox && entry.request.queryString.length === 0)).toBe(true);
    expect(JSON.stringify(har.data)).not.toContain(SECRET);

    // Detail route agrees with the list, page by page.
    const firstPage = (await list(key, '&limit=1')).data;
    expect(firstPage.nextCursor).toBe(firstPage.requests[0].id);
    const detail = await api('GET', `/network/requests/${firstPage.nextCursor}?userId=${userId}`, { key });
    expect(detail.data).toEqual(firstPage.requests[0]);
  }, 120_000);

  test('the capture key is the credential: other users, no key and bad pagination all fail', async () => {
    expect((await api('GET', `/network/requests?userId=someone-else`, { key })).status).toBe(404);
    expect((await list()).status).toBe(404);
    expect((await list(key, '&limit=51')).status).toBe(400);
    expect((await list(key, '&limit=abc')).status).toBe(400);
    expect((await api('GET', `/network/requests/0?userId=${userId}`, { key })).status).toBe(400);
    expect((await api('GET', `/network/requests/99999?userId=${userId}`, { key })).status).toBe(404);
    expect((await api('GET', '/network/capabilities')).status).toBe(200);
  });

  test('a session capture covers its sessionKey only', async () => {
    const outsider = await open('/excluded', { sessionKey: 'other-session' });
    expect(outsider.status).toBe(200);

    const wrongGroup = await open('/wrong-group', { sessionKey: 'other-session', networkCapture: { scope: 'session', join: true } }, key);
    expect(wrongGroup.status).toBe(404);

    const member = await open('/included', { networkCapture: { scope: 'session', join: true } }, key);
    expect(member.status).toBe(200);
    expect(member.data.networkKey).toBe(key);

    const joined = await waitFor(async () => {
      const { requests } = (await list(key)).data;
      return requests.some((item) => item.url.endsWith('/included') && item.tabId === member.data.tabId);
    });
    expect(joined).toBe(true);

    const { requests } = (await list(key)).data;
    expect(requests.some((item) => item.url.endsWith('/excluded'))).toBe(false);
    await client.closeTab(member.data.tabId);
    await client.closeTab(outsider.data.tabId);
  }, 120_000);

  test('response bodies and interception stay behind their operator flags', async () => {
    const capabilities = (await api('GET', '/network/capabilities')).data;
    expect(capabilities.captureVersion).toBe(1);
    expect(capabilities.har).toBe(true);

    const bodies = await open('/page', { networkCapture: { scope: 'tab', captureBodies: true } });
    expect(bodies.status).toBe(capabilities.bodyCapture ? 200 : 403);
    if (!capabilities.bodyCapture) expect(bodies.data.error).toMatch(/body capture is disabled/);

    const rules = [{ url: `${base}/missing`, method: 'GET', action: 'abort' }];
    const intercept = await api('PUT', `/network/intercept?userId=${userId}`, { key, body: { rules } });
    if (capabilities.interception) {
      // Builds whose Juggler implements Network.setRequestInterception accept the
      // rules; the rest answer 501 and stop advertising the capability.
      expect([200, 501]).toContain(intercept.status);
      if (intercept.status === 501) {
        expect(intercept.data.error).toMatch(/not supported by this Camoufox build/);
        expect((await api('GET', '/network/capabilities')).data.interception).toBe(false);
      }
    } else {
      expect(intercept.status).toBe(403);
      expect(intercept.data.error).toMatch(/interception is disabled/);
    }

    // Rule bodies are only parsed once the operator gate is open.
    const malformed = await api('PUT', `/network/intercept?userId=${userId}`, {
      key,
      body: { rules: [{ url: 'not-a-url', method: 'GET', action: 'fulfill', status: 200, contentType: 'text/plain', body: 'x' }] },
    });
    expect(malformed.status).toBe(capabilities.interception ? 400 : 403);
  }, 120_000);

  test('stop freezes the record but keeps it readable', async () => {
    const stopped = await api('POST', `/network/capture/stop?userId=${userId}`, { key });
    expect(stopped.data).toEqual({ state: 'stopped' });
    const before = (await list(key)).data;
    expect(before.state).toBe('stopped');

    const nav = await client.navigate(tabId, `${base}/page`);
    expect(nav.tabId).toBe(tabId);
    const after = (await list(key)).data;
    expect(after.requests.length).toBe(before.requests.length);

    const restarted = await api('POST', `/network/capture/start?userId=${userId}`, { key });
    expect(restarted.status).toBe(409);
    expect(restarted.data.error).toMatch(/has stopped/);
  }, 120_000);
});

describe('console and page errors over the wire', () => {
  let tabId;

  test('console messages, the error filter and page errors come from the live page', async () => {
    const created = await open('/console-page');
    expect(created.status).toBe(200);
    tabId = created.data.tabId;

    const settled = await waitFor(async () => {
      const { errors } = (await api('GET', `/tabs/${tabId}/errors?userId=${userId}`)).data;
      return errors.length > 0;
    });
    expect(settled).toBe(true);

    const all = (await api('GET', `/tabs/${tabId}/console?userId=${userId}`)).data;
    const texts = all.messages.map((message) => message.text);
    expect(texts).toEqual(expect.arrayContaining(['e2e console ok', 'e2e console careful', 'e2e console bad']));
    const types = new Set(all.messages.map((message) => message.type));
    // console.log / console.warn / console.error map onto Playwright's types verbatim.
    expect(types.has('log') && types.has('warning') && types.has('error')).toBe(true);
    expect(all.messages.every((message) => typeof message.timestamp === 'number')).toBe(true);

    const errors = (await api('GET', `/tabs/${tabId}/errors?userId=${userId}`)).data;
    expect(errors.count).toBeGreaterThanOrEqual(1);
    expect(errors.errors.every((entry) => typeof entry.message === 'string' && entry.message.length > 0)).toBe(true);
    // Either the mirrored console error or the uncaught exception it collapses with.
    expect(errors.errors.some((entry) => entry.message.includes('e2e console bad') || entry.message.includes('e2eBoom'))).toBe(true);

    const onlyErrors = (await api('GET', `/tabs/${tabId}/console?userId=${userId}&type=error`)).data;
    expect(onlyErrors.messages.length).toBeGreaterThanOrEqual(1);
    expect(onlyErrors.messages.every((message) => message.type === 'error')).toBe(true);

    const missingTab = await api('GET', '/tabs/does-not-exist/console?userId=' + userId);
    expect(missingTab.status).toBe(404);

    const cleared = await api('POST', `/tabs/${tabId}/console/clear`, { body: { userId } });
    expect(cleared.status).toBe(200);
    expect(cleared.data.cleared).toBeGreaterThan(0);
    expect((await api('GET', `/tabs/${tabId}/console?userId=${userId}`)).data.messages).toEqual([]);
  }, 120_000);
});
