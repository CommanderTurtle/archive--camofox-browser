/**
 * Element targeting for scroll/element: iframe scoping, in-page scroll
 * positioning, and a compact description of whatever was scrolled.
 *
 * Ref resolution stays in server.js (`refToLocator`) so refs keep meaning the
 * same thing they do for click/hover; this module owns selectors and frames.
 */

const SCROLL_BLOCKS = new Set(['start', 'center', 'end', 'nearest']);
const DEFAULT_SCROLL_BLOCK = 'center';
const MAX_TARGET_NAME_CHARS = 120;

/** Frame selectors are optional; "" / null / undefined all mean "the page". */
function normalizeFrameSelector(value) {
  const text = typeof value === 'string' ? value.trim() : '';
  return text || null;
}

/**
 * Resolve a frame selector to something a locator can be built from.
 * A live Frame is preferred (it can also be described); otherwise a FrameLocator
 * built from the selector string, which addresses nested frames by CSS path.
 */
function resolveFrameContext(page, frameSelector) {
  const selector = normalizeFrameSelector(frameSelector);
  if (!selector) return { context: page, selector: null, via: 'page' };
  const frame = page.frame({ name: selector })
    || page.frame({ url: selector })
    || page.frames().find((candidate) => candidate.url() === selector || candidate.url().includes(selector));
  if (frame) return { context: frame, selector, via: 'frame' };
  return { context: page.frameLocator(selector), selector, via: 'frame-locator' };
}

/**
 * Scroll the target into view, then position it with `block` alignment.
 * scrollIntoViewIfNeeded gets it on screen; scrollIntoView then honours the
 * caller's alignment request (scrollIntoViewIfNeeded alone always centres).
 */
async function scrollTargetIntoView(locator, { block = DEFAULT_SCROLL_BLOCK, timeout } = {}) {
  const options = timeout ? { timeout } : {};
  await locator.scrollIntoViewIfNeeded(options);
  await locator.evaluate((node, blockValue) => {
    if (typeof node.scrollIntoView === 'function') {
      node.scrollIntoView({ behavior: 'instant', block: blockValue, inline: 'center' });
    }
  }, block);
}

/** Tag / id / role / name plus viewport position, for the route response. */
function describeTarget(locator) {
  return locator.evaluate((node, maxNameChars) => {
    const rect = node.getBoundingClientRect();
    const text = (node.innerText ?? node.textContent ?? '').trim();
    const name = (
      node.getAttribute('aria-label')
      || node.getAttribute('alt')
      || node.getAttribute('title')
      || text
      || (typeof node.value === 'string' ? node.value : '')
      || ''
    ).trim();
    return {
      tag: node.tagName.toLowerCase(),
      id: node.id || undefined,
      role: node.getAttribute('role') || undefined,
      name: name.slice(0, maxNameChars) || undefined,
      inViewport: rect.bottom > 0 && rect.top < window.innerHeight && rect.right > 0 && rect.left < window.innerWidth,
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    };
  }, MAX_TARGET_NAME_CHARS);
}

export {
  DEFAULT_SCROLL_BLOCK,
  SCROLL_BLOCKS,
  describeTarget,
  normalizeFrameSelector,
  resolveFrameContext,
  scrollTargetIntoView,
};
