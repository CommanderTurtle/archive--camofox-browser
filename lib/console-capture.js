// Per-tab console and page-error ring buffers.
//
// Ported from the CamoFox 2.5.0 line (src/services/tab.ts console listeners).
// The buffers live on the tab state so every registration path (initial
// create, dead-page replacement, popup, google rotate) is covered by the single
// createTabState() chokepoint in server.js.

export const CONSOLE_TYPES = [
  'log', 'debug', 'info', 'error', 'warning', 'directive', 'prolog',
  'comment', 'endOfDocument', 'trace', 'verbose', 'timestamp', 'endGroup',
  'assert', 'profile', 'profileEnd', 'count', 'timeEnd',
];

// Two events describe one page error: the `console` event (type "error") and
// the `pageerror` event. Collapse them into one pageErrors entry when they
// arrive within this window and describe the same text.
const DEDUPE_WINDOW_MS = 100;

function clipText(value, max) {
  const text = typeof value === 'string' ? value : String(value ?? '');
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function consoleLocation(location) {
  if (!location || typeof location.url !== 'string') return undefined;
  return {
    url: clipText(location.url, 1024),
    lineNumber: Number.isFinite(location.lineNumber) ? location.lineNumber : undefined,
    columnNumber: Number.isFinite(location.columnNumber) ? location.columnNumber : undefined,
  };
}

function pushBounded(list, entry, limit) {
  list.push(entry);
  while (list.length > limit) list.shift();
}

/**
 * Attach the `console` and `pageerror` listeners that feed tabState.consoleMessages
 * and tabState.pageErrors. Safe to call with a page that is already closing.
 */
export function attachConsoleCapture(tabState, { bufferSize = 1000 } = {}) {
  const page = tabState.page;
  tabState.consoleMessages = tabState.consoleMessages || [];
  tabState.pageErrors = tabState.pageErrors || [];
  if (!page || typeof page.on !== 'function') return () => {};
  const limit = Math.max(1, Math.floor(bufferSize));

  const onConsole = (msg) => {
    const entry = {
      timestamp: Date.now(),
      type: clipText(msg.type?.() ?? 'log', 32),
      text: clipText(msg.text?.(), 4096),
      location: consoleLocation(msg.location?.()),
    };
    pushBounded(tabState.consoleMessages, entry, limit);

    if (entry.type !== 'error') return;
    const last = tabState.pageErrors[tabState.pageErrors.length - 1];
    if (last && entry.timestamp - last.timestamp <= DEDUPE_WINDOW_MS && entry.text.includes(last.message)) return;
    pushBounded(tabState.pageErrors, { timestamp: entry.timestamp, message: entry.text, stack: undefined }, limit);
  };

  const onPageError = (error) => {
    const now = Date.now();
    const message = clipText(error?.message || String(error), 4096);
    const last = tabState.consoleMessages[tabState.consoleMessages.length - 1];
    if (last && last.type === 'error' && now - last.timestamp <= DEDUPE_WINDOW_MS && last.text.includes(message)) return;
    pushBounded(tabState.pageErrors, {
      timestamp: now,
      message,
      stack: typeof error?.stack === 'string' ? clipText(error.stack, 8192) : undefined,
    }, limit);
  };

  page.on('console', onConsole);
  page.on('pageerror', onPageError);
  return () => {
    try {
      page.off('console', onConsole);
      page.off('pageerror', onPageError);
    } catch {
      // A closed page has nothing left to detach.
    }
  };
}

/** Newest-biased console read, optionally filtered by message type. */
export function readConsole(tabState, { type, limit = 100 } = {}) {
  let messages = tabState.consoleMessages || [];
  if (type) messages = messages.filter((entry) => entry.type === type);
  if (limit > 0) messages = messages.slice(-limit);
  return { ok: true, messages, count: messages.length };
}

export function readPageErrors(tabState, { limit = 100 } = {}) {
  let errors = tabState.pageErrors || [];
  if (limit > 0) errors = errors.slice(-limit);
  return { ok: true, errors, count: errors.length };
}

export function clearConsole(tabState) {
  const cleared = (tabState.consoleMessages?.length || 0) + (tabState.pageErrors?.length || 0);
  if (tabState.consoleMessages) tabState.consoleMessages.length = 0;
  if (tabState.pageErrors) tabState.pageErrors.length = 0;
  return { ok: true, cleared };
}
