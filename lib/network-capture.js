// Opt-in per-tab / per-session network recording with HAR 1.2 export.
//
// Ported from the CamoFox 2.5.0 line (src/services/network-capture.ts). Only
// what the caller asked for is recorded, and every recorded field is a
// structural summary: URLs are reduced to their origin+path (no query, no
// credentials, no fragment) and headers are limited to content-* fields, so a
// capture can be handed to a model without leaking page data or cookies.

import { randomBytes } from 'node:crypto';
import { NetworkInterceptor } from './network-interception.js';

const LIMITS = {
  maxCaptures: 32,
  maxPages: 10,
  hardMaxEntries: 256,
  hardActiveMs: 15 * 60_000,
  stoppedMs: 5 * 60_000,
  maxUrlChars: 1024,
  maxSizeReads: 8,
  maxBodyBytes: 16 * 1024,
  maxCaptureBodyBytes: 64 * 1024,
};

const NETWORK_KEY = /^[A-Za-z0-9_-]{43}$/;
const METHODS = /^(GET|HEAD|POST|PUT|DELETE|CONNECT|OPTIONS|TRACE|PATCH)$/;
const MIME = /^[a-z0-9!#$&^_.+-]{1,40}\/[a-z0-9!#$&^_.+-]{1,60}$/;
const ENCODINGS = /^(?:br|gzip|deflate|identity|zstd)$/;
const FAILURE = /^(NS_(?:ERROR|BINDING)_[A-Z0-9_]{1,60}|net::ERR_[A-Z0-9_]{1,60})$/;
const TEXTUAL_MIME = /^(?:text\/(?:plain|html|csv)|application\/(?:json|[a-z0-9.+-]+\+json))$/;

export class NetworkError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

/** Validate the `networkCapture` request option; undefined means "no capture". */
export function parseNetworkOptions(value, userId, allowBodies = false) {
  if (value === undefined) return undefined;
  if (
    typeof userId !== 'string' || !userId.trim() || userId.length > 256 ||
    !value || typeof value !== 'object' || Array.isArray(value)
  ) throw new NetworkError(400, 'Invalid network capture options');

  const { scope = 'tab', start = true, join = false, captureBodies = false } = value;
  if (
    Object.keys(value).some((key) => !['scope', 'start', 'join', 'captureBodies'].includes(key)) ||
    (scope !== 'tab' && scope !== 'session') ||
    typeof start !== 'boolean' || typeof join !== 'boolean' || typeof captureBodies !== 'boolean' ||
    (join && (scope !== 'session' || !start || captureBodies))
  ) throw new NetworkError(400, 'Invalid network capture options');

  if (captureBodies && !allowBodies) throw new NetworkError(403, 'Network response body capture is disabled');
  return { scope, start, join, captureBodies };
}

/** env-style setting: positive integer clamped to the hard cap, else the cap. */
export function boundedSetting(value, fallback) {
  const parsed = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : 0;
  return parsed > 0 ? Math.min(parsed, fallback) : fallback;
}

/** Origin + path only, HTTP(S) only; undefined for anything else. */
export function redactNetworkUrl(raw) {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' && url.protocol !== 'http:') return undefined;
    url.username = '';
    url.password = '';
    url.search = '';
    url.hash = '';
    // Preserve a valid URL for HAR. An unusually large path falls back to its origin.
    return url.href.length <= LIMITS.maxUrlChars ? url.href : url.origin;
  } catch {
    return undefined;
  }
}

function validNumber(value) {
  return Number.isFinite(value) && value >= 0;
}

function safeMethod(method) {
  return METHODS.test(method) ? method : 'OTHER';
}

function safeMimeType(value) {
  const mimeType = value?.slice(0, 128).split(';', 1)[0].trim().toLowerCase();
  return mimeType && MIME.test(mimeType) ? mimeType : undefined;
}

function safeHeaders(headers) {
  const result = [];
  const mimeType = safeMimeType(headers['content-type']);
  if (mimeType) result.push({ name: 'content-type', value: mimeType });
  const length = headers['content-length'];
  if (length && /^\d{1,12}$/.test(length)) result.push({ name: 'content-length', value: length });
  const encoding = headers['content-encoding'];
  if (encoding && ENCODINGS.test(encoding)) result.push({ name: 'content-encoding', value: encoding });
  return result;
}

// Compare the unencoded, framed length with the browser's finished byte count
// before invoking the whole-buffer Playwright body API.
function bodyLength(response, headers, mimeType, maxBodyBytes) {
  const value = headers['content-length'];
  if (!value || !/^\d{1,5}$/.test(value) || headers['content-encoding'] !== undefined ||
    headers['transfer-encoding'] !== undefined || response.fromServiceWorker() ||
    response.status() < 200 || response.status() >= 300 ||
    !mimeType || !TEXTUAL_MIME.test(mimeType)) return undefined;
  const length = Number(value);
  return length > 0 && length <= maxBodyBytes ? length : undefined;
}

function safeFailure(value) {
  return value && FAILURE.test(value) ? value : 'REQUEST_FAILED';
}

/**
 * Build the capture registry for one server process.
 *
 * @param {{ maxEntries?: number, activeMs?: number, bodyCapture?: boolean,
 *           interception?: boolean, maxBodyBytes?: number,
 *           maxCaptureBodyBytes?: number }} settings already-resolved config
 */
export function createNetworkCaptureService(settings = {}) {
  const maxEntries = boundedSetting(settings.maxEntries, LIMITS.hardMaxEntries);
  const activeMs = boundedSetting(settings.activeMs, LIMITS.hardActiveMs);
  const maxBodyBytes = settings.maxBodyBytes ?? LIMITS.maxBodyBytes;
  const maxCaptureBodyBytes = settings.maxCaptureBodyBytes ?? LIMITS.maxCaptureBodyBytes;
  const bodyCapture = Boolean(settings.bodyCapture);
  const interception = Boolean(settings.interception);

  const captures = new Map();
  const attachedTabs = new Map();
  // Camofox's Juggler fork can reject Playwright's Network.setRequestInterception
  // (unknown `bypassServiceWorker`), which is a property of the browser build.
  // The first such failure stops the server from advertising interception.
  let interceptionUnsupported = false;
  // request.sizes() is a round trip per request; cap concurrent reads process-wide.
  let sizeReads = 0;

  class NetworkCapture {
    constructor(key, userId, scope, group, captureBodies) {
      this.key = key;
      this.userId = userId;
      this.scope = scope;
      this.group = group;
      this.captureBodies = captureBodies;
      this.state = 'ready';
      this.timer = undefined;
      this.interceptor = undefined;
      this.nextId = 1;
      this.dropped = 0;
      this.entries = new Map();
      this.requestIds = new WeakMap();
      this.eligibleLengths = new WeakMap();
      this.bodies = new Map();
      this.bodyBytes = 0;
      this.pages = new Map();
      this.expireIn(activeMs);
    }

    expireIn(ms) {
      clearTimeout(this.timer);
      this.timer = setTimeout(() => this.dispose(), ms);
      this.timer.unref?.();
    }

    attach(page, tabId) {
      if (this.state === 'stopped') throw new NetworkError(409, 'Network capture has stopped');
      if (this.pages.size >= LIMITS.maxPages) throw new NetworkError(429, 'Network capture tab limit reached');
      if (attachedTabs.has(tabId) || page.isClosed?.()) throw new NetworkError(409, 'Tab unavailable for network capture');

      const onRequest = (request) => {
        if (this.state !== 'recording') return;
        const url = redactNetworkUrl(request.url());
        if (!url) return;

        const timing = request.timing();
        const from = request.redirectedFrom();
        const redirectedFrom = from ? this.requestIds.get(from) : undefined;
        const entry = {
          id: this.nextId++,
          tabId,
          startedAt: timing.startTime > 0 && timing.startTime < 8.64e15 ? timing.startTime : Date.now(),
          method: safeMethod(request.method()),
          url,
          resourceType: request.resourceType().slice(0, 32),
          requestHeaders: safeHeaders(request.headers()),
          state: 'pending',
          redirectedFrom,
        };
        if (this.entries.size >= maxEntries) {
          const oldest = this.entries.keys().next().value;
          if (oldest !== undefined) this.deleteEntry(oldest);
          this.dropped++;
        }
        this.entries.set(entry.id, entry);
        this.requestIds.set(request, entry.id);
      };
      const entryFor = (request) => {
        const id = this.requestIds.get(request);
        return this.state === 'recording' && id !== undefined ? this.entries.get(id) : undefined;
      };
      const onResponse = (response) => {
        const entry = entryFor(response.request());
        if (!entry) return;
        entry.status = response.status();
        const headers = response.headers();
        entry.responseHeaders = safeHeaders(headers);
        entry.mimeType = safeMimeType(headers['content-type']);
        if (this.captureBodies) {
          const length = bodyLength(response, headers, entry.mimeType, maxBodyBytes);
          entry.bodyState = length === undefined ? 'skipped' : 'pending';
          if (length !== undefined) this.eligibleLengths.set(entry, length);
        }
        if (entry.status >= 300 && entry.status < 400 && headers.location) {
          try {
            entry.redirectUrl = redactNetworkUrl(new URL(headers.location, response.url()).href);
          } catch {
            // Malformed Location headers do not identify a redirect target.
          }
        }
      };
      const onFinished = (request) => {
        const entry = entryFor(request);
        if (!entry) return;
        entry.state = 'finished';
        const { responseEnd } = request.timing();
        if (validNumber(responseEnd)) entry.durationMs = responseEnd;
        if (sizeReads >= LIMITS.maxSizeReads) {
          if (entry.bodyState === 'pending') entry.bodyState = 'skipped';
          return;
        }
        sizeReads++;
        void request.sizes().then(async ({ responseBodySize }) => {
          if (entryFor(request) !== entry) return;
          if (validNumber(responseBodySize)) entry.responseSize = responseBodySize;
          if (entry.bodyState !== 'pending') return;

          const expected = this.eligibleLengths.get(entry);
          if (expected === undefined || expected !== responseBodySize ||
            this.bodyBytes + expected > maxCaptureBodyBytes) {
            entry.bodyState = 'skipped';
            return;
          }
          const response = await request.response();
          if (entryFor(request) !== entry) return;
          if (!response) {
            entry.bodyState = 'unavailable';
            return;
          }
          const body = await response.body();
          if (entryFor(request) !== entry) return;
          if (body.length !== expected || this.bodyBytes + body.length > maxCaptureBodyBytes) {
            entry.bodyState = 'skipped';
            return;
          }
          const text = new TextDecoder('utf-8', { fatal: true }).decode(body);
          this.bodies.set(entry.id, { text, bytes: body.length });
          this.bodyBytes += body.length;
          entry.bodyState = 'available';
        }).catch(() => {
          if (entryFor(request) === entry && entry.bodyState === 'pending') entry.bodyState = 'unavailable';
        }).finally(() => { sizeReads--; });
      };
      const onFailed = (request) => {
        const entry = entryFor(request);
        if (!entry) return;
        entry.state = 'failed';
        if (entry.bodyState === 'pending') entry.bodyState = 'unavailable';
        entry.failure = safeFailure(request.failure()?.errorText);
        const { responseEnd } = request.timing();
        if (validNumber(responseEnd)) entry.durationMs = responseEnd;
      };
      const detach = () => {
        page.off('request', onRequest);
        page.off('response', onResponse);
        page.off('requestfinished', onFinished);
        page.off('requestfailed', onFailed);
      };
      const remove = () => {
        detach();
        page.off('close', remove);
        this.pages.delete(page);
        if (attachedTabs.get(tabId) === remove) attachedTabs.delete(tabId);
        if (!this.pages.size) this.dispose();
      };

      page.on('request', onRequest);
      page.on('response', onResponse);
      page.on('requestfinished', onFinished);
      page.on('requestfailed', onFailed);
      page.once('close', remove);
      attachedTabs.set(tabId, remove);
      this.pages.set(page, {
        stop: detach,
        dispose: () => {
          detach();
          page.off('close', remove);
          if (attachedTabs.get(tabId) === remove) attachedTabs.delete(tabId);
        },
      });
      return () => {
        remove();
        for (const [id, entry] of this.entries) {
          if (entry.tabId === tabId) this.deleteEntry(id);
        }
      };
    }

    start() {
      if (this.state === 'stopped') throw new NetworkError(409, 'Network capture has stopped');
      if (this.state === 'ready') {
        this.state = 'recording';
        this.expireIn(activeMs);
      }
      return this.state;
    }

    stop() {
      if (this.state !== 'stopped') {
        this.state = 'stopped';
        this.interceptor?.close();
        for (const entry of this.entries.values()) {
          if (entry.bodyState === 'pending') entry.bodyState = 'unavailable';
        }
        for (const listeners of this.pages.values()) listeners.stop();
        this.expireIn(LIMITS.stoppedMs);
      }
      return this.state;
    }

    async setInterception(rules) {
      const page = this.pages.keys().next().value;
      if (this.scope !== 'tab' || this.state !== 'recording' || !page) {
        throw new NetworkError(409, 'Interception requires an active tab capture');
      }
      this.interceptor ??= new NetworkInterceptor(page);
      let installed;
      try {
        installed = await this.interceptor.replace(rules);
      } catch (error) {
        const message = String(error?.message || error);
        if (/setRequestInterception|Network\.setRequestInterception/i.test(message)) {
          interceptionUnsupported = true;
          throw new NetworkError(501,
            'Route interception is not supported by this Camoufox build (Juggler rejected Network.setRequestInterception). Network capture, request detail and HAR export are unaffected.');
        }
        throw new NetworkError(409, 'Failed to install interception rules');
      }
      if (!installed) {
        throw new NetworkError(409, 'Interception update was superseded or the capture closed');
      }
    }

    list(after, limit) {
      const available = [...this.entries.values()].filter((entry) => entry.id > after);
      const requests = available.slice(0, limit);
      return {
        state: this.state,
        dropped: this.dropped,
        requests,
        nextCursor: available.length > limit ? requests.at(-1)?.id ?? null : null,
      };
    }

    deleteEntry(id) {
      this.entries.delete(id);
      const body = this.bodies.get(id);
      if (body) {
        this.bodyBytes -= body.bytes;
        this.bodies.delete(id);
      }
    }

    get(id, includeBody = false) {
      const entry = this.entries.get(id);
      if (!entry) throw new NetworkError(404, 'Network request not found');
      const body = includeBody ? this.bodies.get(id) : undefined;
      return body ? { ...entry, body: body.text } : entry;
    }

    har() {
      const entries = Array.from(this.entries.values(), (entry) => {
        const duration = entry.durationMs ?? -1;
        return {
          startedDateTime: new Date(entry.startedAt).toISOString(),
          time: Math.max(duration, 0),
          request: {
            method: entry.method, url: entry.url, httpVersion: '',
            cookies: [], headers: entry.requestHeaders, queryString: [], headersSize: -1, bodySize: -1,
          },
          response: {
            status: entry.status ?? 0, statusText: '', httpVersion: '', cookies: [],
            headers: entry.responseHeaders ?? [],
            content: { size: -1, mimeType: entry.mimeType ?? '' },
            redirectURL: entry.redirectUrl ?? '', headersSize: -1, bodySize: entry.responseSize ?? -1,
          },
          cache: {},
          timings: { send: 0, wait: Math.max(duration, 0), receive: 0 },
          _camofox: {
            tabId: entry.tabId, requestId: entry.id, redirectedFrom: entry.redirectedFrom,
            state: entry.state, failure: entry.failure,
          },
        };
      });
      return {
        log: {
          version: '1.2',
          creator: { name: 'CamoFox Browser', version: '1' },
          entries,
          _dropped: this.dropped,
        },
      };
    }

    dispose() {
      clearTimeout(this.timer);
      this.state = 'stopped';
      this.interceptor?.close();
      for (const listeners of this.pages.values()) listeners.dispose();
      this.pages.clear();
      this.entries.clear();
      this.bodies.clear();
      this.bodyBytes = 0;
      captures.delete(this.key);
    }
  }

  return {
    capabilities: () => ({
      captureVersion: 1,
      har: true,
      interception: interception && !interceptionUnsupported,
      bodyCapture,
    }),

    /** Look a capture up by its private key; keys never cross users. */
    find(key, userId) {
      const capture = key && NETWORK_KEY.test(key) ? captures.get(key) : undefined;
      if (!capture || capture.userId !== userId) throw new NetworkError(404, 'Network capture not found');
      return capture;
    },

    /**
     * Register a capture for a freshly created page, or join an existing
     * session capture. Returns the key (absent when joining) and a rollback.
     */
    attach(options, userId, group, tabId, page, key) {
      if (options.join) {
        const capture = this.find(key, userId);
        if (capture.scope !== 'session' || capture.group !== group) {
          throw new NetworkError(404, 'Network capture not found');
        }
        return { rollback: capture.attach(page, tabId) };
      }
      if (captures.size >= LIMITS.maxCaptures) throw new NetworkError(429, 'Network capture capacity reached');

      const capture = new NetworkCapture(randomBytes(32).toString('base64url'), userId, options.scope, group, options.captureBodies);
      captures.set(capture.key, capture);
      try {
        capture.attach(page, tabId);
        if (options.start) capture.start();
        return { key: capture.key, rollback: () => capture.dispose() };
      } catch (error) {
        capture.dispose();
        throw error;
      }
    },

    /** Drop every capture (browser restart / shutdown). */
    clear() {
      for (const capture of captures.values()) capture.dispose();
      captures.clear();
    },

    /** Detach one tab's listeners; the capture survives if other tabs remain. */
    detachTab(tabId) {
      attachedTabs.get(tabId)?.();
    },

    get bodyCapture() { return bodyCapture; },
    get interception() { return interception; },
  };
}
