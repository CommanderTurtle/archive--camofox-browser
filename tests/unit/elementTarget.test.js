import { describe, expect, test } from '@jest/globals';

import { SCROLL_BLOCKS, normalizeFrameSelector, resolveFrameContext } from '../../lib/element-target.js';
import { shapeResolveBlobsResult } from '../../lib/blob-resolver.js';

describe('element targeting', () => {
  test('frame selectors normalise empty values to the page', () => {
    for (const value of [undefined, null, '', '   ']) {
      expect(normalizeFrameSelector(value)).toBeNull();
    }
    expect(normalizeFrameSelector('  iframe.viewer ')).toBe('iframe.viewer');
  });

  test('a page target has no frame; an unknown selector falls back to a frame locator', () => {
    const frames = [{ url: () => 'https://x.test/embed' }];
    const page = {
      frame: ({ name }) => (name === 'player' ? frames[0] : null),
      frames: () => frames,
      frameLocator: (selector) => ({ kind: 'frame-locator', selector }),
    };
    expect(resolveFrameContext(page, null)).toEqual({ context: page, selector: null, via: 'page' });
    // named frame resolves to the live Frame, which can also be described
    expect(resolveFrameContext(page, 'player').via).toBe('frame');
    // URL fragment matches the live frame too
    expect(resolveFrameContext(page, 'https://x.test/embed').via).toBe('frame');
    // a CSS path addresses a nested frame, so it stays a FrameLocator
    const nested = resolveFrameContext(page, 'iframe.viewer >> #late');
    expect(nested.via).toBe('frame-locator');
    expect(nested.context).toEqual({ kind: 'frame-locator', selector: 'iframe.viewer >> #late' });
  });

  test('scroll alignment is a closed set with a centred default', () => {
    expect(SCROLL_BLOCKS).toEqual(new Set(['start', 'center', 'end', 'nearest']));
  });
});

describe('blob resolution shaping', () => {
  const ok = (url, bytes) => ({ ok: true, url, name: `${url}.png`, mimeType: 'image/png', bytes, dataUrl: 'data:image/png;base64,AA' });
  const failed = (url, error) => ({ ok: false, url, error });

  test('resolved and rejected blobs are split, with the page error as the reason', () => {
    const { resolved, rejected } = shapeResolveBlobsResult([
      ok('blob:https://x/1', 10),
      failed('blob:https://x/2', 'fetch_failed_404'),
      failed('blob:https://x/3', 'empty_blob'),
    ]);
    expect(resolved.map((entry) => entry.url)).toEqual(['blob:https://x/1']);
    expect(rejected.map((entry) => entry.reason)).toEqual(['fetch_failed_404', 'empty_blob']);
  });

  test('an over-cap resolved blob is rejected as too_many_blobs, not returned', () => {
    const evaluations = [ok('blob:https://x/1', 10), ok('blob:https://x/2', 10), ok('blob:https://x/3', 10)];
    const { resolved, rejected } = shapeResolveBlobsResult(evaluations, { maxItems: 2 });
    expect(resolved.map((entry) => entry.url)).toEqual(['blob:https://x/1', 'blob:https://x/2']);
    expect(rejected).toEqual([{
      url: 'blob:https://x/3',
      name: 'blob:https://x/3.png',
      mimeType: 'image/png',
      bytes: 10,
      reason: 'too_many_blobs',
    }]);
  });

  test('the aggregate budget rejects the blob that would cross it', () => {
    const { resolved, rejected } = shapeResolveBlobsResult(
      [ok('blob:https://x/1', 80), ok('blob:https://x/2', 80)],
      { maxTotalBytes: 100 },
    );
    expect(resolved.map((entry) => entry.url)).toEqual(['blob:https://x/1']);
    expect(rejected[0].reason).toBe('aggregate_limit_exceeded');
  });

  test('a page evaluation that missed the per-blob cap reports blob_too_large', () => {
    const { resolved, rejected } = shapeResolveBlobsResult(
      [{ ...ok('blob:https://x/1', 500), dataUrl: undefined }, ok('blob:https://x/2', 10)],
      { maxBlobBytes: 100 },
    );
    expect(resolved.map((entry) => entry.url)).toEqual(['blob:https://x/2']);
    expect(rejected[0].reason).toBe('blob_too_large');
    expect(rejected[0].bytes).toBe(500);
  });

  test('a missing error string still gets a reason', () => {
    const { rejected } = shapeResolveBlobsResult([{ ok: false, url: 'blob:https://x/1' }]);
    expect(rejected[0].reason).toBe('blob_resolve_failed');
  });
});
