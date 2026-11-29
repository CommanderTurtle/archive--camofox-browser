// Geo presets, named proxy profiles, and the hybrid geo/proxy session profile.
//
// Ported from the CamoFox 2.5.0 line (src/utils/presets.ts and
// src/utils/proxy-profiles.ts). The upstream line isolates one browser context
// per resolved profile through a context pool; this fork keeps one context per
// userId, so the resolved profile is stamped on the session at creation and a
// mismatch on an existing session is a 409 rather than a second context.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

// Built-in preset definitions (verbatim from the 2.5.0 line).
export const BUILT_IN_PRESETS = {
  'us-east': {
    locale: 'en-US',
    timezoneId: 'America/New_York',
    geolocation: { latitude: 40.7128, longitude: -74.006 },
  },
  'us-west': {
    locale: 'en-US',
    timezoneId: 'America/Los_Angeles',
    geolocation: { latitude: 34.0522, longitude: -118.2437 },
  },
  japan: {
    locale: 'ja-JP',
    timezoneId: 'Asia/Tokyo',
    geolocation: { latitude: 35.6895, longitude: 139.6917 },
  },
  uk: {
    locale: 'en-GB',
    timezoneId: 'Europe/London',
    geolocation: { latitude: 51.5074, longitude: -0.1278 },
  },
  germany: {
    locale: 'de-DE',
    timezoneId: 'Europe/Berlin',
    geolocation: { latitude: 52.52, longitude: 13.405 },
  },
  vietnam: {
    locale: 'vi-VN',
    timezoneId: 'Asia/Ho_Chi_Minh',
    geolocation: { latitude: 10.8231, longitude: 106.6297 },
  },
  singapore: {
    locale: 'en-SG',
    timezoneId: 'Asia/Singapore',
    geolocation: { latitude: 1.3521, longitude: 103.8198 },
  },
  australia: {
    locale: 'en-AU',
    timezoneId: 'Australia/Sydney',
    geolocation: { latitude: -33.8688, longitude: 151.2093 },
  },
};

export const GEO_MODES = ['explicit-wins', 'proxy-locked'];

export class ProfileError extends Error {
  constructor(statusCode, message) {
    super(message);
    this.statusCode = statusCode;
  }
}

function isRecord(value) {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

let cachedTimezones = null;
function supportedTimezones() {
  if (cachedTimezones === null) {
    try {
      cachedTimezones = typeof Intl.supportedValuesOf === 'function' ? Intl.supportedValuesOf('timeZone') : [];
    } catch {
      cachedTimezones = [];
    }
  }
  return cachedTimezones;
}

/**
 * Validate locale / timezoneId / geolocation / viewport.
 * Returns an error string, or null when the options are usable.
 */
export function validateContextOptions(opts) {
  if (!isRecord(opts)) return null;

  const { locale, timezoneId, geolocation, viewport } = opts;

  if (locale !== undefined) {
    if (typeof locale !== 'string') {
      return `Invalid locale: ${String(locale)}. Expected BCP 47 format (e.g., "en-US", "ja-JP")`;
    }
    if (locale.length > 35) return 'locale too long (max 35 characters)';
    if (!/^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8})*$/.test(locale)) {
      return `Invalid locale: ${locale}. Expected BCP 47 format (e.g., "en-US", "ja-JP")`;
    }
  }

  if (timezoneId !== undefined) {
    if (typeof timezoneId !== 'string' || !timezoneId) {
      return 'Invalid timezoneId: must be a non-empty string';
    }
    const supported = supportedTimezones();
    if (supported.length && !supported.includes(timezoneId)) {
      return `Invalid timezoneId: ${timezoneId}. Not a recognized IANA timezone.`;
    }
  }

  if (geolocation !== undefined) {
    if (!isRecord(geolocation)) return 'geolocation must be an object with latitude and longitude';
    const { latitude, longitude } = geolocation;
    if (typeof latitude !== 'number' || latitude < -90 || latitude > 90) {
      return `Invalid geolocation.latitude: ${String(latitude)}. Must be a number between -90 and 90.`;
    }
    if (typeof longitude !== 'number' || longitude < -180 || longitude > 180) {
      return `Invalid geolocation.longitude: ${String(longitude)}. Must be a number between -180 and 180.`;
    }
  }

  if (viewport !== undefined) {
    if (!isRecord(viewport)) return 'viewport must be an object with width and height';
    const { width, height } = viewport;
    if (typeof width !== 'number' || !Number.isInteger(width) || width < 320 || width > 3840) {
      return `Invalid viewport.width: ${String(width)}. Must be an integer between 320 and 3840.`;
    }
    if (typeof height !== 'number' || !Number.isInteger(height) || height < 240 || height > 2160) {
      return `Invalid viewport.height: ${String(height)}. Must be an integer between 240 and 2160.`;
    }
  }

  return null;
}

/**
 * Validate one proxy profile entry. Returns an error string, or null when valid.
 */
export function validateProxyProfile(name, profile) {
  if (!isRecord(profile)) return `Profile "${name}" must be an object`;
  if (typeof profile.server !== 'string' || !profile.server.trim()) {
    return `Profile "${name}" must have a non-empty string "server" field`;
  }
  for (const field of ['username', 'password', 'locale', 'timezoneId']) {
    if (profile[field] !== undefined && typeof profile[field] !== 'string') {
      return `Profile "${name}" ${field} must be a string`;
    }
  }
  if (profile.geolocation !== undefined) {
    if (!isRecord(profile.geolocation)) return `Profile "${name}" geolocation must be an object`;
    const { latitude, longitude } = profile.geolocation;
    if (typeof latitude !== 'number' || latitude < -90 || latitude > 90) {
      return `Profile "${name}" geolocation.latitude must be a number between -90 and 90`;
    }
    if (typeof longitude !== 'number' || longitude < -180 || longitude > 180) {
      return `Profile "${name}" geolocation.longitude must be a number between -180 and 180`;
    }
  }
  return null;
}

/** Read a `{ name: profile }` JSON file; a bad file warns and yields none. */
export function readProfileFile(filePath, { label, validate, log = () => {} }) {
  if (!filePath) return {};
  try {
    const resolved = path.resolve(filePath);
    const parsed = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      throw new Error(`${label} file must contain a JSON object`);
    }
    const result = {};
    for (const [name, value] of Object.entries(parsed)) {
      if (validate) {
        const error = validate(name, value);
        if (error) throw new Error(error);
      } else if (!isRecord(value)) {
        continue;
      }
      result[name.toLowerCase()] = value;
    }
    return result;
  } catch (err) {
    // Optional files: log and carry on, matching the 2.5.0 line.
    log('warn', `failed to load ${label}`, { path: filePath, error: err?.message || String(err) });
    return {};
  }
}

/** `{ host, port }` form → the Playwright/Camoufox proxy URL the 2.5.0 line builds. */
export function normalizeRawProxy(proxy) {
  if (!proxy || typeof proxy !== 'object' || !proxy.host || !proxy.port) {
    throw new ProfileError(400, 'proxy.host and proxy.port are required');
  }
  if (typeof proxy.host !== 'string' || typeof proxy.port !== 'string') {
    throw new ProfileError(400, 'proxy.host and proxy.port must be strings');
  }
  return {
    source: 'raw-override',
    server: `http://${proxy.host}:${proxy.port}`,
    username: proxy.username || undefined,
    password: proxy.password || undefined,
  };
}

/** Server-wide PROXY_* settings expressed as a resolved proxy. */
export function configuredServerProxy(proxyConfig) {
  if (!proxyConfig || !proxyConfig.host || !proxyConfig.port) return null;
  return {
    source: 'server-default',
    server: `http://${proxyConfig.host}:${proxyConfig.port}`,
    username: proxyConfig.username || undefined,
    password: proxyConfig.password || undefined,
  };
}

function profileSignature({ proxy, geoMode, locale, timezoneId, geolocation, viewport }) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({ proxy, geoMode, locale, timezoneId, geolocation, viewport }))
    .digest('hex')
    .slice(0, 12);
}

/**
 * Build the preset + proxy-profile service for one server process.
 *
 * @param {{ presetsFile?: string, proxyProfilesFile?: string,
 *           serverProxy?: { source: string, server: string, username?: string, password?: string } | null,
 *           log?: function }} options
 */
export function createProfileService({ presetsFile, proxyProfilesFile, serverProxy = null, log = () => {} } = {}) {
  // Custom presets override built-ins of the same name.
  const customPresets = readProfileFile(presetsFile, { label: 'presets', log });
  const proxyProfiles = readProfileFile(proxyProfilesFile, {
    label: 'proxy profiles', validate: validateProxyProfile, log,
  });

  const allPresets = () => ({ ...BUILT_IN_PRESETS, ...customPresets });

  function resolvePreset(name) {
    if (!name) return null;
    return allPresets()[String(name).toLowerCase()] || null;
  }

  /** Preset list for GET /presets: identity fields only. */
  function listPresets() {
    return Object.entries(allPresets()).map(([name, options]) => ({
      name,
      locale: options?.locale,
      timezoneId: options?.timezoneId,
      geolocation: options?.geolocation
        ? { latitude: options.geolocation.latitude, longitude: options.geolocation.longitude }
        : undefined,
      viewport: options?.viewport ? { width: options.viewport.width, height: options.viewport.height } : undefined,
    }));
  }

  /** Proxy profile list for GET /proxy-profiles: credentials never leave the server. */
  function listProxyProfiles() {
    return Object.entries(proxyProfiles).map(([name, profile]) => ({
      name,
      server: profile.server,
      hasCredentials: Boolean(profile.username || profile.password),
      locale: profile.locale,
      timezoneId: profile.timezoneId,
      geolocation: profile.geolocation
        ? { latitude: profile.geolocation.latitude, longitude: profile.geolocation.longitude }
        : undefined,
    }));
  }

  /**
   * Resolve `preset` plus individual context overrides into one option set.
   * Individual fields win over the named preset (geoMode 'explicit-wins').
   * Returns null when nothing was requested, so defaults stay untouched.
   */
  function resolveContextOptions(params) {
    if (!params) return null;
    const { preset, locale, timezoneId, geolocation, viewport } = params;

    if (preset !== undefined && typeof preset !== 'string') throw new ProfileError(400, 'preset must be a string');
    if (typeof preset === 'string' && !preset.trim()) throw new ProfileError(400, 'preset must not be empty');
    if (!preset && !locale && !timezoneId && !geolocation && !viewport) return null;

    let resolved = {};
    if (preset) {
      const presetOptions = resolvePreset(preset);
      if (!presetOptions) {
        throw new ProfileError(400, `Unknown preset: "${preset}". Available presets: ${Object.keys(allPresets()).join(', ')}`);
      }
      resolved = { ...presetOptions };
    }
    if (locale !== undefined) resolved.locale = locale;
    if (timezoneId !== undefined) resolved.timezoneId = timezoneId;
    if (geolocation !== undefined) resolved.geolocation = geolocation;
    if (viewport !== undefined) resolved.viewport = viewport;

    const invalid = validateContextOptions(resolved);
    if (invalid) throw new ProfileError(400, invalid);
    return resolved;
  }

  /**
   * Resolve the whole session profile: proxy source + geo context + signature.
   *
   * @param {{ preset?, locale?, timezoneId?, geolocation?, viewport?,
   *           proxyProfile?, proxy?: { host, port, username?, password? },
   *           geoMode?: 'explicit-wins'|'proxy-locked' }} input
   * @returns {{ locale?, timezoneId?, geolocation?, viewport?, geoMode,
   *            proxy: object|null, signature: string }|null} null when nothing
   *          was requested and no server proxy is configured.
   */
  function resolveSessionProfile(input) {
    if (!input) return null;
    const { proxyProfile, proxy, geoMode = 'explicit-wins' } = input;
    const requested = proxyProfile || proxy || input.preset || input.locale || input.timezoneId
      || input.geolocation || input.viewport || input.geoMode;
    if (!requested) return null;
    if (!isRecord(input)) throw new ProfileError(400, 'Invalid session profile');
    if (typeof geoMode !== 'string' || !GEO_MODES.includes(geoMode)) {
      throw new ProfileError(400, `geoMode must be one of: ${GEO_MODES.join(', ')}`);
    }

    let resolvedProxy = null;
    if (proxyProfile !== undefined) {
      if (typeof proxyProfile !== 'string' || !proxyProfile.trim()) {
        throw new ProfileError(400, 'proxyProfile must be a non-empty string');
      }
      const named = proxyProfiles[proxyProfile.toLowerCase()];
      if (!named) {
        const available = Object.keys(proxyProfiles);
        const suffix = available.length ? ` Available profiles: ${available.join(', ')}` : '';
        throw new ProfileError(400, `Unknown proxy profile: "${proxyProfile}".${suffix}`);
      }
      resolvedProxy = { source: 'named-profile', profileName: proxyProfile, ...named };
    } else if (proxy) {
      resolvedProxy = normalizeRawProxy(proxy);
    } else {
      resolvedProxy = serverProxy || null;
    }

    if (geoMode === 'proxy-locked' && resolvedProxy) {
      for (const field of ['locale', 'timezoneId', 'geolocation']) {
        if (input[field]) throw new ProfileError(400, `proxy-locked does not allow explicit ${field} overrides`);
      }
    }

    const resolvedContext = resolveContextOptions(input);
    const merged = geoMode === 'proxy-locked' && resolvedProxy
      ? {
          locale: resolvedProxy.locale,
          timezoneId: resolvedProxy.timezoneId,
          geolocation: resolvedProxy.geolocation,
          viewport: resolvedContext?.viewport,
        }
      : resolvedContext;

    const profile = { ...(merged || {}), geoMode, proxy: resolvedProxy };
    return { ...profile, signature: profileSignature({ proxy: resolvedProxy, geoMode, ...(merged || {}) }) };
  }

  /**
   * Translate a resolved profile into Playwright context options, layered on top
   * of the caller's defaults. Nothing is set when the profile carries nothing.
   */
  function contextOptionsFor(profile, { applyServerDefaultProxy = true } = {}) {
    const options = {};
    if (!profile) return options;
    if (profile.locale) options.locale = profile.locale;
    if (profile.timezoneId) options.timezoneId = profile.timezoneId;
    if (profile.geolocation) {
      options.geolocation = { latitude: profile.geolocation.latitude, longitude: profile.geolocation.longitude };
      // Camoufox only reports a geolocation prompt answer when the permission
      // is granted up front; keep any permissions the caller already set.
      options.permissions = ['geolocation'];
    }
    if (profile.viewport) options.viewport = { width: profile.viewport.width, height: profile.viewport.height };
    const serverDefaultOnly = profile.proxy?.source === 'server-default';
    if (profile.proxy?.server && (!serverDefaultOnly || applyServerDefaultProxy)) {
      options.proxy = {
        server: profile.proxy.server,
        ...(profile.proxy.username ? { username: profile.proxy.username } : {}),
        ...(profile.proxy.password ? { password: profile.proxy.password } : {}),
      };
    }
    return options;
  }

  return {
    allPresets,
    listPresets,
    listProxyProfiles,
    resolvePreset,
    resolveSessionProfile,
    contextOptionsFor,
    proxyProfileConfig: (name) => (typeof name === 'string' ? proxyProfiles[name.toLowerCase()] : undefined) || null,
    get serverProxy() { return serverProxy || null; },
    get proxyProfiles() { return proxyProfiles; },
  };
}
