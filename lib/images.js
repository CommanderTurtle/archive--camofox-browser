/**
 * In-page asset extraction via Playwright page.evaluate().
 *
 * Separated from downloads.js to avoid OpenClaw scanner false positives
 * (browser-side fetch inside page.evaluate + Node fs reads in same file).
 *
 * `kind` selects what is collected: <img> elements for "image" (the original
 * behaviour), <video>/<audio>/<source> for "media", and the resource timing
 * buffer for the rest. A URL that appears twice (DOM and timing) is reported
 * once, from the DOM, so dimensions and alt text win.
 */

import { MAX_DOWNLOAD_INLINE_BYTES } from './downloads.js';

const RESOURCE_KINDS = new Set(['image', 'media', 'font', 'stylesheet', 'script', 'xhr', 'fetch', 'other']);

/**
 * Extract asset metadata (and optionally inline data) for one kind.
 */
async function extractPageResources(page, {
  kind = 'image',
  includeData = false,
  maxBytes = MAX_DOWNLOAD_INLINE_BYTES,
  limit = 8,
} = {}) {
  return page.evaluate(
    async ({ kind: wantedKind, includeData, maxBytes, limit }) => {
      // Classify a resource-timing entry by initiatorType, then by extension.
      // Lives inside the evaluated function: page.evaluate serializes the body,
      // so nothing from this file's scope reaches the page.
      const kindByEntry = (entry) => {
        const extensions = [
          ['font', /\.(woff2?|ttf|otf|eot)([?#]|$)/i],
          ['stylesheet', /\.(css|scss)([?#]|$)/i],
          ['script', /\.(js|mjs|cjs)([?#]|$)/i],
          ['image', /\.(png|jpe?g|gif|webp|avif|apng|svg|bmp|ico)([?#]|$)/i],
          ['media', /\.(mp4|m4v|webm|mov|mp3|m4a|ogg|oga|wav|flac)([?#]|$)/i],
        ];
        const type = String(entry.initiatorType || '').toLowerCase();
        // A data transaction is what the caller is after, whatever it pulled
        // down; only for element-driven loads (css/img/video/link) does the
        // file type decide - a font referenced by a stylesheet arrives as "css".
        // Firefox names the XHR initiator type "xmlhttprequest".
        if (type === 'xhr' || type === 'xmlhttprequest') return 'xhr';
        if (type === 'fetch') return 'fetch';
        for (const [kind, pattern] of extensions) if (pattern.test(entry.name)) return kind;
        if (type === 'img') return 'image';
        if (type === 'video' || type === 'audio' || type === 'track') return 'media';
        if (type === 'css') return 'stylesheet';
        if (type === 'script') return 'script';
        return 'other';
      };
      const toDataUrl = (blob) =>
        new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
          reader.onerror = () => reject(new Error('file_reader_failed'));
          reader.readAsDataURL(blob);
        });

      const domCandidates = () => {
        if (wantedKind === 'image') {
          return Array.from(document.querySelectorAll('img')).map((node) => ({
            src: String(node.currentSrc || node.src || node.getAttribute('src') || '').trim(),
            alt: String(node.alt || '').trim(),
            width: Number(node.naturalWidth || node.width || 0) || undefined,
            height: Number(node.naturalHeight || node.height || 0) || undefined,
            origin: 'dom',
          }));
        }
        if (wantedKind === 'media') {
          const found = [];
          for (const node of document.querySelectorAll('video,audio,source')) {
            const urls = [];
            for (const source of node.querySelectorAll ? node.querySelectorAll('source') : []) {
              const src = String(source.getAttribute('src') || '').trim();
              if (src) urls.push(src);
            }
            const src = String(node.getAttribute('src') || '').trim();
            if (src) urls.unshift(src);
            const poster = String(node.getAttribute('poster') || '').trim();
            if (poster) urls.push(poster);
            const label = String(node.getAttribute('aria-label') || node.getAttribute('title') || '').trim();
            for (const url of urls) {
              found.push({ src: url, alt: label, width: Number(node.width || 0) || undefined, height: Number(node.height || 0) || undefined, origin: 'dom' });
            }
          }
          return found;
        }
        return [];
      };

      const timingCandidates = () => {
        if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return [];
        return performance.getEntriesByType('resource')
          .filter((entry) => kindByEntry(entry) === wantedKind)
          .map((entry) => ({ src: String(entry.name || '').trim(), alt: '', origin: 'timing' }));
      };

      const seen = new Set();
      const candidates = [];
      for (const candidate of [...domCandidates(), ...timingCandidates()]) {
        if (!candidate.src || seen.has(candidate.src)) continue;
        seen.add(candidate.src);
        candidates.push({ ...candidate, kind: wantedKind });
        if (candidates.length >= limit) break;
      }

      const results = [];
      for (const asset of candidates) {
        const entry = { src: asset.src, kind: asset.kind, origin: asset.origin, alt: asset.alt, width: asset.width, height: asset.height };

        if (includeData) {
          try {
            if (asset.src.startsWith('data:')) {
              const mimeMatch = asset.src.match(/^data:([^;,]+)[;,]/i);
              const isBase64 = /;base64,/i.test(asset.src);
              const payload = asset.src.slice(asset.src.indexOf(',') + 1);
              const estimatedBytes = isBase64 ? Math.floor((payload.length * 3) / 4) : payload.length;
              entry.mimeType = mimeMatch ? mimeMatch[1] : 'application/octet-stream';
              entry.bytes = estimatedBytes;
              if (estimatedBytes <= maxBytes) {
                entry.dataUrl = asset.src;
              } else {
                entry.dataSkipped = 'max_bytes_exceeded';
              }
            } else {
              const response = await fetch(asset.src, { credentials: 'include' });
              if (response.ok) {
                const blob = await response.blob();
                entry.mimeType = blob.type || 'application/octet-stream';
                entry.bytes = blob.size;
                if (blob.size <= maxBytes) {
                  entry.dataUrl = await toDataUrl(blob);
                } else {
                  entry.dataSkipped = 'max_bytes_exceeded';
                }
              } else {
                entry.fetchError = `http_${response.status}`;
              }
            }
          } catch (err) {
            entry.fetchError = String(err?.message || err || 'asset_fetch_failed');
          }
        }

        results.push(entry);
      }

      return results;
    },
    { kind, includeData, maxBytes, limit },
  );
}

export { RESOURCE_KINDS, extractPageResources };
