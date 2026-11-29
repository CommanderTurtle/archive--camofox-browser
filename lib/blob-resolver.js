/**
 * blob: URL resolution.
 *
 * A blob: URL exists only inside its document, so it has to be fetched and
 * inlined from inside the page - from Node it is a 404. The caller passes the
 * URLs it wants inlined (from a snapshot or actionables list) or asks the page
 * to enumerate its own blob: URLs.
 */

const DEFAULT_MAX_BLOB_ITEMS = 12;
const DEFAULT_MAX_BLOB_BYTES = 15 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_BYTES = 60 * 1024 * 1024;
const MAX_SCAN_RESULTS = 60;

/**
 * Enumerate the blob: URLs a page currently holds, so resolve-blobs can be
 * called without a prior snapshot. Covers anchors, media, inline style
 * backgrounds and the resource timing buffer.
 */
function collectBlobUrls(page, limit = MAX_SCAN_RESULTS) {
  return page.evaluate((max) => {
    const seen = [];
    const add = (value) => {
      const url = String(value || '');
      if (url.startsWith('blob:') && !seen.includes(url)) seen.push(url);
    };
    for (const node of document.querySelectorAll('a[href],img,video,audio,source,iframe')) {
      add(node.getAttribute('href') || node.getAttribute('src'));
    }
    for (const node of document.querySelectorAll('[style]')) {
      const match = /url\(\s*["']?(blob:[^"')]+)/i.exec(node.getAttribute('style') || '');
      add(match && match[1]);
    }
    if (typeof performance !== 'undefined' && typeof performance.getEntriesByType === 'function') {
      for (const entry of performance.getEntriesByType('resource')) add(entry.name);
    }
    return seen.slice(0, max);
  }, limit);
}

/**
 * Fetch each blob: URL inside the page and inline it as a data: URL.
 * Every URL comes back as one evaluation: { ok, url, name, mimeType, bytes,
 * dataUrl } when it resolved, { ok: false, url, error } when it did not -
 * including the size limits, which are reported per blob rather than silently
 * dropping it.
 */
function resolvePageBlobUrls(page, { blobUrls, maxBlobBytes = DEFAULT_MAX_BLOB_BYTES, maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES }) {
  return page.evaluate(async ({ urls, blobLimit, totalLimit }) => {
    const evaluations = [];
    let totalBytes = 0;

    const guessName = (url, mimeType) => {
      const fromUrl = /\/([^/?#]+)$/.exec(url)?.[1] || '';
      if (fromUrl && fromUrl.includes('.')) return decodeURIComponent(fromUrl);
      const extension = mimeType === 'image/png' ? 'png'
        : mimeType === 'image/jpeg' ? 'jpg'
          : mimeType === 'application/pdf' ? 'pdf'
            : mimeType === 'text/csv' ? 'csv'
              : 'bin';
      return `blob-download.${extension}`;
    };

    const toDataUrl = (blob) =>
      new Promise((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : '');
        reader.onerror = () => reject(new Error('file_reader_failed'));
        reader.readAsDataURL(blob);
      });

    for (const blobUrl of urls) {
      try {
        const response = await fetch(blobUrl);
        if (!response.ok) {
          evaluations.push({ ok: false, url: blobUrl, error: `fetch_failed_${response.status}` });
          continue;
        }
        const blob = await response.blob();
        const mimeType = blob.type || 'application/octet-stream';
        if (!blob || blob.size === 0) {
          evaluations.push({ ok: false, url: blobUrl, error: 'empty_blob' });
          continue;
        }
        if (blob.size > blobLimit) {
          evaluations.push({ ok: false, url: blobUrl, name: guessName(blobUrl, mimeType), mimeType, bytes: blob.size, error: 'blob_too_large' });
          continue;
        }
        if (totalBytes + blob.size > totalLimit) {
          evaluations.push({ ok: false, url: blobUrl, name: guessName(blobUrl, mimeType), mimeType, bytes: blob.size, error: 'aggregate_limit_exceeded' });
          continue;
        }
        totalBytes += blob.size;
        const dataUrl = await toDataUrl(blob);
        if (!dataUrl) {
          evaluations.push({ ok: false, url: blobUrl, error: 'file_reader_failed' });
          continue;
        }
        evaluations.push({ ok: true, url: blobUrl, name: guessName(blobUrl, mimeType), mimeType, bytes: blob.size, dataUrl });
      } catch (error) {
        evaluations.push({ ok: false, url: blobUrl, error: String(error?.message || error || 'blob_resolve_failed') });
      }
    }

    return evaluations;
  }, { urls: blobUrls, blobLimit: maxBlobBytes, totalLimit: maxTotalBytes });
}

/**
 * Split page evaluations into the resolved/rejected shape the route returns.
 * Over-limit requests are rejected with a reason; resolved blobs past the item
 * cap are rejected as `too_many_blobs` rather than returned.
 */
function shapeResolveBlobsResult(evaluations, { maxItems = DEFAULT_MAX_BLOB_ITEMS, maxBlobBytes = DEFAULT_MAX_BLOB_BYTES, maxTotalBytes = DEFAULT_MAX_TOTAL_BYTES } = {}) {
  const resolved = [];
  const rejected = [];
  let acceptedBytes = 0;
  for (const evaluation of evaluations) {
    if (!evaluation.ok) {
      rejected.push({ url: evaluation.url, name: evaluation.name, mimeType: evaluation.mimeType, bytes: evaluation.bytes, reason: evaluation.error || 'blob_resolve_failed' });
      continue;
    }
    if (evaluation.bytes > maxBlobBytes) {
      rejected.push({ url: evaluation.url, name: evaluation.name, mimeType: evaluation.mimeType, bytes: evaluation.bytes, reason: 'blob_too_large' });
      continue;
    }
    if (resolved.length >= maxItems) {
      rejected.push({ url: evaluation.url, name: evaluation.name, mimeType: evaluation.mimeType, bytes: evaluation.bytes, reason: 'too_many_blobs' });
      continue;
    }
    if (acceptedBytes + evaluation.bytes > maxTotalBytes) {
      rejected.push({ url: evaluation.url, name: evaluation.name, mimeType: evaluation.mimeType, bytes: evaluation.bytes, reason: 'aggregate_limit_exceeded' });
      continue;
    }
    acceptedBytes += evaluation.bytes;
    resolved.push({
      url: evaluation.url,
      name: evaluation.name,
      mimeType: evaluation.mimeType,
      bytes: evaluation.bytes,
      dataUrl: evaluation.dataUrl,
    });
  }
  return { resolved, rejected };
}

export {
  DEFAULT_MAX_BLOB_BYTES,
  DEFAULT_MAX_BLOB_ITEMS,
  DEFAULT_MAX_TOTAL_BYTES,
  MAX_SCAN_RESULTS,
  collectBlobUrls,
  resolvePageBlobUrls,
  shapeResolveBlobsResult,
};
