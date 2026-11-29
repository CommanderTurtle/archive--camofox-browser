/**
 * Console and page-error buffering (ported from the CamoFox 2.5.0 line's
 * tab.ts console listeners).
 */

import { describe, test, expect } from '@jest/globals';
import { EventEmitter } from 'node:events';
import {
  attachConsoleCapture, readConsole, readPageErrors, clearConsole,
} from '../../lib/console-capture.js';

function page() {
  const emitter = new EventEmitter();
  emitter.isClosed = () => false;
  return emitter;
}

function message(type, text, location) {
  return { type: () => type, text: () => text, location: () => location };
}

function tabState(options) {
  const state = { page: page(), consoleMessages: [], pageErrors: [] };
  attachConsoleCapture(state, options);
  return state;
}

describe('console capture', () => {
  test('buffers type, text and source location', () => {
    const state = tabState();
    state.page.emit('console', message('warning', 'slow', {
      url: 'https://example.test/app.js', lineNumber: 12, columnNumber: 4,
    }));
    const { messages } = readConsole(state);
    expect(messages).toHaveLength(1);
    expect(messages[0]).toMatchObject({
      type: 'warning',
      text: 'slow',
      location: { url: 'https://example.test/app.js', lineNumber: 12, columnNumber: 4 },
    });
    expect(messages[0].timestamp).toEqual(expect.any(Number));
  });

  test('keeps a bounded ring of the newest entries', () => {
    const state = tabState({ bufferSize: 3 });
    for (let i = 0; i < 10; i++) state.page.emit('console', message('log', `m${i}`));
    expect(readConsole(state).messages.map((entry) => entry.text)).toEqual(['m7', 'm8', 'm9']);
  });

  test('clips oversized messages instead of growing the buffer', () => {
    const state = tabState();
    state.page.emit('console', message('log', 'x'.repeat(9000)));
    expect(readConsole(state).messages[0].text.length).toBe(4097); // 4096 + the ellipsis
  });

  test('a console error and the page error it mirrors collapse into one entry', () => {
    const state = tabState();
    state.page.emit('console', message('error', 'TypeError: boom'));
    state.page.emit('pageerror', new Error('boom'));
    expect(readPageErrors(state).errors).toHaveLength(1);
    expect(readConsole(state).messages).toHaveLength(1);
  });

  test('an uncaught exception with no console twin is recorded with its stack', () => {
    const state = tabState();
    const error = new Error('unhandled');
    state.page.emit('pageerror', error);
    const { errors } = readPageErrors(state);
    expect(errors).toHaveLength(1);
    expect(errors[0].message).toContain('unhandled');
    expect(errors[0].stack).toContain('unhandled');
  });

  test('filters by type, limits to the newest N, and clears both buffers', () => {
    const state = tabState();
    state.page.emit('console', message('log', 'one'));
    state.page.emit('console', message('error', 'two'));
    state.page.emit('console', message('log', 'three'));
    expect(readConsole(state, { type: 'error' }).messages.map((entry) => entry.text)).toEqual(['two']);
    expect(readConsole(state, { limit: 2 }).messages.map((entry) => entry.text)).toEqual(['two', 'three']);
    expect(clearConsole(state)).toEqual({ ok: true, cleared: 4 }); // 3 console + the mirrored error
    expect(readConsole(state).messages).toEqual([]);
    expect(readPageErrors(state).errors).toEqual([]);
  });

  test('detaches when the returned disposer runs', () => {
    const state = { page: page(), consoleMessages: [], pageErrors: [] };
    const detach = attachConsoleCapture(state, { bufferSize: 10 });
    detach();
    state.page.emit('console', message('log', 'ignored'));
    expect(readConsole(state).messages).toEqual([]);
  });
});
