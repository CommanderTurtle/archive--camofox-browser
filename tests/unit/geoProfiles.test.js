/**
 * Geo presets, proxy profiles and the hybrid geo/proxy session profile
 * (ported from the CamoFox 2.5.0 line's utils/presets.ts + proxy-profiles.ts).
 */

import { describe, test, expect, beforeEach, afterEach } from '@jest/globals';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  BUILT_IN_PRESETS, createProfileService, validateContextOptions, validateProxyProfile,
} from '../../lib/geo-profiles.js';

const SERVER_PROXY = { source: 'server-default', server: 'http://default.test:8080' };

function withFiles(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'camofox-profiles-'));
  const written = {};
  for (const [name, value] of Object.entries(files)) {
    written[name] = path.join(dir, name);
    fs.writeFileSync(written[name], typeof value === 'string' ? value : JSON.stringify(value));
  }
  return { dir, ...written };
}

describe('context option validation', () => {
  test('accepts BCP 47 locales, IANA zones, real coordinates and sane viewports', () => {
    expect(validateContextOptions({
      locale: 'ja-JP',
      timezoneId: 'Asia/Tokyo',
      geolocation: { latitude: 35.68, longitude: 139.69 },
      viewport: { width: 1440, height: 900 },
    })).toBeNull();
    expect(validateContextOptions({})).toBeNull();
  });

  test('rejects malformed identity options with an actionable message', () => {
    expect(validateContextOptions({ locale: 'japanese' })).toMatch(/BCP 47/);
    expect(validateContextOptions({ timezoneId: 'Mars/Olympus' })).toMatch(/IANA timezone/);
    expect(validateContextOptions({ geolocation: { latitude: 120, longitude: 0 } })).toMatch(/-90 and 90/);
    expect(validateContextOptions({ geolocation: { latitude: 1, longitude: 200 } })).toMatch(/-180 and 180/);
    expect(validateContextOptions({ viewport: { width: 100, height: 900 } })).toMatch(/320 and 3840/);
    expect(validateContextOptions({ viewport: { width: 1024, height: 100 } })).toMatch(/240 and 2160/);
  });

  test('proxy profiles need a server and string credentials', () => {
    expect(validateProxyProfile('a', { server: 'http://x.test:8080' })).toBeNull();
    expect(validateProxyProfile('a', { server: '' })).toMatch(/non-empty string "server"/);
    expect(validateProxyProfile('a', { server: 'http://x.test:8080', username: 7 })).toMatch(/username must be a string/);
    expect(validateProxyProfile('a', { server: 'http://x.test:8080', geolocation: { latitude: 200, longitude: 0 } }))
      .toMatch(/latitude must be a number between -90 and 90/);
  });
});

describe('preset table', () => {
  test('keeps the eight built-ins of the 2.5.0 line', () => {
    expect(Object.keys(BUILT_IN_PRESETS).sort()).toEqual(
      ['australia', 'germany', 'japan', 'singapore', 'uk', 'us-east', 'us-west', 'vietnam'],
    );
    expect(BUILT_IN_PRESETS.japan).toEqual({
      locale: 'ja-JP',
      timezoneId: 'Asia/Tokyo',
      geolocation: { latitude: 35.6895, longitude: 139.6917 },
    });
  });

  test('a custom preset file overrides built-ins of the same name', () => {
    const files = withFiles({
      presets: {
        japan: { locale: 'en-JP', timezoneId: 'Asia/Osaka' },
        'chile-clip': { locale: 'es-CL', timezoneId: 'America/Santiago', geolocation: { latitude: -33.45, longitude: -70.66 } },
      },
    });
    try {
      const service = createProfileService({ presetsFile: files.presets });
      expect(service.resolvePreset('japan').locale).toBe('en-JP');
      expect(service.listPresets().map((preset) => preset.name)).toContain('chile-clip');
      expect(service.listPresets().find((preset) => preset.name === 'japan')).not.toHaveProperty('viewport.width');
    } finally {
      fs.rmSync(files.dir, { recursive: true, force: true });
    }
  });

  test('a malformed preset file warns and falls back to built-ins', () => {
    const files = withFiles({ presets: '{ not json' });
    const warnings = [];
    try {
      const service = createProfileService({
        presetsFile: files.presets,
        log: (level) => warnings.push(level),
      });
      expect(service.resolvePreset('japan').locale).toBe('ja-JP');
      expect(warnings).toContain('warn');
    } finally {
      fs.rmSync(files.dir, { recursive: true, force: true });
    }
  });
});

describe('session profile resolution', () => {
  let files = null;
  beforeEach(() => {
    files = withFiles({
      profiles: {
        tokyo: {
          server: 'http://tokyo.test:8080',
          username: 'u',
          password: 'p',
          locale: 'ja-JP',
          timezoneId: 'Asia/Tokyo',
          geolocation: { latitude: 35.68, longitude: 139.69 },
        },
      },
    });
  });
  afterEach(() => fs.rmSync(files.dir, { recursive: true, force: true }));

  const service = () => createProfileService({
    proxyProfilesFile: files.profiles, serverProxy: SERVER_PROXY,
  });

  test('asks for nothing means changes nothing', () => {
    expect(service().resolveSessionProfile({})).toBeNull();
    expect(service().resolveSessionProfile(null)).toBeNull();
  });

  test('named profile beats raw override beats server default', () => {
    const svc = service();
    expect(svc.resolveSessionProfile({ proxyProfile: 'tokyo' }).proxy).toMatchObject({
      source: 'named-profile', server: 'http://tokyo.test:8080', username: 'u',
    });
    expect(svc.resolveSessionProfile({ proxy: { host: 'raw.test', port: '3128' } }).proxy)
      .toMatchObject({ source: 'raw-override', server: 'http://raw.test:3128' });
    expect(svc.resolveSessionProfile({ preset: 'uk' }).proxy).toMatchObject({ source: 'server-default' });
  });

  test('profile names are case-insensitive and unknown ones list what exists', () => {
    const svc = service();
    expect(svc.resolveSessionProfile({ proxyProfile: 'Tokyo' }).proxy.profileName).toBe('Tokyo');
    expect(() => svc.resolveSessionProfile({ proxyProfile: 'nope' })).toThrow(/Available profiles: tokyo/);
  });

  test('proxy-locked takes identity from the profile and refuses explicit overrides', () => {
    const svc = service();
    const locked = svc.resolveSessionProfile({ proxyProfile: 'tokyo', geoMode: 'proxy-locked' });
    expect(locked).toMatchObject({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo', geoMode: 'proxy-locked' });
    expect(() => svc.resolveSessionProfile({
      proxyProfile: 'tokyo', geoMode: 'proxy-locked', timezoneId: 'Europe/London',
    })).toThrow(/proxy-locked does not allow explicit timezoneId overrides/);
    // explicit-wins keeps the caller's zone above the profile's
    expect(svc.resolveSessionProfile({
      proxyProfile: 'tokyo', timezoneId: 'Europe/London',
    }).timezoneId).toBe('Europe/London');
  });

  test('an individual option overrides the named preset, and unknown presets list options', () => {
    const svc = service();
    expect(svc.resolveSessionProfile({ preset: 'japan', locale: 'en-GB' })).toMatchObject({
      locale: 'en-GB', timezoneId: 'Asia/Tokyo',
    });
    expect(() => svc.resolveSessionProfile({ preset: 'mars' })).toThrow(/Unknown preset: "mars"/);
    expect(() => svc.resolveSessionProfile({ locale: 'not a locale' })).toThrow(/BCP 47/);
  });

  test('geoMode is validated rather than silently defaulting', () => {
    expect(() => service().resolveSessionProfile({ preset: 'uk', geoMode: 'locked' })).toThrow(/explicit-wins, proxy-locked/);
  });

  test('the signature changes with the proxy and identity, not with key order', () => {
    const svc = service();
    const a = svc.resolveSessionProfile({ preset: 'uk', locale: 'en-GB' });
    const b = svc.resolveSessionProfile({ locale: 'en-GB', preset: 'uk' });
    const c = svc.resolveSessionProfile({ preset: 'uk', proxyProfile: 'tokyo' });
    expect(a.signature).toBe(b.signature);
    expect(a.signature).toHaveLength(12);
    expect(a.signature).not.toBe(c.signature);
  });

  test('context options carry geolocation permission and an explicit proxy only', () => {
    const svc = service();
    const options = svc.contextOptionsFor(svc.resolveSessionProfile({ proxyProfile: 'tokyo', geolocation: { latitude: 1, longitude: 2 } }));
    expect(options).toMatchObject({
      proxy: { server: 'http://tokyo.test:8080', username: 'u', password: 'p' },
      geolocation: { latitude: 1, longitude: 2 },
      permissions: ['geolocation'],
    });
    // A preset-only profile with a rotating pool must not pin the server proxy.
    const geoOnly = svc.contextOptionsFor(svc.resolveSessionProfile({ preset: 'japan' }), { applyServerDefaultProxy: false });
    expect(geoOnly).not.toHaveProperty('proxy');
    expect(geoOnly).toMatchObject({ locale: 'ja-JP', timezoneId: 'Asia/Tokyo' });
  });

  test('profile listings never leak credentials', () => {
    const listing = service().listProxyProfiles();
    expect(listing).toEqual([{
      name: 'tokyo',
      server: 'http://tokyo.test:8080',
      hasCredentials: true,
      locale: 'ja-JP',
      timezoneId: 'Asia/Tokyo',
      geolocation: { latitude: 35.68, longitude: 139.69 },
    }]);
    expect(JSON.stringify(listing)).not.toContain('"p"');
  });

  test('a malformed profile file yields no profiles', () => {
    const broken = withFiles({ profiles: { bad: { username: 'no server' } } });
    const warnings = [];
    try {
      const svc = createProfileService({ proxyProfilesFile: broken.profiles, log: (level) => warnings.push(level) });
      expect(svc.listProxyProfiles()).toEqual([]);
      expect(warnings).toContain('warn');
    } finally {
      fs.rmSync(broken.dir, { recursive: true, force: true });
    }
  });
});
