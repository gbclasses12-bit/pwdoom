import crypto from 'node:crypto';
import dns from 'node:dns/promises';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import express, {type Request, type Response} from 'express';
import {
  BRAND_NAME,
  DEFAULT_UA,
  GB_KEY_PATH,
  GB_MEDIA_PATH,
  HLS_DVR_QUERY_KEYS,
  HLS_SIGNING_QUERY_KEYS,
  HOP_BY_HOP_REQUEST_HEADERS,
  HOP_BY_HOP_RESPONSE_HEADERS,
  ICON_DIRECT_URL,
  ICON_LOCAL_PATH,
  ICON_PAGE_URL,
  MARCO_HOST,
  MARCO_ORIGIN,
  PW_HOST,
  PW_ORIGIN,
  UI_HOST,
  UI_ORIGIN,
  buildServerInfoFallbackJson,
  computeLiveStartEpochSec,
  convertExercisesToDppList,
  decodeMarcoEnvelope,
  extractHex24,
  inspectUserAccessToken,
  isAllowedExternalMediaUrl,
  isCloudflareChallengeResponse,
  isHex24,
  isPenpencilHlsKeyUri,
  isPrivateOrReservedIp,
  isSameOriginRequest,
  isUiBlockedOrRateLimitedHtml,
  isUnwantedBannerOrLogoUrl,
  isValidAesKeyHex,
  mapPwApiRequestToMarcoPath,
  mapPwApiRequestToUiPath,
  mapUiApiRequestToPwPath,
  rewriteBrandAndOriginStrings,
  rewriteCspHeader,
  rewriteNtHtmlOrRsc,
  rewriteNtJsChunk,
  rewriteNtJsonResponse,
  sanitizeRedirectPath,
  shouldFallbackApiToPw,
  shouldFallbackPwToMarco,
  shouldFallbackPwToUi,
  shouldRouteApiToPwDirect,
  unwrapProxyMediaUrl,
} from './lib/gb-hybrid.ts';
import {
  DEFAULT_UI_CSS_PATHS,
  isFallbackUiPath,
  renderFallbackPageHtml,
  renderLoginGateHtml,
} from './lib/gb-fallback-pages.ts';

let cachedUiCssPaths: string[] = DEFAULT_UI_CSS_PATHS;
function extractAndCacheCssPaths(html: string) {
  const matches = html.match(/\/_next\/static\/css\/[a-zA-Z0-9._-]+\.css/g);
  if (matches && matches.length > 0) {
    cachedUiCssPaths = [...new Set(matches)];
  }
}

const STATIC_CACHE_MAX = 150;
const staticAssetCache = new Map<string, {buffer: Buffer; contentType: string}>();
const staticRawAssetCache = new Map<string, {buffer: Buffer; contentType: string}>();
const staticRawInFlight = new Map<string, Promise<{buffer: Buffer; contentType: string} | null>>();
const STATIC_DISK_CACHE_DIR = path.join(os.tmpdir(), 'pw-doom-static-cache');
const UI_HTML_CACHE_MAX = 200;
const UI_HTML_FRESH_MS = 3 * 60_000;
const UI_HTML_STALE_MS = 24 * 60 * 60_000;
const uiHtmlCache = new Map<string, string>();
const uiHtmlCacheAt = new Map<string, number>();

const UI_RSC_CACHE_MAX = 220;
const UI_RSC_FRESH_MS = 3 * 60_000;
const UI_RSC_STALE_MS = 6 * 60 * 60_000;
const uiRscCache = new Map<string, {body: string; contentType: string; at: number}>();

const API_CACHE_MAX = 350;
const API_CACHE_FRESH_MS = 5 * 60_000;
const API_CACHE_EMPTY_FRESH_MS = 60_000;
const API_CACHE_STALE_MS = 6 * 60 * 60_000;
const apiResponseCache = new Map<string, {body: string; contentType: string; at: number; isEmpty: boolean}>();
const apiCacheInFlight = new Map<string, Promise<string | null>>();
const warmupCooldown = new Map<string, number>();

const CATALOG_CACHEABLE_PATHS = new Set([
  '/api/AllBatches',
  '/api/searchBatch',
  '/api/deep-search',
  '/api/BatchInfo',
  '/api/SubjectInfo',
  '/api/TopicInfo',
  '/api/Schedule',
  '/api/GetPdf',
  '/api/dpp-list',
  '/api/batch-tests',
  '/api/test-instructions',
  '/api/todays-schedule',
  '/api/weekly-schedule',
  '/api/weekly-schedules',
]);

const DPP_TEST_CACHE_MAX = 100;
const cachedDppTests = new Map<string, string>();
let cachedUiBatchPage1: unknown[] = [];
let cachedServerInfoJson = '';
let uiCooldownUntil = 0;

function cacheStaticRawAsset(key: string, buffer: Buffer, contentType: string) {
  if (staticRawAssetCache.size >= STATIC_CACHE_MAX) {
    const firstKey = staticRawAssetCache.keys().next().value;
    if (firstKey) staticRawAssetCache.delete(firstKey);
  }
  staticRawAssetCache.set(key, {buffer, contentType});
}

function getStaticDiskCachePath(assetPathWithQuery: string): string {
  const hash = crypto.createHash('sha256').update(assetPathWithQuery).digest('hex');
  return path.join(STATIC_DISK_CACHE_DIR, `${hash}.json`);
}

function readStaticRawFromDisk(assetPathWithQuery: string): {buffer: Buffer; contentType: string} | null {
  try {
    const p = getStaticDiskCachePath(assetPathWithQuery);
    if (!fs.existsSync(p)) return null;
    const raw = JSON.parse(fs.readFileSync(p, 'utf8')) as {ct?: string; b64?: string};
    if (!raw?.b64) return null;
    const buffer = Buffer.from(raw.b64, 'base64');
    if (buffer.length === 0) return null;
    return {buffer, contentType: raw.ct || 'application/octet-stream'};
  } catch {
    return null;
  }
}

function writeStaticRawToDisk(assetPathWithQuery: string, buffer: Buffer, contentType: string): void {
  try {
    fs.mkdirSync(STATIC_DISK_CACHE_DIR, {recursive: true});
    const p = getStaticDiskCachePath(assetPathWithQuery);
    fs.writeFileSync(p, JSON.stringify({ct: contentType, b64: buffer.toString('base64')}), {mode: 0o600});
  } catch {
    // Non-fatal disk cache write failure
  }
}

function isInvalidStaticAssetPayload(assetPath: string, contentType: string, buf: Buffer): boolean {
  const ct = contentType.toLowerCase();
  if (ct.includes('text/html')) return true;
  if ((assetPath.endsWith('.js') || assetPath.endsWith('.mjs') || assetPath.endsWith('.css')) && buf.length > 0) {
    const head = buf.subarray(0, 256).toString('utf8').trimStart().toLowerCase();
    if (head.startsWith('<!doctype') || head.startsWith('<html')) return true;
  }
  return false;
}

async function fetchRawStaticAssetWithRetry(assetPathWithQuery: string): Promise<{buffer: Buffer; contentType: string} | null> {
  const memHit = staticRawAssetCache.get(assetPathWithQuery);
  if (memHit) return memHit;

  const diskHit = readStaticRawFromDisk(assetPathWithQuery);
  if (diskHit && !isInvalidStaticAssetPayload(assetPathWithQuery, diskHit.contentType, diskHit.buffer)) {
    cacheStaticRawAsset(assetPathWithQuery, diskHit.buffer, diskHit.contentType);
    return diskHit;
  }

  const existingPromise = staticRawInFlight.get(assetPathWithQuery);
  if (existingPromise) return existingPromise;

  const run = (async (): Promise<{buffer: Buffer; contentType: string} | null> => {
    const target = new URL(assetPathWithQuery, UI_ORIGIN).toString();
    const timeouts = [12_000, 15_000, 18_000];
    for (let attempt = 0; attempt < timeouts.length; attempt++) {
      try {
        const res = await fetch(target, {
          method: 'GET',
          headers: {
            'user-agent': DEFAULT_UA,
            accept: '*/*',
            referer: `${UI_ORIGIN}/study/batches`,
          },
          redirect: 'manual',
          signal: AbortSignal.timeout(timeouts[attempt]),
        });
        if (res.ok) {
          const ct = res.headers.get('content-type') || 'application/octet-stream';
          const buf = Buffer.from(await res.arrayBuffer());
          if (buf.length > 0 && !isInvalidStaticAssetPayload(assetPathWithQuery, ct, buf)) {
            cacheStaticRawAsset(assetPathWithQuery, buf, ct);
            writeStaticRawToDisk(assetPathWithQuery, buf, ct);
            return {buffer: buf, contentType: ct};
          }
        } else {
          await res.arrayBuffer().catch(() => {});
        }
      } catch {
        // Retry on transient timeout / network stall
      }
      if (attempt + 1 < timeouts.length) {
        await new Promise((r) => setTimeout(r, 250 * (attempt + 1)));
      }
    }
    return null;
  })().finally(() => {
    staticRawInFlight.delete(assetPathWithQuery);
  });

  staticRawInFlight.set(assetPathWithQuery, run);
  return run;
}

async function warmupCriticalStaticAssets(): Promise<void> {
  try {
    const pathsToDiscover = ['/study', '/study/batches', '/study/mybatches', '/watch', '/live', '/history', '/contact'];
    const discovered = new Set<string>();
    const defaultOrigin = `http://127.0.0.1:${process.env.PORT || 3000}`;

    const fetchTextWithRetry = async (url: string, headers: Record<string, string>, timeoutMs: number) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await fetch(url, {headers, signal: AbortSignal.timeout(timeoutMs)});
          if (r.ok) return r;
        } catch {
          // retry once
        }
        await new Promise((res) => setTimeout(res, 300));
      }
      return null;
    };

    await Promise.allSettled(
      pathsToDiscover.map(async (p) => {
        const htmlTask = fetchTextWithRetry(`${UI_ORIGIN}${p}`, {'user-agent': DEFAULT_UA, accept: 'text/html'}, 12_000)
          .then(async (r) => {
            if (!r) return;
            const html = await r.text();
            if (isUiBlockedOrRateLimitedHtml(html) || !isRealNextHtml(html)) return;
            extractAndCacheCssPaths(html);
            const rewritten = rewriteNtHtmlOrRsc(html, defaultOrigin, true, p);
            cacheUiHtml(`${defaultOrigin}|${p}`, rewritten);
            const tplKey = getStaticUiTemplateKey(p);
            if (tplKey) uiHtmlCache.set(`raw|${tplKey}`, html);
            const matches = html.match(/\/_next\/static\/[^\s"'<>)]+?\.(?:js|css)/g) || [];
            for (const m of matches) {
              if (
                m.includes('/2313-') ||
                m.includes('/5868.') ||
                m.includes('/watch/page-') ||
                m.includes('/live/page-') ||
                m.includes('/layout-') ||
                m.endsWith('.css')
              ) {
                discovered.add(m);
              }
            }
          })
          .catch(() => {});

        const rscTask = fetchTextWithRetry(
          `${UI_ORIGIN}${p}?_rsc=1`,
          {
            'user-agent': DEFAULT_UA,
            accept: '*/*',
            rsc: '1',
            referer: `${UI_ORIGIN}/study/batches`,
            'next-router-state-tree': '%5B%22%22%2C%7B%7D%2Cnull%2Cnull%2Ctrue%5D',
          },
          12_000,
        )
          .then(async (rr) => {
            if (!rr) return;
            const rct = (rr.headers.get('content-type') || '').toLowerCase();
            if (!rct.includes('text/x-component')) return;
            const rscTxt = await rr.text();
            if (rscTxt && !isUiBlockedOrRateLimitedHtml(rscTxt)) {
              cacheUiRsc(`${defaultOrigin}|${p}|`, rewriteNtHtmlOrRsc(rscTxt, defaultOrigin, false, p), rct);
              uiRscCache.set(`raw|rsc:${p}`, {body: rscTxt, contentType: rct, at: Date.now()});
            }
          })
          .catch(() => {});

        await Promise.allSettled([htmlTask, rscTask]);
      }),
    );

    const list = Array.from(discovered).slice(0, 16);
    for (let i = 0; i < list.length; i += 4) {
      await Promise.allSettled(list.slice(i, i + 4).map((assetPath) => fetchRawStaticAssetWithRetry(assetPath)));
    }
  } catch {
    // Best-effort startup warmup
  }
}

const PW_API_KEY = (process.env.PW_API_KEY || '').trim();
const PW_ACCESS_TOKEN = (process.env.PW_ACCESS_TOKEN || '').trim();
const PW_REFRESH_TOKEN = (process.env.PW_REFRESH_TOKEN || '').trim();
const PW_VERIFY_COOKIE = (process.env.PW_VERIFY_COOKIE || '').trim();
const UI_VIDEO_COOKIE = (process.env.UI_VIDEO_COOKIE || '').trim();
const REQUIRE_LOGIN_GATE = process.env.REQUIRE_LOGIN_GATE === 'true';

const PW_AUTH_MUTATING_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/verify-otp',
  '/api/auth/resend-otp',
  '/api/auth/logout',
]);

function getAuthSessionSecret(): string {
  if (!authSessionSecret) {
    authSessionSecret = process.env.MEDIA_PROXY_SECRET || crypto.randomBytes(32).toString('hex');
  }
  return authSessionSecret;
}

function signUserAuthMarker(ttlSeconds = 2592000): string {
  const expMs = Date.now() + ttlSeconds * 1000;
  const payload = `v1.${expMs}`;
  const sig = crypto.createHmac('sha256', getAuthSessionSecret()).update(payload).digest('base64url');
  return `${payload}.${sig}`;
}

function verifyUserAuthMarker(raw: string | undefined | null): boolean {
  const val = String(raw || '').trim();
  if (!val) return false;
  const parts = val.split('.');
  if (parts.length !== 3 || parts[0] !== 'v1') return false;
  const expMs = Number(parts[1]);
  if (!Number.isFinite(expMs) || expMs <= Date.now() + 10_000) return false;
  const expected = crypto
    .createHmac('sha256', getAuthSessionSecret())
    .update(`${parts[0]}.${parts[1]}`)
    .digest('base64url');
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(parts[2], 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function isUsableUserAccessToken(token?: string | null): boolean {
  const kind = inspectUserAccessToken(token);
  return kind === 'valid_jwt' || kind === 'opaque';
}

function isValidBrowserOwnerSession(cookies: Map<string, string>): boolean {
  const tokenKind = inspectUserAccessToken(cookies.get('accessToken'));
  if (tokenKind === 'empty' || tokenKind === 'invalid_jwt') return false;
  const marker = cookies.get('gb_user_auth');
  if (verifyUserAuthMarker(marker)) return true;
  return tokenKind === 'valid_jwt' && marker === '1';
}

function getActiveSharedAccount(): SharedAccountCache | null {
  const now = Date.now();
  const cachedValid =
    cachedSharedAccount &&
    isUsableUserAccessToken(cachedSharedAccount.accessToken) &&
    cachedSharedAccount.expiresAt > now + 30_000
      ? cachedSharedAccount
      : null;

  if (PW_ACCESS_TOKEN && isUsableUserAccessToken(PW_ACCESS_TOKEN)) {
    const envExpiresAt = decodeJwtExpiryMs(PW_ACCESS_TOKEN, 60 * 24 * 30);
    if (cachedValid && cachedValid.expiresAt > envExpiresAt) {
      return cachedValid;
    }
    if (envExpiresAt > now + 30_000) {
      return {
        accessToken: PW_ACCESS_TOKEN,
        refreshToken: PW_REFRESH_TOKEN || cachedSharedAccount?.refreshToken || '',
        dv: cachedSharedAccount?.dv || cachedVerifySession?.dv || '',
        verifyValue: PW_VERIFY_COOKIE || cachedSharedAccount?.verifyValue || cachedVerifySession?.verifyValue || '',
        expiresAt: envExpiresAt,
        capturedAt: cachedSharedAccount?.capturedAt || now,
      };
    }
  }

  return cachedValid;
}

function hasSharedRefreshFallback(): boolean {
  return Boolean((cachedSharedAccount && cachedSharedAccount.refreshToken) || PW_REFRESH_TOKEN);
}

function hasActiveSharedAccount(): boolean {
  return Boolean(PW_API_KEY || getActiveSharedAccount() || hasSharedRefreshFallback());
}

function isAuthenticatedUser(cookies: Map<string, string>): boolean {
  if (hasActiveSharedAccount()) return true;
  return isValidBrowserOwnerSession(cookies);
}

function lockInSharedAccount(
  args: {accessToken: string; refreshToken?: string; dv?: string; verifyValue?: string},
  forceReplace = false,
): boolean {
  const cleanAccess = String(args.accessToken || '').trim();
  if (!isUsableUserAccessToken(cleanAccess)) return false;
  if (!forceReplace && getActiveSharedAccount()) return false;

  const expiresAt = decodeJwtExpiryMs(cleanAccess, 60 * 24 * 15);
  if (expiresAt <= Date.now() + 30_000) return false;

  const prev = cachedSharedAccount;
  cachedSharedAccount = {
    accessToken: cleanAccess,
    refreshToken: String(args.refreshToken || '').trim() || prev?.refreshToken || PW_REFRESH_TOKEN || '',
    dv: String(args.dv || '').trim() || prev?.dv || cachedVerifySession?.dv || crypto.randomUUID(),
    verifyValue: String(args.verifyValue || '').trim() || prev?.verifyValue || cachedVerifySession?.verifyValue || '',
    expiresAt,
    capturedAt: Date.now(),
  };
  saveRuntimeCache();
  return true;
}

function maybeCaptureSharedAccountFromRequest(cookies: Map<string, string>): void {
  if (!isValidBrowserOwnerSession(cookies)) return;
  const incomingAccess = String(cookies.get('accessToken') || '').trim();
  if (!isUsableUserAccessToken(incomingAccess)) return;

  const incomingRefresh = String(cookies.get('refreshToken') || '').trim();
  const incomingDv = String(cookies.get('dv') || '').trim();
  const incomingVerify = String(cookies.get('deltaverse_cf_verify') || '').trim();

  if (!getActiveSharedAccount()) {
    lockInSharedAccount(
      {
        accessToken: incomingAccess,
        refreshToken: incomingRefresh,
        dv: incomingDv,
        verifyValue: incomingVerify,
      },
      false,
    );
    return;
  }

  if (cachedSharedAccount && cachedSharedAccount.accessToken === incomingAccess) {
    let changed = false;
    if (incomingRefresh && !cachedSharedAccount.refreshToken) {
      cachedSharedAccount.refreshToken = incomingRefresh;
      changed = true;
    }
    if (incomingDv && !cachedSharedAccount.dv) {
      cachedSharedAccount.dv = incomingDv;
      changed = true;
    }
    if (
      incomingVerify &&
      decodeJwtExpiryMs(incomingVerify, 0) > Date.now() + 60_000 &&
      decodeJwtExpiryMs(incomingVerify, 0) > decodeJwtExpiryMs(cachedSharedAccount.verifyValue, 0)
    ) {
      cachedSharedAccount.verifyValue = incomingVerify;
      changed = true;
    }
    if (changed) saveRuntimeCache();
  }
}

const ownerCookieVerifyCache = new Map<string, {valid: boolean; at: number}>();

async function ensurePermanentAuth(
  req: Request,
  cookies: Map<string, string>,
  extraSetCookies: string[],
  isHttps: boolean,
): Promise<{authenticated: boolean; sharedAccount: boolean; isOwner: boolean}> {
  const activeShared = getActiveSharedAccount();
  let isOwner = isValidBrowserOwnerSession(cookies);

  if (activeShared) {
    // Proactively refresh in background when accessToken is within 24h of expiry
    if (activeShared.expiresAt - Date.now() < 24 * 60 * 60 * 1000 && hasSharedRefreshFallback()) {
      void tryRefreshSharedAccountToken(req, cookies);
    }
    // Keep owner's browser cookies renewed so they never expire after restart
    if (isOwner) {
      const marker = cookies.get('gb_user_auth') || '';
      const markerExp = Number(marker.split('.')[1] || 0);
      if (!markerExp || markerExp - Date.now() < 180 * 24 * 60 * 60 * 1000) {
        extraSetCookies.push(buildAuthCookieHeader('gb_user_auth', signUserAuthMarker(31536000), 31536000, isHttps));
        extraSetCookies.push(buildAuthCookieHeader('accessToken', activeShared.accessToken, 2592000, isHttps));
        if (activeShared.refreshToken) {
          extraSetCookies.push(buildAuthCookieHeader('refreshToken', activeShared.refreshToken, 31536000, isHttps));
        }
      }
    }
    return {authenticated: true, sharedAccount: true, isOwner};
  }

  // If accessToken expired or container restarted with refreshToken available, silently renew shared session now
  if (hasSharedRefreshFallback()) {
    const refreshed = await tryRefreshSharedAccountToken(req, cookies);
    const renewed = getActiveSharedAccount();
    if (refreshed && renewed) {
      if (isOwner) {
        extraSetCookies.push(buildAuthCookieHeader('gb_user_auth', signUserAuthMarker(31536000), 31536000, isHttps));
        extraSetCookies.push(buildAuthCookieHeader('accessToken', renewed.accessToken, 2592000, isHttps));
        if (renewed.refreshToken) {
          extraSetCookies.push(buildAuthCookieHeader('refreshToken', renewed.refreshToken, 31536000, isHttps));
        }
      }
      return {authenticated: true, sharedAccount: true, isOwner};
    }
  }

  if (isOwner) {
    maybeCaptureSharedAccountFromRequest(cookies);
    return {authenticated: true, sharedAccount: hasActiveSharedAccount(), isOwner: true};
  }

  // Recovery after container sleep/secret rotation: validate browser's PW accessToken/refreshToken live with PW_ORIGIN
  const rawAccess = String(cookies.get('accessToken') || '').trim();
  const rawRefresh = String(cookies.get('refreshToken') || '').trim();
  const accessKind = inspectUserAccessToken(rawAccess);
  const canTryRecover = accessKind === 'valid_jwt' || accessKind === 'opaque' || Boolean(rawRefresh);
  if (canTryRecover) {
    const tokenKey = crypto.createHash('sha256').update(`${rawAccess}|${rawRefresh}`).digest('hex').slice(0, 24);
    const cachedCheck = ownerCookieVerifyCache.get(tokenKey);
    if (cachedCheck && Date.now() - cachedCheck.at < 5 * 60_000 && !cachedCheck.valid) {
      return {authenticated: Boolean(PW_API_KEY), sharedAccount: Boolean(PW_API_KEY), isOwner: false};
    }

    try {
      const checkCookies = new Map<string, string>();
      if (accessKind === 'valid_jwt' || accessKind === 'opaque') {
        checkCookies.set('accessToken', rawAccess);
      }
      if (rawRefresh) {
        checkCookies.set('refreshToken', rawRefresh);
      }
      let verifyDv = cookies.get('dv') || cachedVerifySession?.dv || '';
      let verifyVal = cookies.get('deltaverse_cf_verify') || '';
      if (!verifyVal || decodeJwtExpiryMs(verifyVal, 0) <= Date.now() + 30_000) {
        if (cachedVerifySession && cachedVerifySession.expiresAt - Date.now() > 60_000) {
          verifyVal = cachedVerifySession.verifyValue;
          verifyDv = cachedVerifySession.dv;
        } else {
          const v = await acquireFallbackVerifySession(req, cookies, false);
          if (v.ok && v.verifyCookieValue && v.dvValue) {
            verifyVal = v.verifyCookieValue;
            verifyDv = v.dvValue;
          }
        }
      }
      if (verifyDv) checkCookies.set('dv', verifyDv);
      if (verifyVal) checkCookies.set('deltaverse_cf_verify', verifyVal);

      const ua = getUpstreamUserAgent(req);
      if (isPwOriginDown()) {
        return {authenticated: Boolean(hasActiveSharedAccount()), sharedAccount: Boolean(hasActiveSharedAccount()), isOwner: false};
      }
      let r = await fetch(`${PW_ORIGIN}/api/guest/check-session`, {
        method: 'GET',
        headers: {
          accept: 'application/json, text/plain, */*',
          'user-agent': ua,
          origin: PW_ORIGIN,
          referer: `${PW_ORIGIN}/study`,
          cookie: serializeCookieMap(checkCookies),
          'sec-fetch-site': 'same-origin',
          'sec-fetch-mode': 'cors',
          'sec-fetch-dest': 'empty',
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(10_000),
      });

      if (r.status === 401 || r.status === 403) {
        const v2 = await acquireFallbackVerifySession(req, checkCookies, true);
        if (v2.ok && v2.verifyCookieValue && v2.dvValue) {
          checkCookies.set('dv', v2.dvValue);
          checkCookies.set('deltaverse_cf_verify', v2.verifyCookieValue);
          // Retry with refreshToken only if accessToken was stale
          if (rawRefresh && r.status === 401) {
            checkCookies.delete('accessToken');
          }
          r = await fetch(`${PW_ORIGIN}/api/guest/check-session`, {
            method: 'GET',
            headers: {
              accept: 'application/json, text/plain, */*',
              'user-agent': ua,
              origin: PW_ORIGIN,
              referer: `${PW_ORIGIN}/study`,
              cookie: serializeCookieMap(checkCookies),
              'sec-fetch-site': 'same-origin',
              'sec-fetch-mode': 'cors',
              'sec-fetch-dest': 'empty',
            },
            redirect: 'manual',
            signal: AbortSignal.timeout(10_000),
          });
        }
      }

      if (r.ok) {
        const body = (await r.json().catch(() => null)) as {
          valid?: boolean;
          user?: {isGuest?: boolean};
        } | null;
        if (body?.valid === true && body.user && body.user.isGuest !== true) {
          const setCookies = extractSetCookieValues(r);
          const rawNewAccess = extractCookieByName(setCookies, 'accessToken');
          const rawNewRefresh = extractCookieByName(setCookies, 'refreshToken');
          const newAccess = (rawNewAccess ? parseCookieValueFromSetHeader(rawNewAccess, 'accessToken') : '') || rawAccess;
          const newRefresh =
            (rawNewRefresh ? parseCookieValueFromSetHeader(rawNewRefresh, 'refreshToken') : '') || rawRefresh;
          if (newAccess && isUsableUserAccessToken(newAccess)) {
            lockInSharedAccount(
              {
                accessToken: newAccess,
                refreshToken: newRefresh,
                dv: checkCookies.get('dv') || '',
                verifyValue: checkCookies.get('deltaverse_cf_verify') || '',
              },
              true,
            );
            extraSetCookies.push(buildAuthCookieHeader('gb_user_auth', signUserAuthMarker(31536000), 31536000, isHttps));
            extraSetCookies.push(buildAuthCookieHeader('accessToken', newAccess, 2592000, isHttps));
            if (newRefresh) {
              extraSetCookies.push(buildAuthCookieHeader('refreshToken', newRefresh, 31536000, isHttps));
            }
            ownerCookieVerifyCache.set(tokenKey, {valid: true, at: Date.now()});
            return {authenticated: true, sharedAccount: true, isOwner: true};
          }
        }
      }
      if (r.status === 401 || r.status === 403) {
        ownerCookieVerifyCache.set(tokenKey, {valid: false, at: Date.now()});
      }
    } catch {
      // Transient check failure
    }
  }

  return {authenticated: Boolean(PW_API_KEY), sharedAccount: Boolean(PW_API_KEY), isOwner: false};
}

function buildClearAuthCookies(isHttps: boolean): string[] {
  return ['accessToken', 'refreshToken', 'gb_user_auth', 'deltaverse_cf_verify'].map((name) =>
    buildAuthCookieHeader(name, '', 0, isHttps),
  );
}

function isPublicGatePath(method: string, pathname: string): boolean {
  if (
    pathname === ICON_LOCAL_PATH ||
    pathname === '/gb-icon.png' ||
    pathname === '/favicon.ico' ||
    pathname === '/_next/image' ||
    pathname === '/gb-study-cloudflare-pages.zip' ||
    pathname === '/pwgbstudy.zip' ||
    pathname === '/pw-doom.zip'
  ) {
    return true;
  }
  if (
    method === 'GET' &&
    (pathname.startsWith('/_next/static/') ||
      /\.(?:css|js|mjs|png|jpg|jpeg|svg|webp|ico|woff2?)$/i.test(pathname))
  ) {
    return true;
  }
  if (
    pathname === '/api/auth/login' ||
    pathname === '/api/auth/verify-otp' ||
    pathname === '/api/auth/resend-otp' ||
    pathname === '/api/auth/logout' ||
    pathname === '/api/auth/session' ||
    pathname === '/api/auth/serverInfo' ||
    pathname === '/api/video-security/status' ||
    pathname === '/api/video-security/verify'
  ) {
    return true;
  }
  if (
    method === 'POST' &&
    (pathname === '/api/track-anon' ||
      pathname === '/api/origin-beacon' ||
      pathname === '/api/verify/diag' ||
      pathname === '/api/log')
  ) {
    return true;
  }
  return false;
}

function mergeCookieString(target: Map<string, string>, rawCookieStr: string, overwrite = false): void {
  if (!rawCookieStr) return;
  for (const part of rawCookieStr.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key && val && (overwrite || !target.has(key))) {
      target.set(key, val);
    }
  }
}

function markUiLimited(ms = 4_000) {
  uiCooldownUntil = Date.now() + ms;
}

function isUiCoolingDown(): boolean {
  return Date.now() < uiCooldownUntil;
}

function isUiBlockedStatus(status: number): boolean {
  return status === 402 || status === 429 || status >= 500;
}

const ORIGIN_DOWN_COOLDOWN_MS = 25_000;
const PW_CHALLENGE_COOLDOWN_MS = 45_000;
let pwOriginDownUntil = 0;
let pwChallengeDownUntil = 0;
let marcoOriginDownUntil = 0;

function isPwOriginDown(): boolean {
  return Date.now() < pwOriginDownUntil;
}

function markPwOriginDown(): void {
  pwOriginDownUntil = Date.now() + ORIGIN_DOWN_COOLDOWN_MS;
}

function clearPwOriginDown(): void {
  pwOriginDownUntil = 0;
}

function isPwChallenged(): boolean {
  return Date.now() < pwChallengeDownUntil;
}

function markPwChallenged(ms = PW_CHALLENGE_COOLDOWN_MS): void {
  pwChallengeDownUntil = Date.now() + ms;
}

function clearPwChallenged(): void {
  pwChallengeDownUntil = 0;
}

const VOD_HLS_CACHE_MAX = 200;
const VOD_HLS_CACHE_TTL_MS = 5 * 60_000;
const vodHlsCache = new Map<string, {playlist: string; at: number}>();

function getCachedVodHls(key: string): string | null {
  const entry = vodHlsCache.get(key);
  if (!entry) return null;
  if (Date.now() - entry.at > VOD_HLS_CACHE_TTL_MS) {
    vodHlsCache.delete(key);
    return null;
  }
  // Refresh LRU position
  vodHlsCache.delete(key);
  vodHlsCache.set(key, entry);
  return entry.playlist;
}

function setCachedVodHls(key: string, playlist: string): void {
  if (!key || !playlist) return;
  if (vodHlsCache.has(key)) vodHlsCache.delete(key);
  if (vodHlsCache.size >= VOD_HLS_CACHE_MAX) {
    const firstKey = vodHlsCache.keys().next().value;
    if (firstKey) vodHlsCache.delete(firstKey);
  }
  vodHlsCache.set(key, {playlist, at: Date.now()});
}

const MARCO_DOWN_COOLDOWN_MS = 5_000;
let marcoConsecutiveTimeouts = 0;

function isHostUnreachableError(err: unknown): boolean {
  if (!err || typeof err !== 'object') return true;
  const anyErr = err as {name?: string; code?: string; message?: string; cause?: {code?: string; message?: string}};
  const name = String(anyErr.name || '');
  if (name === 'TimeoutError' || name === 'AbortError') return false;
  const code = String(anyErr.code || anyErr.cause?.code || '');
  if (/^(ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|ENETUNREACH|EPIPE|UND_ERR_CONNECT_TIMEOUT)$/i.test(code)) {
    return true;
  }
  const msg = `${anyErr.message || ''} ${anyErr.cause?.message || ''}`.toLowerCase();
  return msg.includes('econnrefused') || msg.includes('enotfound') || msg.includes('fetch failed') || msg.includes('network');
}

function isMarcoOriginDown(): boolean {
  return Date.now() < marcoOriginDownUntil;
}

function markMarcoOriginDown(force = false): void {
  marcoConsecutiveTimeouts += 1;
  if (force || marcoConsecutiveTimeouts >= 5) {
    marcoOriginDownUntil = Date.now() + MARCO_DOWN_COOLDOWN_MS;
  }
}

function clearMarcoOriginDown(): void {
  marcoOriginDownUntil = 0;
  marcoConsecutiveTimeouts = 0;
}

function makePwUnavailableResponse(): globalThis.Response {
  return new globalThis.Response(
    JSON.stringify({success: false, code: 'PW_ORIGIN_UNAVAILABLE', message: 'Primary origin temporarily unavailable'}),
    {status: 503, headers: {'content-type': 'application/json; charset=utf-8'}},
  );
}

function getStaticUiTemplateKey(pathname: string): string {
  const norm = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (norm === '/study') return 'tpl:/study';
  if (norm === '/study/batches') return 'tpl:/study/batches';
  if (norm === '/study/mybatches' || norm === '/study/my-batches') return 'tpl:/study/mybatches';
  if (norm === '/watch') return 'tpl:/watch';
  if (norm === '/live') return 'tpl:/live';
  if (norm === '/history' || norm === '/study/history') return 'tpl:/history';
  if (norm === '/contact') return 'tpl:/contact';
  return '';
}

function isRealNextHtml(html: string): boolean {
  return Boolean(
    html &&
      html.includes('/_next/static/') &&
      !html.includes('NEXT_HTTP_ERROR_FALLBACK') &&
      !html.includes('__next_error__'),
  );
}

function cacheUiHtml(key: string, html: string) {
  if (!isRealNextHtml(html)) return;
  if (uiHtmlCache.has(key)) uiHtmlCache.delete(key);
  if (uiHtmlCache.size >= UI_HTML_CACHE_MAX) {
    const firstKey = uiHtmlCache.keys().next().value;
    if (firstKey) {
      uiHtmlCache.delete(firstKey);
      uiHtmlCacheAt.delete(firstKey);
    }
  }
  uiHtmlCache.set(key, html);
  uiHtmlCacheAt.set(key, Date.now());
  const sep = key.indexOf('|');
  if (sep > 0) {
    const origin = key.slice(0, sep);
    const pathOnly = key.slice(sep + 1).split('?')[0];
    const tplKey = getStaticUiTemplateKey(pathOnly);
    if (tplKey) {
      uiHtmlCache.set(`${origin}|${tplKey}`, html);
      uiHtmlCacheAt.set(`${origin}|${tplKey}`, Date.now());
    }
  }
}

function getCachedUiHtml(proxyOrigin: string, pathname: string, searchStr: string): string | null {
  const normPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const tplKey = getStaticUiTemplateKey(normPath);
  const direct =
    uiHtmlCache.get(`${proxyOrigin}|${normPath}${searchStr}`) ||
    uiHtmlCache.get(`${proxyOrigin}|${normPath}`) ||
    (tplKey ? uiHtmlCache.get(`${proxyOrigin}|${tplKey}`) : null) ||
    null;
  if (direct) return direct;
  if (tplKey) {
    const rawTpl = uiHtmlCache.get(`raw|${tplKey}`);
    if (rawTpl) return rewriteNtHtmlOrRsc(rawTpl, proxyOrigin, true, normPath);
  }
  return null;
}

function getCachedUiHtmlWithFreshness(
  proxyOrigin: string,
  pathname: string,
  searchStr: string,
): {html: string; fresh: boolean; staleOk: boolean} | null {
  const normPath = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  const k1 = `${proxyOrigin}|${normPath}${searchStr}`;
  const k2 = `${proxyOrigin}|${normPath}`;
  const tplKey = getStaticUiTemplateKey(normPath);
  const k3 = tplKey ? `${proxyOrigin}|${tplKey}` : '';
  const key = uiHtmlCache.has(k1) ? k1 : uiHtmlCache.has(k2) ? k2 : k3 && uiHtmlCache.has(k3) ? k3 : '';
  if (key) {
    const html = uiHtmlCache.get(key)!;
    const age = Date.now() - (uiHtmlCacheAt.get(key) || 0);
    if (age <= UI_HTML_STALE_MS) {
      return {html, fresh: age <= UI_HTML_FRESH_MS, staleOk: true};
    }
  }
  // Origin-agnostic startup template fallback (makes custom live domains like pwgbstudy.ai.studio instant on cold hit!)
  if (tplKey) {
    const rawTpl = uiHtmlCache.get(`raw|${tplKey}`);
    if (rawTpl) {
      return {html: rewriteNtHtmlOrRsc(rawTpl, proxyOrigin, true, normPath), fresh: false, staleOk: true};
    }
  }
  return null;
}

function isCacheableStudyRoute(pathname: string): boolean {
  const norm = pathname.length > 1 ? pathname.replace(/\/+$/, '') : pathname;
  if (norm.startsWith('/api/') || norm.startsWith('/_next/') || norm.startsWith('/auth')) return false;
  return (
    norm === '/study' ||
    norm === '/study/batches' ||
    norm === '/study/mybatches' ||
    norm === '/study/my-batches' ||
    norm === '/study/history' ||
    norm.startsWith('/study/batches/') ||
    norm === '/watch' ||
    norm === '/live' ||
    norm === '/contact'
  );
}

function buildCanonicalQueryKey(searchStr: string, stripRsc = false): string {
  const raw = searchStr.startsWith('?') ? searchStr.slice(1) : searchStr;
  if (!raw) return '';
  const params = new URLSearchParams(raw);
  if (stripRsc) params.delete('_rsc');
  params.delete('gbv');
  const entries = [...params.entries()].sort(([a], [b]) => a.localeCompare(b));
  return new URLSearchParams(entries).toString();
}

function cacheUiRsc(key: string, body: string, contentType: string): void {
  if (!body) return;
  if (uiRscCache.has(key)) uiRscCache.delete(key);
  if (uiRscCache.size >= UI_RSC_CACHE_MAX) {
    const firstKey = uiRscCache.keys().next().value;
    if (firstKey) uiRscCache.delete(firstKey);
  }
  uiRscCache.set(key, {body, contentType, at: Date.now()});
}

function getCachedUiRsc(key: string): {body: string; contentType: string; fresh: boolean} | null {
  const entry = uiRscCache.get(key);
  if (!entry) return null;
  const age = Date.now() - entry.at;
  if (age > UI_RSC_STALE_MS) {
    uiRscCache.delete(key);
    return null;
  }
  uiRscCache.delete(key);
  uiRscCache.set(key, entry);
  return {body: entry.body, contentType: entry.contentType, fresh: age <= UI_RSC_FRESH_MS};
}

function looksEmptyCatalogJson(body: string): boolean {
  if (!body) return true;
  const trimmed = body.trim();
  if (!trimmed || trimmed === '{}') return true;
  if (trimmed.length < 400) {
    if (
      /"data"\s*:\s*\[\s*\]/.test(trimmed) ||
      /"batches"\s*:\s*\[\s*\]/.test(trimmed) ||
      /"data"\s*:\s*null\b/.test(trimmed)
    ) {
      return true;
    }
    if (/"subjects"\s*:\s*\[\s*\]/.test(trimmed)) {
      return true;
    }
  }
  return false;
}

function cacheApiResponse(key: string, body: string, contentType: string): void {
  if (!body) return;
  const isEmpty = looksEmptyCatalogJson(body);
  if (
    isEmpty &&
    (key.includes('/api/BatchInfo') ||
      key.includes('/api/SubjectInfo') ||
      key.includes('/api/TopicInfo') ||
      key.includes('/api/Schedule'))
  ) {
    return;
  }
  if (apiResponseCache.has(key)) apiResponseCache.delete(key);
  if (apiResponseCache.size >= API_CACHE_MAX) {
    const firstKey = apiResponseCache.keys().next().value;
    if (firstKey) apiResponseCache.delete(firstKey);
  }
  apiResponseCache.set(key, {body, contentType, at: Date.now(), isEmpty});
}

function getCachedApiResponse(key: string): {body: string; contentType: string; fresh: boolean} | null {
  const entry = apiResponseCache.get(key);
  if (!entry) return null;
  const age = Date.now() - entry.at;
  if (age > API_CACHE_STALE_MS) {
    apiResponseCache.delete(key);
    return null;
  }
  apiResponseCache.delete(key);
  apiResponseCache.set(key, entry);
  const freshLimit = entry.isEmpty ? API_CACHE_EMPTY_FRESH_MS : API_CACHE_FRESH_MS;
  return {body: entry.body, contentType: entry.contentType, fresh: age <= freshLimit};
}

function shouldRunWarmup(key: string, cooldownMs = 90_000): boolean {
  const now = Date.now();
  const prev = warmupCooldown.get(key) || 0;
  if (now - prev < cooldownMs) return false;
  if (warmupCooldown.size > 400) warmupCooldown.clear();
  warmupCooldown.set(key, now);
  return true;
}

const MAX_WARM_CONCURRENCY = 2;
let activeWarmCount = 0;
const warmQueue: Array<() => Promise<void>> = [];

function pumpWarmQueue(): void {
  while (activeWarmCount < MAX_WARM_CONCURRENCY && warmQueue.length > 0) {
    const next = warmQueue.shift();
    if (!next) break;
    activeWarmCount += 1;
    void next()
      .catch(() => {
        // Non-fatal background warm failure
      })
      .finally(() => {
        activeWarmCount = Math.max(0, activeWarmCount - 1);
        setTimeout(pumpWarmQueue, 120);
      });
  }
}

function enqueueBackgroundWarm(taskFn: () => Promise<void>): void {
  if (warmQueue.length >= 24) return;
  warmQueue.push(taskFn);
  pumpWarmQueue();
}

function warmCatalogPathFromUi(apiPathWithQuery: string, proxyOrigin: string): void {
  const qIdx = apiPathWithQuery.indexOf('?');
  const p = qIdx >= 0 ? apiPathWithQuery.slice(0, qIdx) : apiPathWithQuery;
  const q = qIdx >= 0 ? apiPathWithQuery.slice(qIdx) : '';
  const canonKey = `${proxyOrigin}|${p}|${buildCanonicalQueryKey(q, false)}`;
  if (getCachedApiResponse(canonKey)?.fresh) return;
  if (!shouldRunWarmup(`warm:${canonKey}`, 90_000)) return;
  if (apiCacheInFlight.has(canonKey)) return;

  enqueueBackgroundWarm(async () => {
    if (getCachedApiResponse(canonKey)?.fresh || apiCacheInFlight.has(canonKey)) return;
    const task = (async () => {
      try {
        const mapped = mapPwApiRequestToUiPath(p, q);
        const uiTarget = new URL(mapped, UI_ORIGIN);
        const r = await fetch(uiTarget.toString(), {
          headers: {
            'user-agent': DEFAULT_UA,
            accept: 'application/json, */*',
            referer: `${UI_ORIGIN}/study/batches`,
          },
          signal: AbortSignal.timeout(14_000),
        });
        if (!r.ok) return null;
        const txt = await r.text();
        if (!txt || txt.trimStart().startsWith('<')) return null;
        const rewritten = rewriteNtJsonResponse(p, txt, proxyOrigin);
        cacheApiResponse(canonKey, rewritten, 'application/json; charset=utf-8');
        if (p === '/api/BatchInfo') {
          try {
            const parsed = JSON.parse(rewritten) as {
              data?: {subjects?: Array<Record<string, unknown>>};
              subjects?: Array<Record<string, unknown>>;
            };
            const bId = new URLSearchParams(q.replace(/^\?/, '')).get('BatchId') || '';
            const subs = parsed?.data?.subjects || parsed?.subjects || [];
            if (bId && Array.isArray(subs) && subs.length > 0) {
              seedBatchSubjectsCache(bId, subs);
              for (const s of subs.slice(0, 2)) {
                const sid = extractHex24(s);
                if (sid) warmCatalogPathFromUi(`/api/SubjectInfo?BatchId=${encodeURIComponent(bId)}&SubjectId=${encodeURIComponent(sid)}`, proxyOrigin);
              }
            }
          } catch {
            // Non-fatal
          }
        }
        return rewritten;
      } catch {
        return null;
      } finally {
        apiCacheInFlight.delete(canonKey);
      }
    })();
    apiCacheInFlight.set(canonKey, task);
    await task;
  });
}

function warmStudyShellRoute(routePath: string, proxyOrigin: string): void {
  const norm = routePath.length > 1 ? routePath.replace(/\/+$/, '') : routePath;
  const rscKey = `${proxyOrigin}|${norm}|`;
  if (getCachedUiRsc(rscKey)?.fresh) return;
  if (!shouldRunWarmup(`rsc:${rscKey}`, 120_000)) return;
  enqueueBackgroundWarm(async () => {
    if (getCachedUiRsc(rscKey)?.fresh) return;
    try {
      const r = await fetch(`${UI_ORIGIN}${norm}?_rsc=1`, {
        headers: {
          'user-agent': DEFAULT_UA,
          accept: '*/*',
          rsc: '1',
          referer: `${UI_ORIGIN}/study/batches`,
        },
        signal: AbortSignal.timeout(10_000),
      });
      if (!r.ok) return;
      const ct = (r.headers.get('content-type') || '').toLowerCase();
      if (!ct.includes('text/x-component')) return;
      const txt = await r.text();
      if (!txt) return;
      cacheUiRsc(rscKey, rewriteNtHtmlOrRsc(txt, proxyOrigin, false, norm), ct);
    } catch {
      // Non-fatal background RSC warm
    }
  });
}

function cacheStaticAsset(key: string, buffer: Buffer, contentType: string) {
  if (staticAssetCache.size >= STATIC_CACHE_MAX) {
    const firstKey = staticAssetCache.keys().next().value;
    if (firstKey) staticAssetCache.delete(firstKey);
  }
  staticAssetCache.set(key, {buffer, contentType});
}

function cacheDppTestJson(key: string, jsonText: string) {
  if (cachedDppTests.size >= DPP_TEST_CACHE_MAX) {
    const firstKey = cachedDppTests.keys().next().value;
    if (firstKey) cachedDppTests.delete(firstKey);
  }
  cachedDppTests.set(key, jsonText);
}

let cachedIcon: {buffer: Buffer; contentType: string} | null = null;
let iconPromise: Promise<{buffer: Buffer; contentType: string}> | null = null;

function resolvePublicOrDistFile(relPath: string): string {
  const pubPath = path.resolve(process.cwd(), 'public', relPath);
  if (fs.existsSync(pubPath)) return pubPath;
  const distPath = path.resolve(process.cwd(), 'dist', relPath);
  if (fs.existsSync(distPath)) return distPath;
  return pubPath;
}

const LOCAL_GB_ICON_PATH = path.resolve(process.cwd(), 'public/assets/pw-doom-logo.jpeg');

async function fetchIconAsset(): Promise<{buffer: Buffer; contentType: string}> {
  if (cachedIcon) return cachedIcon;
  if (iconPromise) return iconPromise;

  iconPromise = (async () => {
    try {
      const iconFile = resolvePublicOrDistFile('assets/pw-doom-logo.jpeg');
      if (fs.existsSync(iconFile)) {
        const buffer = await fs.promises.readFile(iconFile);
        cachedIcon = {buffer, contentType: 'image/jpeg'};
        return cachedIcon;
      }
    } catch {
      // Fallback to remote icon URL if local file read fails
    }

    try {
      if (ICON_DIRECT_URL.startsWith('http')) {
        const directRes = await fetch(ICON_DIRECT_URL, {
          headers: {'User-Agent': DEFAULT_UA},
        });
        if (directRes.ok) {
          const contentType = directRes.headers.get('content-type') || 'image/jpeg';
          if (contentType.startsWith('image/')) {
            const buffer = Buffer.from(await directRes.arrayBuffer());
            cachedIcon = {buffer, contentType};
            return cachedIcon;
          }
        }
      }
    } catch {
      // Fallback to ibb.co viewer page og:image
    }

    if (!ICON_PAGE_URL.startsWith('http')) {
      throw new Error('Local PW DOOM icon asset not found');
    }
    const pageRes = await fetch(ICON_PAGE_URL, {
      headers: {'User-Agent': DEFAULT_UA},
    });
    const html = await pageRes.text();
    const match = html.match(/<meta\s+property=["']og:image["']\s+content=["']([^"']+)["']/i);
    if (!match || !match[1]) {
      throw new Error('Unable to resolve icon image URL');
    }
    const resolvedUrl = new URL(match[1]);
    if (resolvedUrl.protocol !== 'https:') {
      throw new Error('Invalid resolved icon protocol');
    }
    const imgRes = await fetch(resolvedUrl.toString(), {
      headers: {'User-Agent': DEFAULT_UA},
    });
    if (!imgRes.ok) {
      throw new Error(`Icon fetch failed with ${imgRes.status}`);
    }
    const buffer = Buffer.from(await imgRes.arrayBuffer());
    const contentType = imgRes.headers.get('content-type') || 'image/png';
    cachedIcon = {buffer, contentType};
    return cachedIcon;
  })();

  try {
    return await iconPromise;
  } finally {
    iconPromise = null;
  }
}

function isHttpsRequest(req: Request): boolean {
  const protoHeader = (req.get('x-forwarded-proto') || req.protocol || '').toLowerCase();
  if (protoHeader.includes('https')) return true;
  if ((req.get('x-forwarded-ssl') || '').toLowerCase() === 'on') return true;
  const forwarded = (req.get('forwarded') || '').toLowerCase();
  if (forwarded.includes('proto=https')) return true;
  const origin = (req.get('origin') || '').toLowerCase();
  const referer = (req.get('referer') || '').toLowerCase();
  if (origin.startsWith('https://') || referer.startsWith('https://')) return true;
  const host = (req.get('x-forwarded-host') || req.get('host') || '').split(',')[0].trim().toLowerCase();
  const hostName = host.replace(/:\d+$/, '');
  if (
    hostName &&
    hostName !== 'localhost' &&
    hostName !== '127.0.0.1' &&
    hostName !== '0.0.0.0' &&
    hostName !== '[::1]'
  ) {
    return true;
  }
  return false;
}

function getProxyOrigin(req: Request): string {
  const proto = isHttpsRequest(req) ? 'https' : 'http';
  const hostHeader = (req.get('x-forwarded-host') || req.get('host') || 'localhost:3000').split(',')[0].trim();
  return `${proto}://${hostHeader}`;
}

function parseCookieMap(cookieHeader: string): Map<string, string> {
  const map = new Map<string, string>();
  if (!cookieHeader) return map;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) map.set(key, val);
  }
  return map;
}

function serializeCookieMap(map: Map<string, string>): string {
  return Array.from(map.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join('; ');
}

function formatSetCookieForProxy(rawCookie: string, isHttps: boolean): string {
  const parts = rawCookie
    .split(';')
    .map((p) => p.trim())
    .filter(Boolean);
  if (parts.length === 0) return rawCookie;

  const [nameValue, ...attrs] = parts;
  const filtered: string[] = [nameValue];
  let hasPath = false;

  for (const attr of attrs) {
    const lower = attr.toLowerCase();
    if (lower.startsWith('domain=')) continue;
    if (lower.startsWith('samesite=')) continue;
    if (lower === 'secure') continue;
    if (lower === 'partitioned') continue;
    if (lower.startsWith('path=')) hasPath = true;
    filtered.push(attr);
  }

  if (!hasPath) filtered.push('Path=/');
  if (isHttps) {
    filtered.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    filtered.push('SameSite=Lax');
  }
  return filtered.join('; ');
}

function buildCookieHeaderValue(name: string, value: string, maxAgeSeconds: number, isHttps: boolean): string {
  const attrs = [`${name}=${encodeURIComponent(value)}`, 'Path=/', `Max-Age=${maxAgeSeconds}`];
  if (isHttps) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  return attrs.join('; ');
}

function buildVerifyCookieHeader(verifyValue: string, maxAgeSeconds: number, isHttps: boolean): string {
  const attrs = [`deltaverse_cf_verify=${verifyValue}`, 'Path=/', 'HttpOnly', `Max-Age=${maxAgeSeconds}`];
  if (isHttps) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  return attrs.join('; ');
}

function buildAuthCookieHeader(name: string, value: string, maxAgeSeconds: number, isHttps: boolean): string {
  const attrs = [`${name}=${value}`, 'Path=/', 'HttpOnly', `Max-Age=${maxAgeSeconds}`];
  if (isHttps) {
    attrs.push('Secure', 'SameSite=None', 'Partitioned');
  } else {
    attrs.push('SameSite=Lax');
  }
  return attrs.join('; ');
}

function getUpstreamUserAgent(req: Request): string {
  const ua = req.get('user-agent') || '';
  if (
    ua.length >= 20 &&
    /mozilla|chrome|safari|firefox|edg/i.test(ua) &&
    !/headless|;\s*wv\)|webview|okhttp|dalvik|dart\/|cfnetwork/i.test(ua)
  ) {
    return ua;
  }
  return DEFAULT_UA;
}

const STRIP_APP_CLIENT_HEADERS = new Set([
  'x-requested-with',
  'x-purpose',
  'purpose',
  'x-moz',
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'sec-ch-ua-full-version-list',
  'sec-fetch-site',
  'sec-fetch-mode',
  'sec-fetch-dest',
  'sec-fetch-user',
]);

function buildUpstreamHeaders(
  req: Request,
  targetOrigin: string,
  targetHost: string,
  cookieOverride?: string,
): Record<string, string> {
  const headers: Record<string, string> = {};
  for (const [key, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const lower = key.toLowerCase();
    if (
      HOP_BY_HOP_REQUEST_HEADERS.has(lower) ||
      STRIP_APP_CLIENT_HEADERS.has(lower) ||
      lower.startsWith('x-app-') ||
      lower.startsWith('x-webview-')
    ) {
      continue;
    }
    headers[lower] = Array.isArray(value) ? value.join(', ') : value;
  }

  const methodUpper = req.method.toUpperCase();
  const isPageNav =
    methodUpper === 'GET' &&
    !req.path.startsWith('/api/') &&
    !req.path.startsWith('/_next/') &&
    req.query._rsc === undefined &&
    req.headers.rsc !== '1';

  headers['host'] = targetHost;
  headers['user-agent'] = getUpstreamUserAgent(req);
  headers['accept-encoding'] = 'gzip, deflate';

  if (isPageNav && (!headers['accept'] || !headers['accept'].includes('text/html'))) {
    headers['accept'] = 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8';
  }

  if (cookieOverride !== undefined) {
    if (cookieOverride) {
      headers['cookie'] = cookieOverride;
    } else {
      delete headers['cookie'];
    }
  }

  if (!['GET', 'HEAD', 'OPTIONS'].includes(methodUpper)) {
    headers['origin'] = targetOrigin;
  } else {
    delete headers['origin'];
  }

  const clientReferer = headers['referer'];
  if (clientReferer) {
    try {
      const refUrl = new URL(clientReferer);
      headers['referer'] = `${targetOrigin}${refUrl.pathname}${refUrl.search}`;
    } catch {
      headers['referer'] = `${targetOrigin}/study/batches`;
    }
  } else {
    headers['referer'] = `${targetOrigin}/study/batches`;
  }

  headers['sec-fetch-site'] = 'same-origin';
  headers['sec-fetch-mode'] = isPageNav ? 'navigate' : 'cors';
  headers['sec-fetch-dest'] = isPageNav ? 'document' : 'empty';

  return headers;
}

interface VerifySessionCache {
  dv: string;
  verifyValue: string;
  expiresAt: number;
  minutes: number;
}

interface GuestSessionCache {
  dv: string;
  verifyValue: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
}

interface SharedAccountCache {
  accessToken: string;
  refreshToken: string;
  dv: string;
  verifyValue: string;
  expiresAt: number;
  capturedAt: number;
}

const RUNTIME_CACHE_PATH = path.join(os.tmpdir(), 'pw-doom-proxy-runtime-cache.json');
let authSessionSecret = '';
let cachedVerifySession: VerifySessionCache | null = null;
let cachedGuestSession: GuestSessionCache | null = null;
let cachedSharedAccount: SharedAccountCache | null = null;
let verifyCooldownUntil = 0;
let guestDisabledUntil = 0;
let sharedRefreshCooldownUntil = 0;
let verifyInFlightPromise: Promise<{
  ok: boolean;
  dvCookieSetHeader: string | null;
  verifyCookieSetHeader: string | null;
  verifyCookieValue: string | null;
  dvValue: string | null;
  minutes: number;
}> | null = null;
let guestInFlightPromise: Promise<GuestSessionCache | null> | null = null;
let sharedRefreshInFlight: Promise<boolean> | null = null;

function encryptSharedAccount(session: SharedAccountCache): string {
  const key = crypto.createHash('sha256').update(getAuthSessionSecret()).digest();
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const plaintext = Buffer.from(JSON.stringify(session), 'utf8');
  const encrypted = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64url')}.${tag.toString('base64url')}.${encrypted.toString('base64url')}`;
}

function decryptSharedAccount(raw: string): SharedAccountCache | null {
  try {
    const parts = raw.split('.');
    if (parts.length !== 3) return null;
    const key = crypto.createHash('sha256').update(getAuthSessionSecret()).digest();
    const iv = Buffer.from(parts[0], 'base64url');
    const tag = Buffer.from(parts[1], 'base64url');
    const ciphertext = Buffer.from(parts[2], 'base64url');
    const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
    decipher.setAuthTag(tag);
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString('utf8');
    const parsed = JSON.parse(decrypted) as Partial<SharedAccountCache>;
    if (!parsed || typeof parsed.accessToken !== 'string' || !parsed.accessToken) return null;
    return {
      accessToken: parsed.accessToken,
      refreshToken: typeof parsed.refreshToken === 'string' ? parsed.refreshToken : '',
      dv: typeof parsed.dv === 'string' ? parsed.dv : '',
      verifyValue: typeof parsed.verifyValue === 'string' ? parsed.verifyValue : '',
      expiresAt:
        typeof parsed.expiresAt === 'number'
          ? parsed.expiresAt
          : decodeJwtExpiryMs(parsed.accessToken, 60 * 24 * 15),
      capturedAt: typeof parsed.capturedAt === 'number' ? parsed.capturedAt : Date.now(),
    };
  } catch {
    return null;
  }
}

function decodeJwtExpiryMs(jwt: string, fallbackMinutes = 18): number {
  try {
    const parts = jwt.split('.');
    if (parts.length >= 2) {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as {exp?: number};
      if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
        return payload.exp * 1000;
      }
    }
  } catch {
    // Use fallback TTL
  }
  return Date.now() + fallbackMinutes * 60 * 1000;
}

function promoteVerifyToken(verifyValue: string, dvValue?: string): void {
  if (!verifyValue) return;
  const now = Date.now();
  const expiresAt = decodeJwtExpiryMs(verifyValue, 20);
  if (expiresAt - now <= 60_000) return;
  let dirty = false;
  if (!cachedVerifySession || expiresAt > cachedVerifySession.expiresAt) {
    cachedVerifySession = {
      dv: dvValue || cachedVerifySession?.dv || crypto.randomUUID(),
      verifyValue,
      expiresAt,
      minutes: Math.max(1, Math.round((expiresAt - now) / 60_000)),
    };
    dirty = true;
  }
  if (
    cachedSharedAccount &&
    expiresAt > decodeJwtExpiryMs(cachedSharedAccount.verifyValue, 0)
  ) {
    cachedSharedAccount.verifyValue = verifyValue;
    if (dvValue) cachedSharedAccount.dv = dvValue;
    dirty = true;
  }
  if (dirty) saveRuntimeCache();
}

function loadRuntimeCache(): void {
  try {
    if (!fs.existsSync(RUNTIME_CACHE_PATH)) {
      getAuthSessionSecret();
      saveRuntimeCache();
      return;
    }
    const raw = JSON.parse(fs.readFileSync(RUNTIME_CACHE_PATH, 'utf8')) as {
      authSessionSecret?: string;
      verifySession?: VerifySessionCache | null;
      guestSession?: GuestSessionCache | null;
      sharedAccountEnc?: string;
      verifyCooldownUntil?: number;
      guestDisabledUntil?: number;
    };
    if (typeof raw.authSessionSecret === 'string' && raw.authSessionSecret.length >= 32) {
      authSessionSecret = raw.authSessionSecret;
    } else {
      getAuthSessionSecret();
      saveRuntimeCache();
    }
    const now = Date.now();
    if (raw.verifySession && raw.verifySession.expiresAt - now > 60_000) {
      cachedVerifySession = raw.verifySession;
    }
    if (typeof raw.sharedAccountEnc === 'string' && raw.sharedAccountEnc) {
      const restored = decryptSharedAccount(raw.sharedAccountEnc);
      if (
        restored &&
        ((isUsableUserAccessToken(restored.accessToken) && restored.expiresAt > now + 30_000) ||
          Boolean(restored.refreshToken))
      ) {
        cachedSharedAccount = restored;
        if (restored.verifyValue && decodeJwtExpiryMs(restored.verifyValue, 0) > now + 60_000) {
          promoteVerifyToken(restored.verifyValue, restored.dv);
        }
      }
    }
    if (raw.guestSession && raw.guestSession.expiresAt - now > 60_000) {
      const hasValidVerify =
        Boolean(raw.guestSession.verifyValue) && decodeJwtExpiryMs(raw.guestSession.verifyValue, 0) > now + 60_000;
      cachedGuestSession = {
        ...raw.guestSession,
        verifyValue: hasValidVerify ? raw.guestSession.verifyValue : '',
      };
      if (!cachedVerifySession && hasValidVerify) {
        promoteVerifyToken(raw.guestSession.verifyValue, raw.guestSession.dv);
      }
    }
    if (typeof raw.verifyCooldownUntil === 'number' && raw.verifyCooldownUntil > now) {
      verifyCooldownUntil = raw.verifyCooldownUntil;
    }
    if (typeof raw.guestDisabledUntil === 'number' && raw.guestDisabledUntil > now) {
      guestDisabledUntil = raw.guestDisabledUntil;
    }
  } catch {
    getAuthSessionSecret();
  }
}

function saveRuntimeCache(): void {
  try {
    fs.writeFileSync(
      RUNTIME_CACHE_PATH,
      JSON.stringify({
        authSessionSecret: getAuthSessionSecret(),
        verifySession: cachedVerifySession,
        guestSession: cachedGuestSession,
        sharedAccountEnc: cachedSharedAccount ? encryptSharedAccount(cachedSharedAccount) : '',
        verifyCooldownUntil,
        guestDisabledUntil,
      }),
      {mode: 0o600},
    );
  } catch {
    // Non-fatal
  }
}

function extractSetCookieValues(res: globalThis.Response): string[] {
  const getSetCookie = (res.headers as unknown as {getSetCookie?: () => string[]}).getSetCookie;
  return typeof getSetCookie === 'function' ? getSetCookie.call(res.headers) : [];
}

function extractCookieByName(cookies: string[], name: string): string | null {
  const prefix = `${name.toLowerCase()}=`;
  let match: string | null = null;
  for (const raw of cookies) {
    if (raw.trim().toLowerCase().startsWith(prefix)) {
      match = raw.trim();
    }
  }
  return match;
}

function parseCookieValueFromSetHeader(rawCookie: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const match = rawCookie.match(new RegExp(`^${escaped}=([^;]*)`, 'i'));
  if (!match) return null;
  const val = match[1].trim();
  if (!val) return null;
  if (/max-age=0(?:;|$)/i.test(rawCookie)) return null;
  return val;
}

function dedupeSetCookies(cookies: string[]): string[] {
  const byName = new Map<string, string>();
  for (const cookie of cookies) {
    const eqIdx = cookie.indexOf('=');
    const name = eqIdx > 0 ? cookie.slice(0, eqIdx).trim() : cookie;
    byName.set(name, cookie);
  }
  return Array.from(byName.values());
}

function stripSensitiveAuthSetCookies(cookies: string[]): string[] {
  return cookies.filter((cookie) => {
    const eqIdx = cookie.indexOf('=');
    const name = (eqIdx > 0 ? cookie.slice(0, eqIdx) : cookie).trim().toLowerCase();
    return name !== 'accesstoken' && name !== 'refreshtoken' && name !== 'gb_user_auth';
  });
}

function stripUpstreamAuthDeletions(cookies: string[]): string[] {
  return cookies.filter((cookie) => {
    const eqIdx = cookie.indexOf('=');
    if (eqIdx <= 0) return true;
    const name = cookie.slice(0, eqIdx).trim().toLowerCase();
    if (name !== 'accesstoken' && name !== 'refreshtoken' && name !== 'gb_user_auth') return true;
    const semiIdx = cookie.indexOf(';', eqIdx);
    const val = (semiIdx >= 0 ? cookie.slice(eqIdx + 1, semiIdx) : cookie.slice(eqIdx + 1)).trim();
    if (!val || /max-age=0(?:;|$)/i.test(cookie)) return false;
    return true;
  });
}

function captureUpstreamSessionCookies(
  res: globalThis.Response,
  reqCookies?: Map<string, string>,
  isGuestCreate = false,
): void {
  const dvValue = reqCookies?.get('dv');
  const reqVerify = reqCookies?.get('deltaverse_cf_verify');
  if (reqVerify && res.ok) {
    promoteVerifyToken(reqVerify, dvValue);
  }

  const rawList = extractSetCookieValues(res);
  if (rawList.length === 0) return;

  const rawVerify = extractCookieByName(rawList, 'deltaverse_cf_verify');
  if (rawVerify) {
    const verifyValue = parseCookieValueFromSetHeader(rawVerify, 'deltaverse_cf_verify');
    if (verifyValue) promoteVerifyToken(verifyValue, dvValue);
  }

  if (isGuestCreate && res.ok) {
    const accessRaw = extractCookieByName(rawList, 'accessToken');
    const refreshRaw = extractCookieByName(rawList, 'refreshToken');
    const accessToken = accessRaw ? parseCookieValueFromSetHeader(accessRaw, 'accessToken') : null;
    const refreshToken = refreshRaw ? parseCookieValueFromSetHeader(refreshRaw, 'refreshToken') : '';
    if (accessToken) {
      cachedGuestSession = {
        dv: dvValue || cachedVerifySession?.dv || crypto.randomUUID(),
        verifyValue: reqVerify || cachedVerifySession?.verifyValue || '',
        accessToken,
        refreshToken: refreshToken || '',
        expiresAt: Math.min(decodeJwtExpiryMs(accessToken, 60 * 12), Date.now() + 6 * 60 * 60 * 1000),
      };
      saveRuntimeCache();
    }
    return;
  }

  // Automatically capture rotated non-guest user tokens from upstream to keep permanent login alive
  if (!isGuestCreate && res.ok && hasActiveSharedAccount()) {
    const accessRaw = extractCookieByName(rawList, 'accessToken');
    const refreshRaw = extractCookieByName(rawList, 'refreshToken');
    const rotatedAccess = accessRaw ? parseCookieValueFromSetHeader(accessRaw, 'accessToken') : null;
    const rotatedRefresh = refreshRaw ? parseCookieValueFromSetHeader(refreshRaw, 'refreshToken') : null;
    if (rotatedAccess && isUsableUserAccessToken(rotatedAccess)) {
      lockInSharedAccount(
        {
          accessToken: rotatedAccess,
          refreshToken: rotatedRefresh || cachedSharedAccount?.refreshToken || PW_REFRESH_TOKEN || '',
          dv: dvValue || cachedSharedAccount?.dv || cachedVerifySession?.dv || '',
          verifyValue: reqVerify || cachedSharedAccount?.verifyValue || cachedVerifySession?.verifyValue || '',
        },
        true,
      );
    } else if (rotatedRefresh && cachedSharedAccount && rotatedRefresh !== cachedSharedAccount.refreshToken) {
      cachedSharedAccount.refreshToken = rotatedRefresh;
      saveRuntimeCache();
    }
  }
}

async function tryRefreshSharedAccountToken(req: Request, currentCookies: Map<string, string>): Promise<boolean> {
  const refreshTok = cachedSharedAccount?.refreshToken || PW_REFRESH_TOKEN;
  if (!refreshTok) return false;
  if (Date.now() < sharedRefreshCooldownUntil) return false;
  if (sharedRefreshInFlight) return sharedRefreshInFlight;

  sharedRefreshInFlight = (async () => {
    try {
      const ua = getUpstreamUserAgent(req);
      const refreshCookies = new Map<string, string>();
      refreshCookies.set('refreshToken', refreshTok);

      let dv = cachedSharedAccount?.dv || cachedVerifySession?.dv || currentCookies.get('dv') || '';
      let verifyVal = '';
      if (
        cachedSharedAccount?.verifyValue &&
        decodeJwtExpiryMs(cachedSharedAccount.verifyValue, 0) > Date.now() + 30_000
      ) {
        verifyVal = cachedSharedAccount.verifyValue;
        if (cachedSharedAccount.dv) dv = cachedSharedAccount.dv;
      } else if (cachedVerifySession && cachedVerifySession.expiresAt - Date.now() > 60_000) {
        verifyVal = cachedVerifySession.verifyValue;
        dv = cachedVerifySession.dv;
      } else {
        const v = await acquireFallbackVerifySession(req, currentCookies, false);
        if (v.ok && v.verifyCookieValue && v.dvValue) {
          verifyVal = v.verifyCookieValue;
          dv = v.dvValue;
        }
      }
      if (dv) refreshCookies.set('dv', dv);
      if (verifyVal) refreshCookies.set('deltaverse_cf_verify', verifyVal);

      // Primary PW refresh mechanism: GET /api/guest/check-session with refreshToken cookie (without stale accessToken)
      if (isPwOriginDown()) {
        return false;
      }
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await fetch(`${PW_ORIGIN}/api/guest/check-session`, {
            method: 'GET',
            headers: {
              accept: 'application/json, text/plain, */*',
              'user-agent': ua,
              origin: PW_ORIGIN,
              referer: `${PW_ORIGIN}/study`,
              cookie: serializeCookieMap(refreshCookies),
              'sec-fetch-site': 'same-origin',
              'sec-fetch-mode': 'cors',
              'sec-fetch-dest': 'empty',
            },
            redirect: 'manual',
            signal: AbortSignal.timeout(8_000),
          });
          if (attempt === 0 && (r.status === 401 || r.status === 403)) {
            const v2 = await acquireFallbackVerifySession(req, refreshCookies, true);
            if (v2.ok && v2.verifyCookieValue && v2.dvValue) {
              refreshCookies.set('dv', v2.dvValue);
              refreshCookies.set('deltaverse_cf_verify', v2.verifyCookieValue);
              continue;
            }
          }
          if (!r.ok) break;
          const setCookies = extractSetCookieValues(r);
          const rawAccess = extractCookieByName(setCookies, 'accessToken');
          const rawRefresh = extractCookieByName(setCookies, 'refreshToken');
          const nextAccess = rawAccess ? parseCookieValueFromSetHeader(rawAccess, 'accessToken') || '' : '';
          const nextRefresh = rawRefresh ? parseCookieValueFromSetHeader(rawRefresh, 'refreshToken') || '' : '';
          const body = (await r.json().catch(() => null)) as {
            valid?: boolean;
            user?: {isGuest?: boolean};
          } | null;
          if (body?.valid === true && body.user?.isGuest !== true) {
            const finalAccess =
              nextAccess && isUsableUserAccessToken(nextAccess)
                ? nextAccess
                : cachedSharedAccount?.accessToken && isUsableUserAccessToken(cachedSharedAccount.accessToken)
                  ? cachedSharedAccount.accessToken
                  : '';
            if (finalAccess) {
              lockInSharedAccount(
                {
                  accessToken: finalAccess,
                  refreshToken: nextRefresh || refreshTok,
                  dv: refreshCookies.get('dv') || cachedSharedAccount?.dv || '',
                  verifyValue: refreshCookies.get('deltaverse_cf_verify') || cachedSharedAccount?.verifyValue || '',
                },
                true,
              );
              sharedRefreshCooldownUntil = 0;
              return true;
            }
          }
          break;
        } catch {
          markPwOriginDown();
          return false;
        }
      }

      for (const endpoint of ['/api/auth/refresh', '/api/auth/refresh-token']) {
        try {
          const r = await fetch(`${PW_ORIGIN}${endpoint}`, {
            method: 'POST',
            headers: {
              'content-type': 'application/json',
              accept: 'application/json, text/plain, */*',
              'user-agent': ua,
              origin: PW_ORIGIN,
              referer: `${PW_ORIGIN}/study`,
              cookie: serializeCookieMap(refreshCookies),
              'sec-fetch-site': 'same-origin',
              'sec-fetch-mode': 'cors',
              'sec-fetch-dest': 'empty',
            },
            body: JSON.stringify({refreshToken: refreshTok}),
            redirect: 'manual',
            signal: AbortSignal.timeout(10_000),
          });
          if (!r.ok) continue;

          const setCookies = extractSetCookieValues(r);
          const rawAccess = extractCookieByName(setCookies, 'accessToken');
          const rawRefresh = extractCookieByName(setCookies, 'refreshToken');
          let nextAccess = rawAccess ? parseCookieValueFromSetHeader(rawAccess, 'accessToken') || '' : '';
          let nextRefresh = rawRefresh ? parseCookieValueFromSetHeader(rawRefresh, 'refreshToken') || '' : '';

          if (!nextAccess) {
            const body = (await r.json().catch(() => null)) as {
              accessToken?: string;
              access_token?: string;
              token?: string;
              refreshToken?: string;
              refresh_token?: string;
              data?: {accessToken?: string; access_token?: string; token?: string; refreshToken?: string; refresh_token?: string};
            } | null;
            nextAccess = String(
              body?.accessToken ||
                body?.access_token ||
                body?.token ||
                body?.data?.accessToken ||
                body?.data?.access_token ||
                body?.data?.token ||
                '',
            )
              .replace(/^Bearer\s+/i, '')
              .trim();
            if (!nextRefresh) {
              nextRefresh = String(
                body?.refreshToken ||
                  body?.refresh_token ||
                  body?.data?.refreshToken ||
                  body?.data?.refresh_token ||
                  '',
              )
                .replace(/^Bearer\s+/i, '')
                .trim();
            }
          }

          if (nextAccess && isUsableUserAccessToken(nextAccess)) {
            lockInSharedAccount(
              {
                accessToken: nextAccess,
                refreshToken: nextRefresh || refreshTok,
                dv: refreshCookies.get('dv') || cachedSharedAccount?.dv || '',
                verifyValue: refreshCookies.get('deltaverse_cf_verify') || cachedSharedAccount?.verifyValue || '',
              },
              true,
            );
            sharedRefreshCooldownUntil = 0;
            return true;
          }
        } catch {
          // Try next endpoint
        }
      }
    } catch {
      // Non-fatal
    }
    sharedRefreshCooldownUntil = Date.now() + 60_000;
    return false;
  })().finally(() => {
    sharedRefreshInFlight = null;
  });

  return sharedRefreshInFlight;
}

async function acquireFallbackVerifySession(
  req: Request,
  existingCookies: Map<string, string>,
  forceRefresh = false,
) {
  const isHttps = isHttpsRequest(req);
  const now = Date.now();

  if (!forceRefresh && cachedVerifySession && cachedVerifySession.expiresAt - now > 60_000) {
    const dvValue = existingCookies.get('dv') || cachedVerifySession.dv;
    const ttlSeconds = Math.max(60, Math.floor((cachedVerifySession.expiresAt - now) / 1000));
    return {
      ok: true,
      dvCookieSetHeader: existingCookies.get('dv') ? null : buildCookieHeaderValue('dv', dvValue, 63072000, isHttps),
      verifyCookieSetHeader: buildVerifyCookieHeader(cachedVerifySession.verifyValue, ttlSeconds, isHttps),
      verifyCookieValue: cachedVerifySession.verifyValue,
      dvValue,
      minutes: cachedVerifySession.minutes,
    };
  }

  if (now < verifyCooldownUntil) {
    return {
      ok: false,
      dvCookieSetHeader: null,
      verifyCookieSetHeader: null,
      verifyCookieValue: null,
      dvValue: existingCookies.get('dv') || null,
      minutes: 20,
    };
  }

  if (verifyInFlightPromise) {
    const shared = await verifyInFlightPromise;
    if (shared.ok && shared.verifyCookieValue && shared.dvValue) {
      const dvValue = existingCookies.get('dv') || shared.dvValue;
      return {
        ok: true,
        dvCookieSetHeader: existingCookies.get('dv') ? null : buildCookieHeaderValue('dv', dvValue, 63072000, isHttps),
        verifyCookieSetHeader: buildVerifyCookieHeader(shared.verifyCookieValue, shared.minutes * 60, isHttps),
        verifyCookieValue: shared.verifyCookieValue,
        dvValue,
        minutes: shared.minutes,
      };
    }
    return shared;
  }

  if (isPwOriginDown()) {
    return {
      ok: false,
      dvCookieSetHeader: null,
      verifyCookieSetHeader: null,
      verifyCookieValue: null,
      dvValue: existingCookies.get('dv') || cachedVerifySession?.dv || '',
      minutes: 20,
    };
  }

  const ua = getUpstreamUserAgent(req);
  const cookies = new Map(existingCookies);
  let dvValue = !forceRefresh && cookies.get('dv') ? cookies.get('dv')! : crypto.randomUUID();
  let dvCreated = dvValue !== existingCookies.get('dv');
  cookies.set('dv', dvValue);

  verifyInFlightPromise = (async () => {
    const attemptFallback = async (attemptDv: string) => {
      const attemptCookies = new Map(cookies);
      attemptCookies.set('dv', attemptDv);
      const commonHeaders = {
        'content-type': 'application/json',
        'user-agent': ua,
        origin: PW_ORIGIN,
        referer: `${PW_ORIGIN}/study`,
        cookie: serializeCookieMap(attemptCookies),
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
      };

      for (const reason of ['script', 'widget-timeout']) {
        await fetch(`${PW_ORIGIN}/api/verify/diag`, {
          method: 'POST',
          headers: commonHeaders,
          body: JSON.stringify({reason, code: '', host: PW_HOST}),
          signal: AbortSignal.timeout(4000),
        });
      }

      return fetch(`${PW_ORIGIN}/api/verify/fallback`, {
        method: 'POST',
        headers: commonHeaders,
        body: JSON.stringify({attempts: 2, reason: 'widget-timeout', host: PW_HOST}),
        signal: AbortSignal.timeout(5000),
      });
    };

    try {
      const hadExistingDv = Boolean(existingCookies.get('dv') || cachedVerifySession?.dv);
      let fallbackRes = await attemptFallback(dvValue);
      if (fallbackRes.status === 429 && hadExistingDv) {
        dvValue = crypto.randomUUID();
        dvCreated = true;
        fallbackRes = await attemptFallback(dvValue);
      }

      if (fallbackRes.status >= 502) {
        markPwOriginDown();
      } else {
        clearPwOriginDown();
      }

      const rawVerifyCookie = extractCookieByName(extractSetCookieValues(fallbackRes), 'deltaverse_cf_verify');
      const data = (await fallbackRes.json().catch(() => ({}))) as {
        ok?: boolean;
        minutes?: number;
        retryAfter?: number;
      };

      if (fallbackRes.status === 429) {
        const retrySec = Math.min(20, Math.max(5, Number(data.retryAfter) || 15));
        verifyCooldownUntil = Date.now() + retrySec * 1000;
        saveRuntimeCache();
      }

      if (fallbackRes.ok && data.ok && rawVerifyCookie) {
        const verifyCookieValue = parseCookieValueFromSetHeader(rawVerifyCookie, 'deltaverse_cf_verify');
        if (verifyCookieValue) {
          const minutes = Number(data.minutes) || 20;
          cachedVerifySession = {
            dv: dvValue,
            verifyValue: verifyCookieValue,
            expiresAt: decodeJwtExpiryMs(verifyCookieValue, minutes),
            minutes,
          };
          verifyCooldownUntil = 0;
          saveRuntimeCache();
          return {
            ok: true,
            dvCookieSetHeader: dvCreated ? buildCookieHeaderValue('dv', dvValue, 63072000, isHttps) : null,
            verifyCookieSetHeader: formatSetCookieForProxy(rawVerifyCookie, isHttps),
            verifyCookieValue,
            dvValue,
            minutes,
          };
        }
      }
    } catch {
      markPwOriginDown();
    }

    return {
      ok: false,
      dvCookieSetHeader: dvCreated ? buildCookieHeaderValue('dv', dvValue, 63072000, isHttps) : null,
      verifyCookieSetHeader: null,
      verifyCookieValue: null,
      dvValue,
      minutes: 20,
    };
  })();

  try {
    return await verifyInFlightPromise;
  } finally {
    verifyInFlightPromise = null;
  }
}

async function ensureGuestSession(
  req: Request,
  existingCookies: Map<string, string>,
  forceNew = false,
): Promise<{
  ok: boolean;
  cookiesToInject: Map<string, string>;
  setCookies: string[];
}> {
  const isHttps = isHttpsRequest(req);
  const cookies = new Map(existingCookies);
  const setCookies: string[] = [];

  if (!forceNew && (cookies.get('accessToken') || PW_API_KEY)) {
    return {ok: true, cookiesToInject: cookies, setCookies};
  }

  const isTokenAlive = (jwt?: string | null) => Boolean(jwt && decodeJwtExpiryMs(jwt, 0) > Date.now() + 30_000);

  if (!forceNew && cachedGuestSession && cachedGuestSession.expiresAt - Date.now() > 60_000) {
    const g = cachedGuestSession;
    let activeVerify = isTokenAlive(g.verifyValue)
      ? g.verifyValue
      : cachedVerifySession && cachedVerifySession.expiresAt - Date.now() > 30_000
        ? cachedVerifySession.verifyValue
        : '';
    if (!activeVerify) {
      const verify = await acquireFallbackVerifySession(req, cookies, false);
      if (verify.ok && verify.verifyCookieValue) {
        activeVerify = verify.verifyCookieValue;
        g.verifyValue = activeVerify;
        if (verify.dvValue) g.dv = verify.dvValue;
        saveRuntimeCache();
      }
    }
    if (activeVerify) {
      cookies.set('dv', g.dv);
      cookies.set('deltaverse_cf_verify', activeVerify);
      cookies.set('accessToken', g.accessToken);
      if (g.refreshToken) cookies.set('refreshToken', g.refreshToken);
      setCookies.push(buildCookieHeaderValue('dv', g.dv, 63072000, isHttps));
      setCookies.push(buildVerifyCookieHeader(activeVerify, 1200, isHttps));
      setCookies.push(buildAuthCookieHeader('accessToken', g.accessToken, 1296000, isHttps));
      if (g.refreshToken) setCookies.push(buildAuthCookieHeader('refreshToken', g.refreshToken, 2592000, isHttps));
      return {ok: true, cookiesToInject: cookies, setCookies};
    }
  }

  if (Date.now() < guestDisabledUntil) {
    return {ok: false, cookiesToInject: cookies, setCookies};
  }

  if (forceNew || !isTokenAlive(cookies.get('deltaverse_cf_verify'))) {
    cookies.delete('deltaverse_cf_verify');
    const verify = await acquireFallbackVerifySession(req, cookies, forceNew);
    if (verify.ok && verify.verifyCookieValue && verify.dvValue) {
      cookies.set('dv', verify.dvValue);
      cookies.set('deltaverse_cf_verify', verify.verifyCookieValue);
      if (verify.dvCookieSetHeader) setCookies.push(verify.dvCookieSetHeader);
      if (verify.verifyCookieSetHeader) setCookies.push(verify.verifyCookieSetHeader);
    }
  }

  const runCreateGuest = async (): Promise<GuestSessionCache | null> => {
    if (isPwOriginDown()) return null;
    const ua = getUpstreamUserAgent(req);
    const attemptCreate = async (baseCookies: Map<string, string>) => {
      const attemptCookies = new Map(baseCookies);
      attemptCookies.delete('accessToken');
      attemptCookies.delete('refreshToken');
      return fetch(`${PW_ORIGIN}/api/guest/create`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'user-agent': ua,
          origin: PW_ORIGIN,
          referer: `${PW_ORIGIN}/guest?redirect=%2Fstudy`,
          cookie: serializeCookieMap(attemptCookies),
          'sec-fetch-site': 'same-origin',
          'sec-fetch-mode': 'cors',
          'sec-fetch-dest': 'empty',
        },
        body: JSON.stringify({userName: 'Guest User'}),
        signal: AbortSignal.timeout(5000),
      });
    };

    try {
      let gcRes = await attemptCreate(cookies);
      if (gcRes.status === 403) {
        const text = await gcRes.clone().text().catch(() => '');
        if (text.includes('LOGIN_REQUIRED')) {
          guestDisabledUntil = Date.now() + 15 * 60_000;
          cachedGuestSession = null;
          saveRuntimeCache();
          return null;
        }
        if (text.includes('HUMAN_CHECK_REQUIRED') || gcRes.headers.get('x-human-check') === 'required') {
          const refreshed = await acquireFallbackVerifySession(req, cookies, true);
          if (refreshed.ok && refreshed.verifyCookieValue && refreshed.dvValue) {
            cookies.set('dv', refreshed.dvValue);
            cookies.set('deltaverse_cf_verify', refreshed.verifyCookieValue);
            gcRes = await attemptCreate(cookies);
          }
        }
      }

      if (gcRes.status >= 502) {
        markPwOriginDown();
        return null;
      }

      if (gcRes.ok) {
        clearPwOriginDown();
        const rawCookies = extractSetCookieValues(gcRes);
        const accessRaw = extractCookieByName(rawCookies, 'accessToken');
        const refreshRaw = extractCookieByName(rawCookies, 'refreshToken');
        const accessToken = accessRaw ? parseCookieValueFromSetHeader(accessRaw, 'accessToken') : null;
        const refreshToken = refreshRaw ? parseCookieValueFromSetHeader(refreshRaw, 'refreshToken') : '';
        if (accessToken) {
          guestDisabledUntil = 0;
          const session: GuestSessionCache = {
            dv: cookies.get('dv') || cachedVerifySession?.dv || crypto.randomUUID(),
            verifyValue: cookies.get('deltaverse_cf_verify') || cachedVerifySession?.verifyValue || '',
            accessToken,
            refreshToken: refreshToken || '',
            expiresAt: Math.min(decodeJwtExpiryMs(accessToken, 60 * 12), Date.now() + 6 * 60 * 60 * 1000),
          };
          cachedGuestSession = session;
          saveRuntimeCache();
          return session;
        }
      }
    } catch {
      markPwOriginDown();
    }
    return null;
  };

  let guest: GuestSessionCache | null = null;
  if (cookies.get('deltaverse_cf_verify')) {
    if (!guestInFlightPromise) {
      guestInFlightPromise = runCreateGuest().finally(() => {
        guestInFlightPromise = null;
      });
    }
    guest = await guestInFlightPromise;
  }

  if (!guest && cachedGuestSession && cachedGuestSession.expiresAt - Date.now() > 60_000) {
    guest = cachedGuestSession;
  }

  if (!guest) {
    return {ok: false, cookiesToInject: cookies, setCookies};
  }

  cookies.set('dv', guest.dv);
  if (guest.verifyValue) cookies.set('deltaverse_cf_verify', guest.verifyValue);
  cookies.set('accessToken', guest.accessToken);
  if (guest.refreshToken) cookies.set('refreshToken', guest.refreshToken);

  setCookies.push(buildCookieHeaderValue('dv', guest.dv, 63072000, isHttps));
  if (guest.verifyValue) setCookies.push(buildVerifyCookieHeader(guest.verifyValue, 1200, isHttps));
  setCookies.push(buildAuthCookieHeader('accessToken', guest.accessToken, 1296000, isHttps));
  if (guest.refreshToken) setCookies.push(buildAuthCookieHeader('refreshToken', guest.refreshToken, 2592000, isHttps));

  return {ok: true, cookiesToInject: cookies, setCookies};
}

let cachedUiAccess: {value: string; expiresAt: number} | null = null;
let uiAccessPromise: Promise<string> | null = null;

async function ensureUiAccessCookie(ua: string, forceRefresh = false): Promise<string> {
  if (isUiCoolingDown()) return '';
  if (!forceRefresh && cachedUiAccess && cachedUiAccess.expiresAt - Date.now() > 60_000) {
    return cachedUiAccess.value;
  }
  if (uiAccessPromise) return uiAccessPromise;

  uiAccessPromise = (async () => {
    try {
      const r = await fetch(`${UI_ORIGIN}/study/batches`, {
        headers: {'user-agent': ua, accept: 'text/html'},
        redirect: 'manual',
        signal: AbortSignal.timeout(12_000),
      });
      if (r.status === 402 || r.status === 429) {
        markUiLimited();
        return '';
      }
      if (isUiBlockedStatus(r.status)) {
        return '';
      }
      const raw = extractCookieByName(extractSetCookieValues(r), 'studymeta_access');
      const val = raw ? parseCookieValueFromSetHeader(raw, 'studymeta_access') : null;
      if (val) {
        const expMs = decodeJwtExpiryMs(val, 60 * 12);
        if (expMs > Date.now() + 60_000) {
          cachedUiAccess = {
            value: val,
            expiresAt: Math.min(expMs, Date.now() + 12 * 60 * 60 * 1000),
          };
          return val;
        }
      }
      cachedUiAccess = null;
    } catch {
      // Transient cold-start timeout should not poison subsequent page loads
    }
    return '';
  })().finally(() => {
    uiAccessPromise = null;
  });

  return uiAccessPromise;
}

const MEDIA_PROXY_SECRET = process.env.MEDIA_PROXY_SECRET
  ? Buffer.from(process.env.MEDIA_PROXY_SECRET, 'utf8')
  : crypto.randomBytes(32);
const DNS_PUBLIC_HOST_CACHE_MAX = 300;
const dnsPublicHostCache = new Map<string, {allowed: boolean; expiresAt: number}>();

async function resolveAndValidatePublicHost(hostname: string): Promise<boolean> {
  const cleanHost = hostname.toLowerCase().replace(/\.$/, '');
  if (!cleanHost) return false;
  if (net.isIP(cleanHost)) {
    return !isPrivateOrReservedIp(cleanHost);
  }
  const now = Date.now();
  const cached = dnsPublicHostCache.get(cleanHost);
  if (cached && cached.expiresAt > now) {
    return cached.allowed;
  }
  try {
    const records = await dns.lookup(cleanHost, {all: true, verbatim: true});
    if (!records || records.length === 0) return false;
    const allowed = records.every((rec) => !isPrivateOrReservedIp(rec.address));
    if (dnsPublicHostCache.size >= DNS_PUBLIC_HOST_CACHE_MAX && !dnsPublicHostCache.has(cleanHost)) {
      const firstKey = dnsPublicHostCache.keys().next().value;
      if (firstKey) dnsPublicHostCache.delete(firstKey);
    }
    dnsPublicHostCache.set(cleanHost, {allowed, expiresAt: now + 60_000});
    return allowed;
  } catch {
    return false;
  }
}

function signMediaHmac(encodedUrl: string): string {
  return crypto.createHmac('sha256', MEDIA_PROXY_SECRET).update(encodedUrl).digest('base64url');
}

function verifyMediaHmac(encodedUrl: string, sig: string): boolean {
  if (!encodedUrl || !sig) return false;
  const expected = signMediaHmac(encodedUrl);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function signMediaProxyUrl(targetUrl: string, proxyOrigin: string): string {
  const parsed = isAllowedExternalMediaUrl(targetUrl);
  if (!parsed) return targetUrl;
  const encoded = Buffer.from(parsed.toString(), 'utf8').toString('base64url');
  const sig = signMediaHmac(encoded);
  return `${proxyOrigin}${GB_MEDIA_PATH}?u=${encodeURIComponent(encoded)}&sig=${encodeURIComponent(sig)}`;
}

function signPrefixHmac(encodedPrefix: string, encodedAuth: string): string {
  return crypto
    .createHmac('sha256', MEDIA_PROXY_SECRET)
    .update(`pfx:${encodedPrefix}:${encodedAuth}`)
    .digest('base64url');
}

function verifyPrefixHmac(encodedPrefix: string, encodedAuth: string, psig: string): boolean {
  if (!encodedPrefix || !psig) return false;
  const expected = signPrefixHmac(encodedPrefix, encodedAuth);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(psig, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function signKeyHmac(keyHex: string): string {
  return crypto
    .createHmac('sha256', MEDIA_PROXY_SECRET)
    .update(`key:${keyHex.toLowerCase()}`)
    .digest('base64url');
}

function verifyKeyHmac(keyHex: string, sig: string): boolean {
  if (!isValidAesKeyHex(keyHex) || !sig) return false;
  const expected = signKeyHmac(keyHex);
  const a = Buffer.from(expected, 'utf8');
  const b = Buffer.from(sig, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

function rewriteHlsPlaylist(
  playlist: string,
  baseUpstreamUrl: string,
  proxyOrigin: string,
  extraAuthParams?: URLSearchParams,
): string {
  let baseParsed: URL | null = null;
  try {
    baseParsed = new URL(baseUpstreamUrl);
  } catch {
    baseParsed = null;
  }

  const rawInlineKey = String(extraAuthParams?.get('gbk') || baseParsed?.searchParams.get('gbk') || '')
    .trim()
    .toLowerCase();
  const inlineKeyHex = isValidAesKeyHex(rawInlineKey) ? rawInlineKey : '';

  const isMasterPlaylist = /#EXT-X-STREAM-INF|#EXT-X-MEDIA/i.test(playlist);

  const sharedAuthParams = new URLSearchParams();
  for (const key of HLS_SIGNING_QUERY_KEYS) {
    const val = baseParsed?.searchParams.get(key) || extraAuthParams?.get(key);
    if (val) sharedAuthParams.set(key, val);
  }

  let prefixStr = '';
  let encodedPrefix = '';
  let encodedAuth = '';
  let prefixSig = '';
  if (baseParsed && (baseParsed.protocol === 'https:' || baseParsed.protocol === 'http:')) {
    const dirPath = baseParsed.pathname.replace(/\/[^/]*$/, '/');
    const candidatePrefix = `${baseParsed.origin}${dirPath}`;
    if (isAllowedExternalMediaUrl(candidatePrefix)) {
      prefixStr = candidatePrefix;
      encodedPrefix = Buffer.from(prefixStr, 'utf8').toString('base64url');
      encodedAuth = sharedAuthParams.toString()
        ? Buffer.from(sharedAuthParams.toString(), 'utf8').toString('base64url')
        : '';
      prefixSig = signPrefixHmac(encodedPrefix, encodedAuth);
    }
  }

  const rewriteUri = (rawUri: string, isKeyUri = false): string => {
    const trimmed = rawUri.trim();
    if (!trimmed || trimmed.startsWith('#')) return rawUri;
    if (/^(?:data|blob|skd|mailto|javascript):/i.test(trimmed)) return rawUri;
    if (isKeyUri && inlineKeyHex && isPenpencilHlsKeyUri(trimmed)) {
      return `${GB_KEY_PATH}?k=${encodeURIComponent(inlineKeyHex)}&sig=${encodeURIComponent(signKeyHmac(inlineKeyHex))}`;
    }
    try {
      const resolved = new URL(trimmed, baseUpstreamUrl);
      if (resolved.origin === proxyOrigin) return `${resolved.pathname}${resolved.search}`;
      if (resolved.protocol !== 'https:' && resolved.protocol !== 'http:') return rawUri;

      if ((resolved.origin === PW_ORIGIN || resolved.origin === UI_ORIGIN) && resolved.pathname.startsWith('/api/')) {
        return `${resolved.pathname}${resolved.search}`;
      }

      // Fast path: unwrap double-proxy URLs (e.g. learnxpw.site/api/stream/:id/proxy?url=cloudfront.m3u8&key=...)
      // straight to direct signed CloudFront + inline HMAC-signed AES-128 key endpoint
      const unwrapped = unwrapProxyMediaUrl(resolved.toString());
      if (unwrapped) {
        const directProxyUrl = signMediaProxyUrl(unwrapped.url, '');
        return unwrapped.keyHex
          ? `${directProxyUrl}&gbk=${encodeURIComponent(unwrapped.keyHex)}`
          : directProxyUrl;
      }

      const isSubPlaylist = isMasterPlaylist || /\.m3u8(?:[?#]|$)/i.test(resolved.pathname);

      // Fast path: sign prefix once per playlist for media segments inside base directory (host-agnostic root-relative path)
      if (!isSubPlaylist && prefixStr && prefixSig) {
        const resolvedStr = resolved.toString();
        if (resolvedStr.startsWith(prefixStr)) {
          const rel = resolvedStr.slice(prefixStr.length);
          if (rel && !rel.startsWith('/') && !rel.includes('..') && !rel.includes('@')) {
            const authQ = encodedAuth ? `&a=${encodeURIComponent(encodedAuth)}` : '';
            return `${GB_MEDIA_PATH}?p=${encodeURIComponent(encodedPrefix)}${authQ}&psig=${encodeURIComponent(prefixSig)}&f=${encodeURIComponent(rel)}`;
          }
        }
      }

      for (const key of HLS_SIGNING_QUERY_KEYS) {
        if (
          baseParsed &&
          resolved.origin === baseParsed.origin &&
          baseParsed.searchParams.has(key) &&
          !resolved.searchParams.has(key)
        ) {
          resolved.searchParams.set(key, baseParsed.searchParams.get(key)!);
        }
        if (extraAuthParams && extraAuthParams.has(key) && !resolved.searchParams.has(key)) {
          resolved.searchParams.set(key, extraAuthParams.get(key)!);
        }
      }

      if (isSubPlaylist) {
        for (const key of HLS_DVR_QUERY_KEYS) {
          if (
            baseParsed &&
            resolved.origin === baseParsed.origin &&
            baseParsed.searchParams.has(key) &&
            !resolved.searchParams.has(key)
          ) {
            resolved.searchParams.set(key, baseParsed.searchParams.get(key)!);
          }
          if (extraAuthParams && extraAuthParams.has(key) && !resolved.searchParams.has(key)) {
            resolved.searchParams.set(key, extraAuthParams.get(key)!);
          }
        }
      }

      return signMediaProxyUrl(resolved.toString(), '');
    } catch {
      return rawUri;
    }
  };

  return playlist
    .split(/\r?\n/)
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        const isKeyLine = /^#EXT-X-KEY:/i.test(trimmed);
        return line.replace(/URI="([^"]+)"/gi, (_full, uri: string) => `URI="${rewriteUri(uri, isKeyLine)}"`);
      }
      return rewriteUri(trimmed, false);
    })
    .join('\n');
}

type MediaOriginMode = 'pw' | 'marco' | 'none' | 'ui';
const MEDIA_HOST_ORIGIN_CACHE_MAX = 200;
const mediaHostOriginMode = new Map<string, MediaOriginMode>();

function getDefaultMediaOriginModes(hostname: string, preferPwOrigin: boolean): MediaOriginMode[] {
  const host = hostname.toLowerCase();
  const cached = mediaHostOriginMode.get(host);
  if (host === MARCO_HOST || host.endsWith('.pwmarco.xyz')) {
    const marcoOrder: MediaOriginMode[] = ['marco', 'none', 'pw'];
    if (!cached) return marcoOrder;
    return [cached, ...marcoOrder.filter((m) => m !== cached)];
  }
  const isKnownPwMediaHost =
    host === 'cloudfrons.xyz' ||
    host.endsWith('.cloudfrons.xyz') ||
    host === 'delta-verse.xyz' ||
    host.endsWith('.delta-verse.xyz');
  const baseOrder: MediaOriginMode[] =
    isKnownPwMediaHost || preferPwOrigin ? ['pw', 'none', 'ui'] : ['none', 'pw', 'ui'];
  if (!cached) return baseOrder;
  return [cached, ...baseOrder.filter((m) => m !== cached)];
}

function rememberMediaOriginMode(hostname: string, mode: MediaOriginMode): void {
  const host = hostname.toLowerCase();
  if (!host) return;
  if (mediaHostOriginMode.size >= MEDIA_HOST_ORIGIN_CACHE_MAX && !mediaHostOriginMode.has(host)) {
    const firstKey = mediaHostOriginMode.keys().next().value;
    if (firstKey) mediaHostOriginMode.delete(firstKey);
  }
  mediaHostOriginMode.set(host, mode);
}

function buildExternalMediaHeaders(
  mode: MediaOriginMode,
  extraHeaders?: Record<string, string>,
): Record<string, string> {
  const headers: Record<string, string> = {
    'user-agent': DEFAULT_UA,
    accept: '*/*',
  };
  if (mode === 'pw') {
    headers['origin'] = PW_ORIGIN;
    headers['referer'] = `${PW_ORIGIN}/`;
  } else if (mode === 'marco') {
    headers['origin'] = MARCO_ORIGIN;
    headers['referer'] = `${MARCO_ORIGIN}/`;
    if (cachedMarcoGuest?.cookieStr) {
      headers['cookie'] = cachedMarcoGuest.cookieStr;
    }
  } else if (mode === 'ui') {
    headers['origin'] = UI_ORIGIN;
    headers['referer'] = `${UI_ORIGIN}/`;
  }
  if (extraHeaders) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      if (v) headers[k] = v;
    }
  }
  return headers;
}

async function fetchExternalMediaSafe(
  initialUrl: URL,
  options?: {
    extraHeaders?: Record<string, string>;
    extraAuthParams?: URLSearchParams;
    preferPwOrigin?: boolean;
    timeoutMs?: number;
    maxRetries?: number;
  },
): Promise<{ok: true; response: globalThis.Response; finalUrl: URL} | {ok: false; status: number; message: string}> {
  let currentUrl = new URL(initialUrl.toString());
  const connectTimeoutMs = options?.timeoutMs ?? 25_000;
  const preferPwOrigin = Boolean(options?.preferPwOrigin);
  const extraAuthParams = options?.extraAuthParams;
  const maxRetries = options?.maxRetries ?? 2;

  for (let hop = 0; hop < 5; hop++) {
    const isPublic = await resolveAndValidatePublicHost(currentUrl.hostname);
    if (!isPublic) {
      return {ok: false, status: 403, message: 'Blocked private media host'};
    }

    const curHostLower = currentUrl.hostname.toLowerCase();
    const isMarcoHost = curHostLower === MARCO_HOST || curHostLower.endsWith('.pwmarco.xyz');
    const isPwHost = curHostLower === PW_HOST;
    if ((isMarcoHost && isMarcoOriginDown()) || (isPwHost && isPwOriginDown())) {
      return {ok: false, status: 503, message: 'Media origin temporarily unavailable'};
    }
    if (isMarcoHost && !options?.extraHeaders?.['cookie']) {
      await ensureMarcoGuestSession().catch(() => '');
    }

    const modes = getDefaultMediaOriginModes(currentUrl.hostname, preferPwOrigin);
    let attemptRes: globalThis.Response | null = null;
    let winningMode: MediaOriginMode | null = null;
    let lastFetchErr: unknown = null;

    for (let retry = 0; retry <= maxRetries; retry++) {
      attemptRes = null;
      lastFetchErr = null;
      for (let i = 0; i < modes.length; i++) {
        const mode = modes[i];
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), connectTimeoutMs);
        try {
          const res = await fetch(currentUrl.toString(), {
            method: 'GET',
            headers: buildExternalMediaHeaders(mode, options?.extraHeaders),
            redirect: 'manual',
            signal: ac.signal,
          });
          clearTimeout(timer);
          attemptRes = res;

          if ((res.ok || res.status === 206) || (res.status >= 300 && res.status < 400)) {
            winningMode = mode;
            break;
          }

          const shouldRetryNextMode = (res.status === 403 || res.status === 401 || res.status === 400) && i < modes.length - 1;
          if (!shouldRetryNextMode) {
            break;
          }
          await res.arrayBuffer().catch(() => {});
        } catch (err) {
          clearTimeout(timer);
          lastFetchErr = err;
        }
      }

      if (attemptRes && ((attemptRes.ok || attemptRes.status === 206) || (attemptRes.status >= 300 && attemptRes.status < 400))) {
        break;
      }

      const isTransientStatus =
        !attemptRes ||
        attemptRes.status === 429 ||
        attemptRes.status === 500 ||
        attemptRes.status === 502 ||
        attemptRes.status === 503 ||
        attemptRes.status === 504;
      if (!isTransientStatus || retry >= maxRetries) {
        break;
      }
      if (attemptRes) {
        await attemptRes.arrayBuffer().catch(() => {});
      }
      await new Promise((resolve) => setTimeout(resolve, 250 * (retry + 1)));
    }

    if (!attemptRes) {
      if (isMarcoHost && isHostUnreachableError(lastFetchErr)) markMarcoOriginDown(false);
      if (isPwHost) markPwOriginDown();
      const message = lastFetchErr instanceof Error ? lastFetchErr.message : 'Media fetch failed';
      return {ok: false, status: 502, message};
    }

    if (isMarcoHost) {
      if (attemptRes.status >= 502) markMarcoOriginDown(false);
      else clearMarcoOriginDown();
    }
    if (isPwHost) {
      if (attemptRes.status >= 502) markPwOriginDown();
      else clearPwOriginDown();
    }

    if (winningMode) {
      rememberMediaOriginMode(currentUrl.hostname, winningMode);
    }

    if (attemptRes.status >= 300 && attemptRes.status < 400) {
      const loc = attemptRes.headers.get('location');
      if (loc) {
        const nextParsed = isAllowedExternalMediaUrl(new URL(loc, currentUrl).toString());
        if (!nextParsed) {
          return {ok: false, status: 403, message: 'Disallowed media redirect target'};
        }
        if (extraAuthParams) {
          for (const [k, v] of extraAuthParams.entries()) {
            if (v && !nextParsed.searchParams.has(k)) nextParsed.searchParams.set(k, v);
          }
        }
        currentUrl = nextParsed;
        continue;
      }
    }

    return {ok: true, response: attemptRes, finalUrl: currentUrl};
  }

  return {ok: false, status: 502, message: 'Too many media redirects'};
}

function isDefinitelyBinaryMedia(urlObj: URL, contentType: string, hasRange: boolean, status: number): boolean {
  const ct = contentType.toLowerCase();
  if (ct.includes('mpegurl') || ct.includes('dash+xml') || ct.includes('xml') || ct.startsWith('text/')) {
    return false;
  }
  if (hasRange || status === 206) return true;
  if (ct.startsWith('video/') || ct.startsWith('audio/') || ct.startsWith('image/')) return true;
  return /\.(?:ts|m4s|mp4|m4a|m4v|aac|webm|mp3|ogg|key|vtt|srt)(?:$)/i.test(urlObj.pathname);
}

async function streamMediaResponseToExpress(
  req: Request,
  res: Response,
  upstreamRes: globalThis.Response,
  manifestBaseUrl: URL,
  proxyOrigin: string,
  extraAuthParams?: URLSearchParams,
  options?: {cacheControlBinary?: string; vodCacheKey?: string},
): Promise<void> {
  const ct = upstreamRes.headers.get('content-type') || '';
  const hasRange = Boolean(req.get('range'));
  const hasContentEncoding = Boolean(upstreamRes.headers.get('content-encoding'));

  for (const h of ['content-type', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const val = upstreamRes.headers.get(h);
    if (val) res.setHeader(h, val);
  }

  const setBinaryHeadersAndFlush = () => {
    if (!hasContentEncoding) {
      const cl = upstreamRes.headers.get('content-length');
      if (cl) res.setHeader('content-length', cl);
    }
    if (options?.cacheControlBinary && (upstreamRes.ok || upstreamRes.status === 206)) {
      res.setHeader('Cache-Control', options.cacheControlBinary);
    }
    res.status(upstreamRes.status);
  };

  if (!upstreamRes.body) {
    setBinaryHeadersAndFlush();
    res.end();
    return;
  }

  const reader = upstreamRes.body.getReader();
  let clientClosed = false;
  const onClose = () => {
    clientClosed = true;
    reader.cancel().catch(() => {});
  };
  req.on('close', onClose);

  const readChunkWithIdleTimeout = async (): Promise<ReadableStreamReadResult<Uint8Array>> => {
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    try {
      return await Promise.race([
        reader.read(),
        new Promise<never>((_resolve, reject) => {
          idleTimer = setTimeout(() => {
            reader.cancel().catch(() => {});
            reject(new Error('Upstream media chunk stalled'));
          }, 45_000);
        }),
      ]);
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
    }
  };

  try {
    const writeChunk = async (chunk: Uint8Array) => {
      if (clientClosed || res.writableEnded) return;
      const canContinue = res.write(Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength));
      if (!canContinue && !clientClosed) {
        await new Promise<void>((resolve) => {
          const cleanup = () => {
            res.off('drain', onDrain);
            res.off('close', onFinish);
            res.off('error', onFinish);
          };
          const onDrain = () => { cleanup(); resolve(); };
          const onFinish = () => { cleanup(); resolve(); };
          res.once('drain', onDrain);
          res.once('close', onFinish);
          res.once('error', onFinish);
        });
      }
    };

    if (isDefinitelyBinaryMedia(manifestBaseUrl, ct, hasRange, upstreamRes.status)) {
      setBinaryHeadersAndFlush();
      while (!clientClosed) {
        const {done, value} = await readChunkWithIdleTimeout();
        if (done) break;
        if (value && value.byteLength > 0) {
          await writeChunk(value);
        }
      }
      if (!clientClosed && !res.writableEnded) res.end();
      return;
    }

    // Peek up to 4 KB to sniff HLS/DASH manifests; stream binary segments immediately after first chunk!
    const headChunks: Uint8Array[] = [];
    let headBytes = 0;
    let streamEnded = false;
    while (headBytes < 2048) {
      const {done, value} = await readChunkWithIdleTimeout();
      if (done) {
        streamEnded = true;
        break;
      }
      if (value && value.byteLength > 0) {
        headChunks.push(value);
        headBytes += value.byteLength;
      }
    }

    const combinedHead = Buffer.concat(headChunks.map((c) => Buffer.from(c.buffer, c.byteOffset, c.byteLength)));
    const manifestKind = sniffManifestKind(combinedHead.subarray(0, 4096).toString('utf8'));

    if (manifestKind === 'hls' || manifestKind === 'dash') {
      const allChunks: Buffer[] = [combinedHead];
      if (!streamEnded) {
        while (!clientClosed) {
          const {done, value} = await readChunkWithIdleTimeout();
          if (done) break;
          if (value && value.byteLength > 0) {
            allChunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          }
        }
      }
      const fullText = Buffer.concat(allChunks).toString('utf8');
      if (manifestKind === 'dash') {
        res.setHeader('Cache-Control', 'no-store, max-age=0');
        res.setHeader('Content-Type', 'application/dash+xml; charset=utf-8');
        res.status(upstreamRes.status).send(rewriteDashManifest(fullText, manifestBaseUrl.toString(), proxyOrigin));
      } else {
        const rewritten = rewriteHlsPlaylist(fullText, manifestBaseUrl.toString(), proxyOrigin, extraAuthParams);
        const isVod = /#EXT-X-ENDLIST/i.test(fullText) || /#EXT-X-PLAYLIST-TYPE\s*:\s*VOD/i.test(fullText);
        if (isVod && upstreamRes.ok && options?.vodCacheKey) {
          setCachedVodHls(options.vodCacheKey, rewritten);
          res.setHeader('Cache-Control', 'private, max-age=300');
        } else {
          res.setHeader('Cache-Control', 'no-store, max-age=0');
        }
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.status(upstreamRes.status).send(rewritten);
      }
      return;
    }

    // Binary segment (e.g. application/octet-stream without .ts extension): flush first chunk & pipe rest immediately!
    setBinaryHeadersAndFlush();
    if (combinedHead.byteLength > 0) {
      await writeChunk(combinedHead);
    }
    if (!streamEnded) {
      while (!clientClosed) {
        const {done, value} = await readChunkWithIdleTimeout();
        if (done) break;
        if (value && value.byteLength > 0) {
          await writeChunk(value);
        }
      }
    }
    if (!clientClosed && !res.writableEnded) res.end();
  } finally {
    req.off('close', onClose);
    reader.cancel().catch(() => {});
  }
}

interface CachedResolvedVideo {
  url: string;
  signedUrl: string;
  kind: 'dash' | 'hls';
  at: number;
}
const RESOLVED_VIDEO_CACHE_MAX = 200;
const resolvedVideoCache = new Map<string, CachedResolvedVideo>();

function setCachedResolvedVideo(key: string, value: CachedResolvedVideo): void {
  if (resolvedVideoCache.size >= RESOLVED_VIDEO_CACHE_MAX && !resolvedVideoCache.has(key)) {
    const firstKey = resolvedVideoCache.keys().next().value;
    if (firstKey) resolvedVideoCache.delete(firstKey);
  }
  resolvedVideoCache.set(key, value);
}

function getCachedResolvedVideo(key: string, maxAgeMs = 2.5 * 60_000): CachedResolvedVideo | null {
  const hit = resolvedVideoCache.get(key);
  if (!hit) return null;
  if (Date.now() - hit.at > maxAgeMs) {
    resolvedVideoCache.delete(key);
    return null;
  }
  return hit;
}

function escapeXmlAttr(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function unescapeXmlAttr(value: string): string {
  return value
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'");
}

function signDashTemplateOrUrl(
  rawUrl: string,
  baseUpstreamUrl: string,
  proxyOrigin: string,
  allowTemplate: boolean,
): string | null {
  const decoded = unescapeXmlAttr(rawUrl).trim();
  if (!decoded) return null;
  if (/^(?:data|blob|skd|mailto|javascript):/i.test(decoded)) return null;

  const dollarIdx = decoded.indexOf('$');
  if (dollarIdx >= 0) {
    if (!allowTemplate) return null;
    const beforeDollar = decoded.slice(0, dollarIdx);
    const lastSlash = beforeDollar.lastIndexOf('/');
    let prefixStr = '';
    let relWithQuery = '';
    if (lastSlash >= 0) {
      const rawPrefix = beforeDollar.slice(0, lastSlash + 1);
      relWithQuery = decoded.slice(lastSlash + 1);
      try {
        const resolvedPrefix = new URL(rawPrefix, baseUpstreamUrl);
        if (resolvedPrefix.origin === proxyOrigin) return null;
        if (resolvedPrefix.origin === PW_ORIGIN && resolvedPrefix.pathname.startsWith('/api/')) {
          return `${resolvedPrefix.pathname}${relWithQuery}`;
        }
        prefixStr = `${resolvedPrefix.origin}${resolvedPrefix.pathname}`;
      } catch {
        return null;
      }
    } else {
      try {
        const baseParsed = new URL(baseUpstreamUrl);
        if (baseParsed.origin === proxyOrigin) return null;
        const dirPath = baseParsed.pathname.replace(/\/[^/]*$/, '/');
        if (baseParsed.origin === PW_ORIGIN && dirPath.startsWith('/api/')) {
          return `${dirPath}${decoded}`;
        }
        prefixStr = `${baseParsed.origin}${dirPath}`;
        relWithQuery = decoded;
      } catch {
        return null;
      }
    }

    if (!prefixStr || !isAllowedExternalMediaUrl(prefixStr)) return null;
    const qIdx = relWithQuery.indexOf('?');
    const relPath = qIdx >= 0 ? relWithQuery.slice(0, qIdx) : relWithQuery;
    const extraQuery = qIdx >= 0 ? relWithQuery.slice(qIdx + 1) : '';
    if (
      !relPath ||
      relPath.startsWith('/') ||
      relPath.includes('..') ||
      relPath.includes('@') ||
      /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relPath)
    ) {
      return null;
    }

    const encodedPrefix = Buffer.from(prefixStr, 'utf8').toString('base64url');
    const encodedAuth = extraQuery && !extraQuery.includes('$')
      ? Buffer.from(extraQuery, 'utf8').toString('base64url')
      : '';
    const prefixSig = signPrefixHmac(encodedPrefix, encodedAuth);
    const authQ = encodedAuth ? `&a=${encodeURIComponent(encodedAuth)}` : '';
    const passthroughQ = extraQuery && extraQuery.includes('$') ? `&${extraQuery}` : '';
    return `${GB_MEDIA_PATH}?p=${encodeURIComponent(encodedPrefix)}${authQ}&psig=${encodeURIComponent(prefixSig)}&f=${relPath}${passthroughQ}`;
  }

  try {
    const resolved = new URL(decoded, baseUpstreamUrl);
    if (resolved.origin === proxyOrigin) return `${resolved.pathname}${resolved.search}`;
    if (resolved.origin === PW_ORIGIN && resolved.pathname.startsWith('/api/')) {
      return `${resolved.pathname}${resolved.search}`;
    }
    if (resolved.protocol === 'https:' || resolved.protocol === 'http:') {
      return signMediaProxyUrl(resolved.toString(), '');
    }
  } catch {
    return null;
  }
  return null;
}

function rewriteDashManifest(manifest: string, baseUpstreamUrl: string, proxyOrigin: string): string {
  let out = manifest;

  // Detect document-level absolute <BaseURL> directory if present so relative SegmentTemplate paths resolve accurately
  let effectiveBase = baseUpstreamUrl;
  const baseMatch = out.match(/<BaseURL>([^<]+)<\/BaseURL>/i);
  if (baseMatch && baseMatch[1]) {
    const candidateBase = unescapeXmlAttr(baseMatch[1]).trim();
    if (/^https?:\/\//i.test(candidateBase)) {
      effectiveBase = candidateBase;
    }
  }

  // Rewrite SegmentTemplate & Initialization & SegmentURL attributes to XML-escaped signed proxy URLs
  out = out.replace(
    /\b(initialization|media|sourceURL)="([^"]+)"/gi,
    (_full, attrName: string, rawVal: string) => {
      const allowTemplate = attrName.toLowerCase() === 'media' || attrName.toLowerCase() === 'initialization';
      const rewritten = signDashTemplateOrUrl(rawVal, effectiveBase, proxyOrigin, allowTemplate);
      if (!rewritten) return `${attrName}="${rawVal}"`;
      return `${attrName}="${escapeXmlAttr(rewritten)}"`;
    },
  );

  // Rewrite non-directory <BaseURL> tags safely with XML escaping; preserve directory <BaseURL>s unless on PW_ORIGIN
  out = out.replace(/<BaseURL>([^<]+)<\/BaseURL>/gi, (_full, rawUrl: string) => {
    const decoded = unescapeXmlAttr(rawUrl).trim();
    if (!decoded) return `<BaseURL>${rawUrl}</BaseURL>`;
    try {
      const resolved = new URL(decoded, baseUpstreamUrl);
      if (resolved.origin === proxyOrigin) {
        return `<BaseURL>${escapeXmlAttr(`${resolved.pathname}${resolved.search}`)}</BaseURL>`;
      }
      if (resolved.origin === PW_ORIGIN && resolved.pathname.startsWith('/api/')) {
        return `<BaseURL>${escapeXmlAttr(`${resolved.pathname}${resolved.search}`)}</BaseURL>`;
      }
      // Directory BaseURL ending in '/' must not be rewritten into a query-based proxy URL
      if (resolved.pathname.endsWith('/')) {
        return `<BaseURL>${escapeXmlAttr(resolved.toString())}</BaseURL>`;
      }
      if (resolved.protocol === 'https:' || resolved.protocol === 'http:') {
        return `<BaseURL>${escapeXmlAttr(signMediaProxyUrl(resolved.toString(), ''))}</BaseURL>`;
      }
    } catch {
      // Keep original on invalid BaseURL
    }
    return `<BaseURL>${rawUrl}</BaseURL>`;
  });

  return out;
}

function sniffManifestKind(headBytes: string): 'dash' | 'hls' | 'binary' {
  const head = headBytes.replace(/^\uFEFF/, '').trimStart();
  if (head.startsWith('#EXTM3U')) return 'hls';
  if (head.startsWith('<MPD') || (head.startsWith('<?xml') && head.includes('<MPD'))) return 'dash';
  return 'binary';
}

interface ScheduleMeta {
  subjectHex: string;
  urlType: string;
  startTime: string;
  classActiveTime: string;
  endTime: string;
  title: string;
  topicId: string;
  detailVideoId: string;
}

const scheduleMetaCache = new Map<string, {meta: ScheduleMeta; at: number}>();
const batchSubjectsCache = new Map<string, {subjects: Array<Record<string, unknown>>; at: number}>();

function seedBatchSubjectsCache(batchId: string, subjects: Array<Record<string, unknown>>): void {
  if (!batchId || !Array.isArray(subjects) || subjects.length === 0) return;
  if (batchSubjectsCache.size > 150) batchSubjectsCache.clear();
  batchSubjectsCache.set(batchId, {subjects, at: Date.now()});
}

function seedScheduleMetaFromItem(batchId: string, videoId: string, item: Record<string, unknown>, fallbackSub = ''): ScheduleMeta {
  const vd = (item.videoDetails && typeof item.videoDetails === 'object' ? item.videoDetails : {}) as Record<string, unknown>;
  const detailVideoId = String(vd.id || vd._id || vd.video_id || '').trim();
  const meta: ScheduleMeta = {
    subjectHex: extractHex24(item.batchSubjectId) || extractHex24(item.subjectId) || fallbackSub,
    urlType: String(item.urlType || ''),
    startTime: String(item.startTime || ''),
    classActiveTime: String(item.classActiveTime || ''),
    endTime: String(item.endTime || ''),
    title: String(item.topic || item.title || item.name || vd.name || '').trim(),
    topicId: extractHex24(item.topicId) || extractHex24(item.chapterId) || '',
    detailVideoId: detailVideoId && detailVideoId !== videoId ? detailVideoId : '',
  };
  if (batchId && videoId && (meta.subjectHex || meta.urlType || meta.title)) {
    if (scheduleMetaCache.size > 600) scheduleMetaCache.clear();
    scheduleMetaCache.set(`${batchId}|${videoId}`, {meta, at: Date.now()});
  }
  return meta;
}

function seedScheduleMetaFromListJson(
  batchId: string,
  fallbackSub: string,
  parsed: Record<string, unknown> | null,
): void {
  if (!parsed || !batchId) return;
  const rawList = Array.isArray(parsed.data)
    ? parsed.data
    : parsed.data && typeof parsed.data === 'object'
      ? [parsed.data]
      : Array.isArray(parsed.classes)
        ? parsed.classes
        : [];
  for (const rawItem of rawList) {
    if (!rawItem || typeof rawItem !== 'object') continue;
    const rec = rawItem as Record<string, unknown>;
    const vid = String(rec._id || rec.id || '').trim();
    if (vid) seedScheduleMetaFromItem(batchId, vid, rec, fallbackSub);
    const vd = (rec.videoDetails && typeof rec.videoDetails === 'object' ? rec.videoDetails : null) as Record<string, unknown> | null;
    const dVid = vd ? String(vd.id || vd._id || '').trim() : '';
    if (dVid && dVid !== vid) {
      seedScheduleMetaFromItem(batchId, dVid, rec, fallbackSub);
    }
  }
}

interface MarcoGuestSessionCache {
  cookieStr: string;
  expiresAt: number;
}
let cachedMarcoGuest: MarcoGuestSessionCache | null = null;
let marcoGuestInFlight: Promise<string> | null = null;

async function ensureMarcoGuestSession(forceRefresh = false): Promise<string> {
  if (isMarcoOriginDown()) return '';
  if (!forceRefresh && cachedMarcoGuest && cachedMarcoGuest.expiresAt > Date.now() + 60_000) {
    return cachedMarcoGuest.cookieStr;
  }
  if (!forceRefresh && marcoGuestInFlight) {
    return marcoGuestInFlight;
  }

  marcoGuestInFlight = (async () => {
    try {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const r = await fetch(`${MARCO_ORIGIN}/api/auth/guest?next=%2Fstudy%2Fbatches`, {
            method: 'GET',
            headers: {
              'user-agent': DEFAULT_UA,
              accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              referer: `${MARCO_ORIGIN}/study/batches`,
            },
            redirect: 'manual',
            signal: AbortSignal.timeout(4000),
          });
          if (r.status === 403 || r.status === 503) {
            const sample = await r.text().catch(() => '');
            if (isCloudflareChallengeResponse(r.status, sample.slice(0, 1500), r.headers.get('cf-mitigated'))) {
              markMarcoOriginDown();
              return '';
            }
          }
          if (r.status >= 502) {
            await r.arrayBuffer().catch(() => {});
            if (attempt === 0) {
              await new Promise((resolve) => setTimeout(resolve, 200));
              continue;
            }
            markMarcoOriginDown();
            return '';
          }
          const rawCookies = extractSetCookieValues(r);
          const accessRaw = extractCookieByName(rawCookies, 'accessToken');
          const refreshRaw = extractCookieByName(rawCookies, 'refreshToken');
          const accessVal = accessRaw ? parseCookieValueFromSetHeader(accessRaw, 'accessToken') || '' : '';
          const refreshVal = refreshRaw ? parseCookieValueFromSetHeader(refreshRaw, 'refreshToken') || '' : '';
          if (!accessVal) return '';
          clearMarcoOriginDown();
          const cookieParts = [`accessToken=${accessVal}`];
          if (refreshVal) cookieParts.push(`refreshToken=${refreshVal}`);
          const cookieStr = cookieParts.join('; ');
          const expiresAt = Math.min(decodeJwtExpiryMs(accessVal, 60 * 24 * 6), Date.now() + 12 * 60 * 60 * 1000);
          cachedMarcoGuest = {cookieStr, expiresAt};
          return cookieStr;
        } catch (err) {
          if (isHostUnreachableError(err) || attempt === 1) {
            markMarcoOriginDown();
            return '';
          }
          await new Promise((resolve) => setTimeout(resolve, 250));
        }
      }
      return '';
    } finally {
      marcoGuestInFlight = null;
    }
  })();

  return marcoGuestInFlight;
}

async function fetchMarcoJson<T = Record<string, unknown>>(
  pathWithQuery: string,
  refererPath = '/watch',
  timeoutMs = 3500,
  method: 'GET' | 'POST' = 'GET',
  body?: ArrayBuffer,
): Promise<{status: number; data: T | null}> {
  if (isMarcoOriginDown()) return {status: 503, data: null};
  for (let attempt = 0; attempt < 2; attempt++) {
    const cookieStr = await ensureMarcoGuestSession(attempt > 0);
    if (!cookieStr) return {status: isMarcoOriginDown() ? 503 : 401, data: null};
    try {
      const headers: Record<string, string> = {
        'user-agent': DEFAULT_UA,
        accept: 'application/json, text/plain, */*',
        cookie: cookieStr,
        origin: MARCO_ORIGIN,
        referer: `${MARCO_ORIGIN}${refererPath}`,
      };
      if (method === 'POST' && body) {
        headers['content-type'] = 'application/json';
      }
      const r = await fetch(`${MARCO_ORIGIN}${pathWithQuery}`, {
        method,
        headers,
        body: method === 'POST' ? body : undefined,
        redirect: 'manual',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if ((r.status === 401 || r.status === 403) && attempt === 0) {
        await r.arrayBuffer().catch(() => {});
        continue;
      }
      if (r.status >= 502) {
        await r.arrayBuffer().catch(() => {});
        markMarcoOriginDown(false);
        return {status: r.status, data: null};
      }
      if (!r.ok) {
        await r.arrayBuffer().catch(() => {});
        clearMarcoOriginDown();
        return {status: r.status, data: null};
      }
      clearMarcoOriginDown();
      const rawJson = await r.json().catch(() => null);
      return {status: r.status, data: rawJson ? decodeMarcoEnvelope<T>(rawJson) : null};
    } catch (err) {
      markMarcoOriginDown(isHostUnreachableError(err));
      return {status: 503, data: null};
    }
  }
  return {status: 401, data: null};
}

async function fetchMarcoPage20Response(
  pathname: string,
  rawSearch: string,
  timeoutMs = 5500,
): Promise<globalThis.Response | null> {
  const params = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch);
  const page = Math.max(1, Number.parseInt(params.get('page') || '1', 10) || 1);
  const p1 = new URLSearchParams(params);
  const p2 = new URLSearchParams(params);
  p1.set('page', String(2 * page - 1));
  p2.set('page', String(2 * page));
  const path1 = mapPwApiRequestToMarcoPath(pathname, `?${p1.toString()}`);
  const path2 = mapPwApiRequestToMarcoPath(pathname, `?${p2.toString()}`);
  const [r1, r2] = await Promise.all([
    fetchMarcoJson<Record<string, unknown>>(path1, '/study/batches', timeoutMs, 'GET').catch(() => ({status: 0, data: null})),
    fetchMarcoJson<Record<string, unknown>>(path2, '/study/batches', timeoutMs, 'GET').catch(() => ({status: 0, data: null})),
  ]);
  const d1 = r1.data && typeof r1.data === 'object' && (r1.data as {success?: unknown}).success !== false ? r1.data : null;
  const d2 = r2.data && typeof r2.data === 'object' && (r2.data as {success?: unknown}).success !== false ? r2.data : null;
  if (!d1 && !d2) return null;
  const l1 = Array.isArray(d1?.data) ? d1.data : Array.isArray(d1?.batches) ? d1.batches : [];
  const l2 = Array.isArray(d2?.data) ? d2.data : Array.isArray(d2?.batches) ? d2.batches : [];
  const seen = new Set<string>();
  const merged: unknown[] = [];
  for (const item of [...l1, ...l2]) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const id = String(rec._id || rec.batchId || rec.id || '');
    if (id && seen.has(id)) continue;
    if (id) seen.add(id);
    merged.push(item);
  }
  const base = d1 || d2!;
  const totalCount =
    typeof base.totalItems === 'number'
      ? base.totalItems
      : typeof base.total === 'number'
        ? base.total
        : merged.length;
  const totalPages = Math.max(1, Math.ceil(totalCount / 20));
  return new globalThis.Response(
    JSON.stringify({
      success: true,
      batches: merged,
      data: merged,
      currentPage: page,
      pageSize: 20,
      totalPages,
      totalItems: totalCount,
      total: totalCount,
    }),
    {
      status: 200,
      headers: {
        'content-type': 'application/json; charset=utf-8',
        'cache-control': 'no-store, max-age=0',
      },
    },
  );
}

async function fetchMarcoFallbackResponse(
  pathname: string,
  rawSearch: string,
  timeoutMs = 12_000,
  method: 'GET' | 'POST' = 'GET',
  body?: ArrayBuffer,
): Promise<globalThis.Response | null> {
  if (isMarcoOriginDown()) return null;
  if (method === 'GET' && (pathname === '/api/AllBatches' || pathname === '/api/searchBatch')) {
    return fetchMarcoPage20Response(pathname, rawSearch, timeoutMs);
  }
  let marcoPath = mapPwApiRequestToMarcoPath(pathname, rawSearch);
  let effMethod: 'GET' | 'POST' = method;
  let effBody: ArrayBuffer | undefined = body;
  if (pathname === '/api/todays-schedule' && effMethod === 'GET') {
    const p = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch);
    const bid = (p.get('batchId') || p.get('BatchId') || '').trim();
    if (!bid) return null;
    effMethod = 'POST';
    effBody = new TextEncoder().encode(JSON.stringify({batchId: bid})).buffer as ArrayBuffer;
    marcoPath = '/api/todays-schedule';
  }
  const isChapterCritical =
    pathname === '/api/TopicInfo' || pathname === '/api/SubjectInfo' || pathname === '/api/BatchInfo';
  let res = await fetchMarcoJson<Record<string, unknown>>(marcoPath, '/study/batches', timeoutMs, effMethod, effBody);
  const isEmptyPayload = (d: Record<string, unknown> | null | undefined): boolean => {
    if (!d || typeof d !== 'object') return true;
    if ((d as {success?: unknown}).success === false) return true;
    if (pathname === '/api/BatchInfo') {
      const rec = d as {data?: {subjects?: unknown}; subjects?: unknown};
      const subs = rec?.data?.subjects ?? rec?.subjects;
      return !Array.isArray(subs) || subs.length === 0;
    }
    if (pathname === '/api/TopicInfo' || pathname === '/api/SubjectInfo') {
      const arr = (d as {data?: unknown}).data;
      return Array.isArray(arr) && arr.length === 0;
    }
    return false;
  };
  if (isChapterCritical && isEmptyPayload(res.data)) {
    await new Promise((r) => setTimeout(r, 200));
    let retryPath = marcoPath;
    if (pathname === '/api/TopicInfo' && retryPath.includes('Page=')) {
      retryPath = retryPath.replace(/([?&])Page=/g, '$1page=');
    }
    const res2 = await fetchMarcoJson<Record<string, unknown>>(retryPath, '/study/batches', timeoutMs, effMethod, effBody);
    if (res2.data && !isEmptyPayload(res2.data)) {
      res = res2;
    }
  }
  if (!res.data || typeof res.data !== 'object') return null;
  if (res.status >= 400) return null;
  if ((res.data as {success?: unknown}).success === false) return null;
  if ('message' in res.data && !('data' in res.data) && !('success' in res.data)) return null;
  if (pathname === '/api/BatchInfo') {
    const rec = res.data as {data?: {subjects?: unknown}; subjects?: unknown};
    const subs = rec?.data?.subjects ?? rec?.subjects;
    if (!Array.isArray(subs) || subs.length === 0) return null;
  }
  return new globalThis.Response(JSON.stringify(res.data), {
    status: 200,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store, max-age=0',
    },
  });
}

const POST_RACE_CACHE_MAX = 150;
const postRaceCache = new Map<string, {body: string; at: number; freshMs: number; staleMs: number}>();

function getCachedPostRace(key: string): {body: string; fresh: boolean} | null {
  const hit = postRaceCache.get(key);
  if (!hit) return null;
  const age = Date.now() - hit.at;
  if (age > hit.staleMs) {
    postRaceCache.delete(key);
    return null;
  }
  postRaceCache.delete(key);
  postRaceCache.set(key, hit);
  return {body: hit.body, fresh: age <= hit.freshMs};
}

function cachePostRace(key: string, body: string, freshMs: number, staleMs: number): void {
  if (!body) return;
  if (postRaceCache.has(key)) postRaceCache.delete(key);
  if (postRaceCache.size >= POST_RACE_CACHE_MAX) {
    const firstKey = postRaceCache.keys().next().value;
    if (firstKey) postRaceCache.delete(firstKey);
  }
  postRaceCache.set(key, {body, at: Date.now(), freshMs, staleMs});
}

function getTodayIstDateStr(): string {
  return new Date(Date.now() + 5.5 * 3600_000).toISOString().slice(0, 10);
}

async function fetchWeeklyAsTodaysScheduleFallback(batchId: string): Promise<globalThis.Response | null> {
  if (!batchId || !isHex24(batchId)) return null;
  const todayStr = getTodayIstDateStr();
  try {
    const uiUrl = `${UI_ORIGIN}/api/weekly-schedules?batchId=${encodeURIComponent(batchId)}&batchSubjectId=&startDate=${todayStr}&endDate=${todayStr}&page=1`;
    const r = await fetch(uiUrl, {
      headers: {'user-agent': DEFAULT_UA, accept: 'application/json', referer: `${UI_ORIGIN}/study/batches/${batchId}`},
      signal: AbortSignal.timeout(4500),
    });
    if (!r.ok) return null;
    const j = (await r.json().catch(() => null)) as {data?: Array<Record<string, unknown>>} | null;
    const list = Array.isArray(j?.data) ? j.data : [];
    const items = list
      .map((entry) => {
        const det = entry?.bulkScheduleDetails;
        if (det && typeof det === 'object') return det as Record<string, unknown>;
        return entry;
      })
      .filter((x) => x && typeof x === 'object');
    return new globalThis.Response(JSON.stringify({success: true, data: items}), {
      status: 200,
      headers: {'content-type': 'application/json; charset=utf-8'},
    });
  } catch {
    return null;
  }
}

const MARCO_CLEARKEY_CACHE_MAX = 200;
const marcoClearKeyCache = new Map<string, {clearKeys: Record<string, string>; at: number}>();

function normalizeClearKeyKid(kid: string): string {
  return kid.replace(/-/g, '').trim().toLowerCase();
}

function cacheMarcoClearKeys(rawClearKeys: unknown): void {
  if (!rawClearKeys || typeof rawClearKeys !== 'object' || Array.isArray(rawClearKeys)) return;
  const normalized: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawClearKeys as Record<string, unknown>)) {
    const nk = normalizeClearKeyKid(String(k || ''));
    const nv = String(v || '').trim();
    if (/^[0-9a-f]{16,64}$/i.test(nk) && nv) {
      normalized[nk] = nv;
    }
  }
  const kids = Object.keys(normalized);
  if (kids.length === 0) return;
  const now = Date.now();
  for (const kid of kids) {
    if (marcoClearKeyCache.size >= MARCO_CLEARKEY_CACHE_MAX && !marcoClearKeyCache.has(kid)) {
      const firstKey = marcoClearKeyCache.keys().next().value;
      if (firstKey) marcoClearKeyCache.delete(firstKey);
    }
    marcoClearKeyCache.set(kid, {clearKeys: normalized, at: now});
  }
}

function getMarcoClearKeysByKid(kid: string): Record<string, string> | null {
  const norm = normalizeClearKeyKid(kid);
  if (!norm) return null;
  const hit = marcoClearKeyCache.get(norm);
  if (!hit) return null;
  if (Date.now() - hit.at > 60 * 60_000) {
    marcoClearKeyCache.delete(norm);
    return null;
  }
  return hit.clearKeys;
}

type MarcoStreamOutcome =
  | {
      ok: true;
      kind: 'hls' | 'dash';
      rawManifest: string;
      rawSignedUrl: string;
      rewrittenHls?: string;
    }
  | {ok: false};

async function resolveFromMarco(args: {
  batchId: string;
  subHex: string;
  videoId: string;
  meta: ScheduleMeta;
  live: boolean;
  liveStartSec: string;
  proxyOrigin: string;
  preferKind?: 'hls' | 'dash';
  allowAlternateKind?: boolean;
}): Promise<MarcoStreamOutcome> {
  const {batchId, subHex, videoId, meta, live, liveStartSec, proxyOrigin} = args;
  const preferKind = args.preferKind || (live ? 'hls' : 'dash');
  const allowAlternateKind = args.allowAlternateKind !== undefined ? args.allowAlternateKind : true;
  const titleParam = encodeURIComponent(meta.title || 'Lecture');
  const detailVidParam = meta.detailVideoId ? `&videoId=${encodeURIComponent(meta.detailVideoId)}` : '';
  const topicParam = meta.topicId ? `&topicId=${encodeURIComponent(meta.topicId)}` : '';

  const endpoints: Array<{path: string; referer: string; timeoutMs: number}> = live
    ? [
        {
          path: `/api/stream-url?parentId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&urlType=${encodeURIComponent(meta.urlType || 'penpencilvdo')}${detailVidParam}${topicParam}${liveStartSec ? `&start=${encodeURIComponent(liveStartSec)}` : ''}&video_name=${titleParam}`,
          referer: '/live',
          timeoutMs: 14_000,
        },
        {
          path: `/api/lecture-stream?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&title=${titleParam}${detailVidParam}`,
          referer: '/watch',
          timeoutMs: 14_000,
        },
        {
          path: `/api/lecture-stream?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&title=${titleParam}${detailVidParam}&backup=marco`,
          referer: '/watch',
          timeoutMs: 14_000,
        },
      ]
    : [
        {
          path: `/api/lecture-stream?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&title=${titleParam}${detailVidParam}`,
          referer: '/watch',
          timeoutMs: 14_000,
        },
        {
          path: `/api/lecture-stream?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&title=${titleParam}${detailVidParam}&backup=marco`,
          referer: '/watch',
          timeoutMs: 14_000,
        },
        {
          path: `/api/stream-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}${detailVidParam}${topicParam}&video_name=${titleParam}`,
          referer: '/watch',
          timeoutMs: 14_000,
        },
      ];

  const probeEndpoint = async (ep: {path: string; referer: string; timeoutMs: number}): Promise<MarcoStreamOutcome> => {
    try {
      const res = await fetchMarcoJson<{
        success?: boolean;
        data?: {
          url?: string;
          videoUrl?: string;
          hls_url?: string;
          m3u8_url?: string;
          mpd_url?: string;
          manifest_url?: string;
          signedUrl?: string;
          clearKeys?: Record<string, string>;
          video_container?: string;
        };
      }>(ep.path, ep.referer, ep.timeoutMs);

      if (!res.data?.success || !res.data.data) return {ok: false};
      const d = res.data.data;
      cacheMarcoClearKeys(d.clearKeys);

      const candidates = preferKind === 'hls'
        ? [d.hls_url, d.m3u8_url, d.videoUrl, d.url, d.manifest_url, d.mpd_url]
        : [d.mpd_url, d.manifest_url, d.url, d.videoUrl, d.hls_url, d.m3u8_url];
      const rawCandidate = String(candidates.find((c) => typeof c === 'string' && c.trim().length > 0) || '').trim();
      if (!rawCandidate) return {ok: false};

      const resolvedUrl = new URL(rawCandidate, MARCO_ORIGIN);
      const safeUrl = isAllowedExternalMediaUrl(resolvedUrl.toString());
      if (!safeUrl) return {ok: false};

      const rawSigned = String(d.signedUrl || '').trim();
      const fetchTarget = new URL(safeUrl.toString());
      if (rawSigned) {
        const extraParams = new URLSearchParams(rawSigned.replace(/^[?&]/, ''));
        extraParams.forEach((v, k) => {
          if (v && !fetchTarget.searchParams.has(k)) fetchTarget.searchParams.set(k, v);
        });
      }

      const fetchHeaders: Record<string, string> = {};
      if (fetchTarget.origin === MARCO_ORIGIN && cachedMarcoGuest?.cookieStr) {
        fetchHeaders['cookie'] = cachedMarcoGuest.cookieStr;
      }

      const probe = await fetchExternalMediaSafe(fetchTarget, {
        extraHeaders: fetchHeaders,
        timeoutMs: 8500,
        maxRetries: 1,
      });
      if (!probe.ok || !probe.response.ok) {
        if (probe.ok) await probe.response.arrayBuffer().catch(() => {});
        return {ok: false};
      }

      const bodyText = await probe.response.text().catch(() => '');
      const kind = sniffManifestKind(bodyText.slice(0, 4096));
      if (kind !== 'hls' && kind !== 'dash') return {ok: false};

      if (kind === 'hls') {
        return {
          ok: true,
          kind: 'hls',
          rawManifest: safeUrl.toString(),
          rawSignedUrl: rawSigned,
          rewrittenHls: rewriteHlsPlaylist(bodyText, probe.finalUrl.toString(), proxyOrigin, probe.finalUrl.searchParams),
        };
      }

      return {
        ok: true,
        kind: 'dash',
        rawManifest: safeUrl.toString(),
        rawSignedUrl: rawSigned,
      };
    } catch {
      return {ok: false};
    }
  };

  return await new Promise<MarcoStreamOutcome>((resolve) => {
    let pending = endpoints.length;
    let resolved = false;
    let alternateOutcome: MarcoStreamOutcome | null = null;
    const timers: Array<ReturnType<typeof setTimeout>> = [];
    const finish = (out: MarcoStreamOutcome) => {
      if (resolved) return;
      resolved = true;
      for (const t of timers) clearTimeout(t);
      resolve(out);
    };

    const launch = (ep: {path: string; referer: string; timeoutMs: number}) => {
      if (resolved) return;
      void probeEndpoint(ep).then((out) => {
        if (resolved) return;
        if (out.ok && out.kind === preferKind) {
          finish(out);
          return;
        }
        if (out.ok && allowAlternateKind && !alternateOutcome) {
          alternateOutcome = out;
        }
        pending -= 1;
        if (pending === 0) {
          finish(alternateOutcome || {ok: false});
        }
      });
    };

    endpoints.forEach((ep, idx) => {
      if (idx === 0) {
        launch(ep);
      } else {
        timers.push(setTimeout(() => launch(ep), idx * 1500));
      }
    });
  });
}

function classifyPwFailure(res: globalThis.Response, bodyText: string): 'auth' | 'throttled' | 'other' {
  if (res.status === 429 || bodyText.includes('THROTTLED')) {
    markPwChallenged(30_000);
    return 'throttled';
  }
  if (res.status === 401) return 'auth';
  if (res.status === 403) {
    if (bodyText.includes('HUMAN_CHECK_REQUIRED') || res.headers.get('x-human-check') === 'required') {
      markPwChallenged(PW_CHALLENGE_COOLDOWN_MS);
      return 'auth';
    }
    if (
      bodyText.includes('LOGIN_REQUIRED') ||
      bodyText.includes('API_KEY_REQUIRED') ||
      bodyText.includes('Access denied')
    ) {
      return 'auth';
    }
  }
  return 'other';
}

async function fetchPwWithAutoGuest(
  req: Request,
  pathWithQuery: string,
  cookies: Map<string, string>,
  extraSetCookies: string[],
  init?: {method?: string; body?: ArrayBuffer; headers?: Record<string, string>; timeoutMs?: number},
): Promise<globalThis.Response> {
  const isAuthEndpoint = pathWithQuery.startsWith('/api/auth/');
  if (!isAuthEndpoint && isPwOriginDown()) {
    return makePwUnavailableResponse();
  }
  const effectiveCookies = new Map(cookies);
  let sharedAccount = !isAuthEndpoint ? getActiveSharedAccount() : null;

  if (!isAuthEndpoint && !sharedAccount && hasSharedRefreshFallback()) {
    const refreshed = await tryRefreshSharedAccountToken(req, cookies);
    if (refreshed) sharedAccount = getActiveSharedAccount();
  }

  if (isAuthEndpoint) {
    effectiveCookies.delete('accessToken');
    effectiveCookies.delete('refreshToken');
    effectiveCookies.delete('studymeta_access');
    effectiveCookies.delete('gb_user_auth');
    if (cachedVerifySession && cachedVerifySession.expiresAt - Date.now() > 60_000) {
      if (cachedVerifySession.dv) effectiveCookies.set('dv', cachedVerifySession.dv);
      if (cachedVerifySession.verifyValue) effectiveCookies.set('deltaverse_cf_verify', cachedVerifySession.verifyValue);
    }
  } else {
    if (sharedAccount) {
      effectiveCookies.set('accessToken', sharedAccount.accessToken);
      if (sharedAccount.refreshToken) {
        effectiveCookies.set('refreshToken', sharedAccount.refreshToken);
      }
      if (sharedAccount.dv) {
        effectiveCookies.set('dv', sharedAccount.dv);
      }
      const curVerify = effectiveCookies.get('deltaverse_cf_verify');
      const sharedVerifyAlive = Boolean(
        sharedAccount.verifyValue && decodeJwtExpiryMs(sharedAccount.verifyValue, 0) > Date.now() + 60_000,
      );
      if (sharedVerifyAlive) {
        effectiveCookies.set('deltaverse_cf_verify', sharedAccount.verifyValue);
        if (sharedAccount.dv) effectiveCookies.set('dv', sharedAccount.dv);
      } else if (cachedVerifySession && cachedVerifySession.expiresAt - Date.now() > 60_000) {
        effectiveCookies.set('dv', cachedVerifySession.dv);
        effectiveCookies.set('deltaverse_cf_verify', cachedVerifySession.verifyValue);
      } else if (!curVerify || decodeJwtExpiryMs(curVerify, 0) <= Date.now() + 60_000) {
        const verify = await acquireFallbackVerifySession(req, effectiveCookies, false);
        if (verify.ok && verify.verifyCookieValue && verify.dvValue) {
          effectiveCookies.set('dv', verify.dvValue);
          effectiveCookies.set('deltaverse_cf_verify', verify.verifyCookieValue);
          if (cachedSharedAccount) {
            cachedSharedAccount.dv = verify.dvValue;
            cachedSharedAccount.verifyValue = verify.verifyCookieValue;
            saveRuntimeCache();
          }
        }
      }
    } else if (cachedVerifySession && cachedVerifySession.expiresAt - Date.now() > 60_000) {
      if (cachedVerifySession.dv) effectiveCookies.set('dv', cachedVerifySession.dv);
      const curVerify = effectiveCookies.get('deltaverse_cf_verify');
      if (!curVerify || decodeJwtExpiryMs(curVerify, 0) <= Date.now() + 30_000) {
        effectiveCookies.set('deltaverse_cf_verify', cachedVerifySession.verifyValue);
      }
    }
    if (PW_VERIFY_COOKIE && !effectiveCookies.has('deltaverse_cf_verify')) {
      effectiveCookies.set('deltaverse_cf_verify', PW_VERIFY_COOKIE);
    }
    if (PW_ACCESS_TOKEN && !effectiveCookies.has('accessToken')) {
      effectiveCookies.set('accessToken', PW_ACCESS_TOKEN);
    }
  }

  if (!isAuthEndpoint && !isPwOriginDown() && !effectiveCookies.get('accessToken') && !PW_API_KEY && Date.now() >= guestDisabledUntil) {
    const guest = await ensureGuestSession(req, effectiveCookies);
    if (guest.ok) {
      guest.cookiesToInject.forEach((v, k) => effectiveCookies.set(k, v));
      extraSetCookies.push(...guest.setCookies);
    }
  }

  if (!isAuthEndpoint && isPwOriginDown()) {
    return makePwUnavailableResponse();
  }

  const doFetch = async (cookieMap: Map<string, string>): Promise<globalThis.Response | null> => {
    let hdrs: Record<string, string>;
    if (isAuthEndpoint) {
      const cookieStr = serializeCookieMap(cookieMap);
      hdrs = {
        host: PW_HOST,
        'user-agent': getUpstreamUserAgent(req),
        accept: 'application/json, text/plain, */*',
        'content-type': req.get('content-type') || 'application/json',
        origin: PW_ORIGIN,
        referer: `${PW_ORIGIN}/auth`,
        'sec-fetch-site': 'same-origin',
        'sec-fetch-mode': 'cors',
        'sec-fetch-dest': 'empty',
      };
      if (cookieStr) {
        hdrs['cookie'] = cookieStr;
      }
    } else {
      hdrs = buildUpstreamHeaders(req, PW_ORIGIN, PW_HOST, serializeCookieMap(cookieMap));
    }
    if (PW_API_KEY && !hdrs['x-api-key']) {
      hdrs['x-api-key'] = PW_API_KEY;
    }
    if (init?.headers) {
      Object.assign(hdrs, init.headers);
    }
    try {
      const resp = await fetch(new URL(pathWithQuery, PW_ORIGIN).toString(), {
        method: init?.method || req.method.toUpperCase(),
        headers: hdrs,
        body: init?.body,
        redirect: 'manual',
        signal: AbortSignal.timeout(init?.timeoutMs ?? 25_000),
      });
      if (resp.status >= 502) {
        markPwOriginDown();
      } else {
        clearPwOriginDown();
      }
      return resp;
    } catch {
      markPwOriginDown();
      return null;
    }
  };

  let res = await doFetch(effectiveCookies);
  if (!res) {
    return makePwUnavailableResponse();
  }
  captureUpstreamSessionCookies(res, effectiveCookies, pathWithQuery.startsWith('/api/guest/create'));

  if (isAuthEndpoint && res.status >= 500 && effectiveCookies.has('deltaverse_cf_verify')) {
    const cleanCookies = new Map(effectiveCookies);
    cleanCookies.delete('deltaverse_cf_verify');
    const retryAuth = await doFetch(cleanCookies);
    if (retryAuth) res = retryAuth;
  }

  if (!isAuthEndpoint && !PW_API_KEY && (res.status === 401 || res.status === 403)) {
    const text = await res.clone().text().catch(() => '');
    const hasRealUserToken = isAuthenticatedUser(effectiveCookies) || Boolean(sharedAccount);
    if (hasRealUserToken && (text.includes('HUMAN_CHECK_REQUIRED') || res.headers.get('x-human-check') === 'required')) {
      const verify = await acquireFallbackVerifySession(req, effectiveCookies, true);
      if (verify.ok && verify.verifyCookieValue && verify.dvValue) {
        effectiveCookies.set('dv', verify.dvValue);
        effectiveCookies.set('deltaverse_cf_verify', verify.verifyCookieValue);
        if (cachedSharedAccount) {
          cachedSharedAccount.dv = verify.dvValue;
          cachedSharedAccount.verifyValue = verify.verifyCookieValue;
          saveRuntimeCache();
        }
        if (!sharedAccount) {
          if (verify.dvCookieSetHeader) extraSetCookies.push(verify.dvCookieSetHeader);
          if (verify.verifyCookieSetHeader) extraSetCookies.push(verify.verifyCookieSetHeader);
        }
        const retryRes = await doFetch(effectiveCookies);
        if (!retryRes) return makePwUnavailableResponse();
        res = retryRes;
        captureUpstreamSessionCookies(res, effectiveCookies, false);
        if (sharedAccount && res.status === 401) {
          const refreshed = await tryRefreshSharedAccountToken(req, effectiveCookies);
          if (refreshed) {
            const updatedShared = getActiveSharedAccount();
            if (updatedShared) {
              effectiveCookies.set('accessToken', updatedShared.accessToken);
              if (updatedShared.refreshToken) effectiveCookies.set('refreshToken', updatedShared.refreshToken);
              const r2 = await doFetch(effectiveCookies);
              if (!r2) return makePwUnavailableResponse();
              res = r2;
              captureUpstreamSessionCookies(res, effectiveCookies, false);
            }
          }
        }
      }
    } else if (sharedAccount && (res.status === 401 || text.includes('LOGIN_REQUIRED'))) {
      const refreshed = await tryRefreshSharedAccountToken(req, effectiveCookies);
      if (refreshed) {
        const updatedShared = getActiveSharedAccount();
        if (updatedShared) {
          effectiveCookies.set('accessToken', updatedShared.accessToken);
          if (updatedShared.refreshToken) effectiveCookies.set('refreshToken', updatedShared.refreshToken);
          const retryRes = await doFetch(effectiveCookies);
          if (!retryRes) return makePwUnavailableResponse();
          res = retryRes;
          captureUpstreamSessionCookies(res, effectiveCookies, false);
        }
      }
    } else if (!hasRealUserToken && Date.now() >= guestDisabledUntil) {
      if (text.includes('LOGIN_REQUIRED')) {
        guestDisabledUntil = Date.now() + 15 * 60_000;
        cachedGuestSession = null;
        saveRuntimeCache();
      } else if (res.status === 401 || text.includes('HUMAN_CHECK_REQUIRED') || res.headers.get('x-human-check') === 'required') {
        const refreshed = await ensureGuestSession(req, effectiveCookies, true);
        if (refreshed.ok) {
          refreshed.cookiesToInject.forEach((v, k) => effectiveCookies.set(k, v));
          extraSetCookies.push(...refreshed.setCookies);
          const retryRes = await doFetch(effectiveCookies);
          if (!retryRes) return makePwUnavailableResponse();
          res = retryRes;
        }
      }
    }
  }

  return res;
}

async function resolveScheduleMeta(
  req: Request,
  batchId: string,
  subjectId: string,
  videoId: string,
  cookies: Map<string, string>,
  extraSetCookies: string[],
): Promise<ScheduleMeta> {
  const cacheKey = `${batchId}|${videoId}`;
  const cached = scheduleMetaCache.get(cacheKey);
  if (cached && Date.now() - cached.at < 5 * 60_000) {
    return cached.meta;
  }

  let subjectHex = isHex24(subjectId) && subjectId !== videoId ? subjectId : '';
  let urlType = '';
  let startTime = '';
  let classActiveTime = '';
  let endTime = '';
  let title = '';
  let topicId = '';
  let detailVideoId = '';

  const applyScheduleJson = (json: {data?: unknown} | null) => {
    const raw = json?.data;
    const item = (Array.isArray(raw) ? raw[0] : raw) as Record<string, unknown> | undefined;
    if (!item) return false;
    const seeded = seedScheduleMetaFromItem(batchId, videoId, item, subjectHex);
    subjectHex = seeded.subjectHex || subjectHex;
    urlType = seeded.urlType;
    startTime = seeded.startTime;
    classActiveTime = seeded.classActiveTime;
    endTime = seeded.endTime;
    title = seeded.title;
    topicId = seeded.topicId;
    detailVideoId = seeded.detailVideoId;
    return true;
  };

  try {
    const schedPath = `/api/Schedule?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subjectId || videoId)}&ContentId=${encodeURIComponent(videoId)}`;
    const fetchUiSched = async () => {
      try {
        const r = await fetch(`${UI_ORIGIN}${schedPath}`, {
          headers: {'user-agent': DEFAULT_UA, origin: UI_ORIGIN, referer: `${UI_ORIGIN}/study`},
          signal: AbortSignal.timeout(4500),
        });
        if (!r.ok) return null;
        return (await r.json().catch(() => null)) as {data?: unknown} | null;
      } catch {
        return null;
      }
    };

    if (isPwOriginDown()) {
      const uiJson = await fetchUiSched();
      if (uiJson) applyScheduleJson(uiJson);
    } else {
      const pwSchedPromise = fetchPwWithAutoGuest(req, schedPath, cookies, extraSetCookies, {
        method: 'GET',
        timeoutMs: 4500,
      }).then(async (r) => (r.ok ? ((await r.json().catch(() => null)) as {data?: unknown} | null) : null));

      const schedRace = await Promise.race<'pw_done' | 'hedge'>([
        pwSchedPromise.then(() => 'pw_done' as const),
        new Promise<'hedge'>((resolve) => setTimeout(() => resolve('hedge'), 1200)),
      ]);

      if (schedRace === 'pw_done') {
        const pwJson = await pwSchedPromise;
        if (!pwJson || !applyScheduleJson(pwJson)) {
          const uiJson = await fetchUiSched();
          if (uiJson) applyScheduleJson(uiJson);
        }
      } else {
        const uiSchedPromise = fetchUiSched();
        const firstSched = await Promise.race([
          pwSchedPromise.then((j) => ({src: 'pw' as const, j})),
          uiSchedPromise.then((j) => ({src: 'ui' as const, j})),
        ]);
        if (firstSched.j && applyScheduleJson(firstSched.j)) {
          // Resolved cleanly
        } else {
          const secondJson = firstSched.src === 'pw' ? await uiSchedPromise : await pwSchedPromise;
          if (secondJson) applyScheduleJson(secondJson);
        }
      }
    }
  } catch {
    // Continue with BatchInfo fallback below if needed
  }

  if (!subjectHex && batchId) {
    try {
      const cachedSubs = batchSubjectsCache.get(batchId);
      let subs: Array<Record<string, unknown>> =
        cachedSubs && Date.now() - cachedSubs.at < 15 * 60_000 ? cachedSubs.subjects : [];
      if (subs.length === 0) {
        const biPath = `/api/BatchInfo?BatchId=${encodeURIComponent(batchId)}&Type=details`;
        type BatchInfoPayload = {
          data?: {subjects?: Array<Record<string, unknown>>};
          subjects?: Array<Record<string, unknown>>;
        };
        const fetchPwBi = async (): Promise<BatchInfoPayload | null> => {
          if (isPwOriginDown()) return null;
          const r = await fetchPwWithAutoGuest(req, biPath, cookies, extraSetCookies, {
            method: 'GET',
            timeoutMs: 4500,
          });
          return r.ok ? ((await r.json().catch(() => null)) as BatchInfoPayload | null) : null;
        };
        const fetchMarcoOrUiBi = async (): Promise<BatchInfoPayload | null> => {
          const [marcoRes, uiRes] = await Promise.allSettled([
            isMarcoOriginDown() ? Promise.resolve({status: 503, data: null}) : fetchMarcoJson<BatchInfoPayload>(biPath, '/study/batches', 3500),
            fetch(`${UI_ORIGIN}${biPath}`, {
              headers: {'user-agent': DEFAULT_UA, origin: UI_ORIGIN, referer: `${UI_ORIGIN}/study`},
              signal: AbortSignal.timeout(3500),
            }).then(async (r) => (r.ok ? ((await r.json().catch(() => null)) as BatchInfoPayload | null) : null)),
          ]);
          const marcoData = marcoRes.status === 'fulfilled' ? marcoRes.value.data : null;
          if (marcoData && (marcoData.data?.subjects?.length || marcoData.subjects?.length)) return marcoData;
          const uiData = uiRes.status === 'fulfilled' ? uiRes.value : null;
          if (uiData && (uiData.data?.subjects?.length || uiData.subjects?.length)) return uiData;
          return marcoData || uiData || null;
        };

        let bi: BatchInfoPayload | null = null;
        if (isPwOriginDown()) {
          bi = await fetchMarcoOrUiBi();
        } else {
          const pwBiPromise = fetchPwBi();
          const biRace = await Promise.race<'pw_done' | 'hedge'>([
            pwBiPromise.then(() => 'pw_done' as const),
            new Promise<'hedge'>((resolve) => setTimeout(() => resolve('hedge'), 1200)),
          ]);
          if (biRace === 'pw_done') {
            bi = await pwBiPromise;
            if (!bi || !(bi.data?.subjects?.length || bi.subjects?.length)) {
              bi = (await fetchMarcoOrUiBi()) || bi;
            }
          } else {
            const fallbackPromise = fetchMarcoOrUiBi();
            const firstBi = await Promise.race([
              pwBiPromise.then((d) => ({src: 'pw' as const, d})),
              fallbackPromise.then((d) => ({src: 'fb' as const, d})),
            ]);
            if (firstBi.d && (firstBi.d.data?.subjects?.length || firstBi.d.subjects?.length)) {
              bi = firstBi.d;
            } else {
              bi = firstBi.src === 'pw' ? await fallbackPromise : await pwBiPromise;
            }
          }
        }
        subs = bi?.data?.subjects || bi?.subjects || [];
        if (subs.length > 0) seedBatchSubjectsCache(batchId, subs);
      }
      if (subs.length > 0 && subjectId && subjectId !== videoId) {
        const matched = subs.find(
          (s) =>
            String(s.slug || '') === subjectId ||
            String(s._id || '') === subjectId ||
            String(s.subjectId || '') === subjectId ||
            String(s.batchSubjectId || '') === subjectId,
        );
        if (matched) {
          subjectHex = extractHex24(matched.batchSubjectId) || extractHex24(matched._id) || subjectHex;
        }
      }
    } catch {
      // Non-fatal
    }
  }

  const meta: ScheduleMeta = {subjectHex, urlType, startTime, classActiveTime, endTime, title, topicId, detailVideoId};
  if (subjectHex || urlType || title) {
    if (scheduleMetaCache.size > 400) scheduleMetaCache.clear();
    scheduleMetaCache.set(cacheKey, {meta, at: Date.now()});
  }
  return meta;
}

function isLiveWindow(meta: ScheduleMeta, referer: string, liveQueryFlag = ''): boolean {
  if (liveQueryFlag === '1' || referer.includes('/live')) return true;
  if (meta.urlType === 'awsVideo') return true;
  const startMs = Date.parse(meta.startTime || meta.classActiveTime || '');
  const endMs = Date.parse(meta.endTime || '');
  const now = Date.now();
  if (Number.isFinite(startMs) && startMs > 0) {
    if (now >= startMs - 15 * 60_000 && (!Number.isFinite(endMs) || endMs <= 0 || now <= endMs + 45 * 60_000)) {
      return true;
    }
  }
  return false;
}

function rewritePwStreamUrlForProxy(rawUrl: string, proxyOrigin: string): string {
  if (!rawUrl) return rawUrl;
  if (rawUrl.startsWith(PW_ORIGIN)) {
    return `${proxyOrigin}${rawUrl.slice(PW_ORIGIN.length)}`;
  }
  if (rawUrl.startsWith('/api/')) {
    return `${proxyOrigin}${rawUrl}`;
  }
  return rawUrl;
}

function forwardResponseHeaders(
  upstreamRes: globalThis.Response,
  res: Response,
  isHttps: boolean,
  proxyOrigin: string,
  upstreamOrigin: string,
  extraSetCookies: string[] = [],
  forwardUpstreamCookies = true,
  stripAuthCookies = false,
): void {
  upstreamRes.headers.forEach((value, key) => {
    const lower = key.toLowerCase();
    if (HOP_BY_HOP_RESPONSE_HEADERS.has(lower)) return;

    if (lower === 'location') {
      const rewrittenLocation = value.startsWith(upstreamOrigin)
        ? `${proxyOrigin}${value.slice(upstreamOrigin.length)}`
        : value;
      res.setHeader('location', rewrittenLocation);
      return;
    }

    if (lower === 'content-security-policy') {
      const cleaned = rewriteCspHeader(value);
      if (cleaned) res.setHeader('content-security-policy', cleaned);
      return;
    }

    res.setHeader(key, value);
  });

  const existingRaw = res.getHeader('set-cookie');
  const existingCookies = Array.isArray(existingRaw)
    ? existingRaw.map(String)
    : typeof existingRaw === 'string' && existingRaw
      ? [existingRaw]
      : [];
  const upstreamCookies = forwardUpstreamCookies
    ? stripUpstreamAuthDeletions(extractSetCookieValues(upstreamRes).map((c) => formatSetCookieForProxy(c, isHttps)))
    : [];
  const merged = dedupeSetCookies([...existingCookies, ...upstreamCookies, ...extraSetCookies]);
  const allCookies = stripAuthCookies ? stripSensitiveAuthSetCookies(merged) : merged;
  if (allCookies.length > 0) {
    res.setHeader('set-cookie', allCookies);
  }
}

async function startServer() {
  loadRuntimeCache();
  const app = express();
  app.set('trust proxy', true);

  fetchIconAsset().catch(() => {});
  ensureMarcoGuestSession().catch(() => {});
  app.use(express.raw({type: '*/*', limit: '25mb'}));

  // Auto-promote the currently logged-in owner browser session into the permanent shared server account
  app.use((req, _res, next) => {
    const cookies = parseCookieMap(req.headers.cookie || '');
    maybeCaptureSharedAccountFromRequest(cookies);
    next();
  });

  // Downloadable Cloudflare Pages deployment ZIP
  app.get('/gb-study-cloudflare-pages.zip', (_req, res) => {
    const zipPath = resolvePublicOrDistFile('gb-study-cloudflare-pages.zip');
    if (!fs.existsSync(zipPath)) {
      res.status(404).json({success: false, message: 'Cloudflare Pages ZIP package not found'});
      return;
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="gb-study-cloudflare-pages.zip"');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(200).sendFile(zipPath);
  });

  // Downloadable clean source project ZIP
  app.get('/pwgbstudy.zip', (_req, res) => {
    const zipPath = resolvePublicOrDistFile('pwgbstudy.zip');
    if (!fs.existsSync(zipPath)) {
      res.status(404).json({success: false, message: 'pwgbstudy.zip not found'});
      return;
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="pwgbstudy.zip"');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(200).sendFile(zipPath);
  });

  // Downloadable PW DOOM rebranded source project ZIP
  app.get('/pw-doom.zip', (_req, res) => {
    const zipPath = resolvePublicOrDistFile('pw-doom.zip');
    if (!fs.existsSync(zipPath)) {
      res.status(404).json({success: false, message: 'pw-doom.zip not found'});
      return;
    }
    res.setHeader('Content-Type', 'application/zip');
    res.setHeader('Content-Disposition', 'attachment; filename="pw-doom.zip"');
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(200).sendFile(zipPath);
  });

  // Brand icon
  app.get(
    [ICON_LOCAL_PATH, '/gb-icon.png', '/favicon.ico', '/logo.png', '/icon.png', '/apple-icon.png', '/apple-touch-icon.png'],
    async (_req, res) => {
      try {
        const {buffer, contentType} = await fetchIconAsset();
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'no-store, max-age=0');
        res.status(200).send(buffer);
      } catch {
        res.status(404).end();
      }
    },
  );

  // Next.js image optimizer pass-through / icon & banner intercept
  app.get('/_next/image', async (req, res, next) => {
    const imgUrl = String(req.query.url || '');
    if (
      imgUrl.includes('pw-doom-logo') ||
      imgUrl.includes('GB_STUDY_84f9063c') ||
      isUnwantedBannerOrLogoUrl(imgUrl)
    ) {
      try {
        const {buffer, contentType} = await fetchIconAsset();
        res.setHeader('Content-Type', contentType);
        res.setHeader('Cache-Control', 'public, max-age=300, must-revalidate');
        res.status(200).send(buffer);
        return;
      } catch {
        res.status(404).end();
        return;
      }
    }
    next();
  });

  // Neutralize video-security Turnstile gate cleanly
  app.get('/api/video-security/status', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(200).json({success: true, enabled: false, verified: true, siteKey: ''});
  });

  app.post('/api/video-security/verify', (_req, res) => {
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(200).json({success: true, verified: true});
  });

  // Telemetry / beacons no-op
  app.post(['/api/track-anon', '/api/origin-beacon', '/api/verify/diag', '/api/log'], (_req, res) => {
    res.status(204).end();
  });

  app.get('/api/auth/session', async (req, res) => {
    const cookies = parseCookieMap(req.headers.cookie || '');
    const extraSetCookies: string[] = [];
    const status = await ensurePermanentAuth(req, cookies, extraSetCookies, isHttpsRequest(req));
    if (extraSetCookies.length > 0) {
      res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
    }
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(200).json({
      success: true,
      authenticated: status.authenticated,
      sharedAccount: status.sharedAccount,
      isOwner: status.isOwner,
    });
  });

  app.post('/api/auth/logout', (req, res) => {
    const proxyOrigin = getProxyOrigin(req);
    const reqOrigin = req.get('origin');
    if (reqOrigin && !isSameOriginRequest(reqOrigin, proxyOrigin)) {
      res.status(403).json({success: false, message: 'Forbidden origin'});
      return;
    }
    const isHttps = isHttpsRequest(req);
    const sharedActive = hasActiveSharedAccount();
    // Never wipe the permanent server-side shared account on normal logout
    if (!sharedActive) {
      res.setHeader('set-cookie', buildClearAuthCookies(isHttps));
    }
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(200).json({success: true, sharedAccount: sharedActive});
  });

  // Main page: redirect directly to Batches unless REQUIRE_LOGIN_GATE=true is explicitly enabled
  app.get('/', async (req, res) => {
    const cookies = parseCookieMap(req.headers.cookie || '');
    const extraSetCookies: string[] = [];
    const rawRedirect = typeof req.query.redirect === 'string' ? req.query.redirect : '';
    const redirectTarget = sanitizeRedirectPath(rawRedirect);
    const status = await ensurePermanentAuth(req, cookies, extraSetCookies, isHttpsRequest(req));
    if (extraSetCookies.length > 0) {
      res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
    }
    res.setHeader('Cache-Control', 'no-store, max-age=0');
    if (REQUIRE_LOGIN_GATE && !status.authenticated) {
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.status(200).send(renderLoginGateHtml(redirectTarget));
      return;
    }
    res.redirect(302, redirectTarget);
  });

  // Optional hard login gate (enforced when REQUIRE_LOGIN_GATE=true); otherwise open seamlessly like preview
  app.use(async (req, res, next) => {
    const method = req.method.toUpperCase();
    if (isPublicGatePath(method, req.path)) {
      next();
      return;
    }
    const cookies = parseCookieMap(req.headers.cookie || '');
    const extraSetCookies: string[] = [];
    const status = await ensurePermanentAuth(req, cookies, extraSetCookies, isHttpsRequest(req));
    if (extraSetCookies.length > 0) {
      res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
    }
    if (REQUIRE_LOGIN_GATE && !status.authenticated) {
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      if (req.path.startsWith('/api/') || method !== 'GET') {
        res.status(401).json({
          success: false,
          code: 'AUTH_REQUIRED',
          message: 'Please sign in on the main page to continue.',
        });
        return;
      }
      const isRsc = req.query._rsc !== undefined || req.headers.rsc === '1';
      if (isRsc) {
        res.status(401).json({success: false, code: 'AUTH_REQUIRED', message: 'Authentication required'});
        return;
      }
      if (req.path === '/auth') {
        res.redirect(302, '/');
        return;
      }
      res.redirect(302, `/?redirect=${encodeURIComponent(req.originalUrl)}`);
      return;
    }
    if (method === 'GET' && req.path === '/auth' && status.authenticated) {
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      res.redirect(302, '/study/batches');
      return;
    }
    next();
  });

  // SSRF-guarded direct PDF viewer & download proxy (independent of UI_ORIGIN)
  app.get('/api/pdf-viewer', async (req, res) => {
    try {
      const rawUrl = String(req.query.url || '').trim();
      if (!rawUrl) {
        res.status(400).json({success: false, message: 'Missing PDF url parameter'});
        return;
      }
      const initialParsed = isAllowedExternalMediaUrl(rawUrl);
      if (!initialParsed) {
        res.status(400).json({success: false, message: 'Disallowed PDF URL'});
        return;
      }

      let currentUrl = initialParsed;
      let upstreamRes: globalThis.Response | null = null;
      for (let hop = 0; hop < 5; hop++) {
        const isPublic = await resolveAndValidatePublicHost(currentUrl.hostname);
        if (!isPublic) {
          res.status(403).json({success: false, message: 'Blocked private PDF host'});
          return;
        }
        const hdrs: Record<string, string> = {
          'user-agent': DEFAULT_UA,
          accept: 'application/pdf,*/*',
        };
        const range = req.get('range');
        if (range) hdrs['range'] = range;
        const attemptRes = await fetch(currentUrl.toString(), {
          method: 'GET',
          headers: hdrs,
          redirect: 'manual',
          signal: AbortSignal.timeout(25_000),
        });
        if (attemptRes.status >= 300 && attemptRes.status < 400) {
          const loc = attemptRes.headers.get('location');
          if (loc) {
            const nextParsed = isAllowedExternalMediaUrl(new URL(loc, currentUrl).toString());
            if (!nextParsed) {
              res.status(403).json({success: false, message: 'Disallowed PDF redirect target'});
              return;
            }
            currentUrl = nextParsed;
            continue;
          }
        }
        upstreamRes = attemptRes;
        break;
      }

      if (!upstreamRes) {
        res.status(502).json({success: false, message: 'Too many PDF redirects'});
        return;
      }
      if (!upstreamRes.ok && upstreamRes.status !== 206) {
        res.status(upstreamRes.status).json({success: false, message: `PDF fetch failed (${upstreamRes.status})`});
        return;
      }

      const rawName = String(req.query.name || 'document.pdf').replace(/[^a-zA-Z0-9._-]+/g, '_');
      const safeName = rawName.toLowerCase().endsWith('.pdf') ? rawName : `${rawName}.pdf`;
      const isDownload = String(req.query.download || '') === '1';
      const upstreamCt = (upstreamRes.headers.get('content-type') || '').toLowerCase();
      const ct = upstreamCt && !upstreamCt.includes('text/html') && !upstreamCt.includes('octet-stream')
        ? upstreamCt
        : 'application/pdf';

      res.setHeader('Content-Type', ct);
      res.setHeader('Content-Disposition', `${isDownload ? 'attachment' : 'inline'}; filename="${safeName}"`);
      res.setHeader('Cache-Control', 'public, max-age=1800');
      const acceptRanges = upstreamRes.headers.get('accept-ranges');
      if (acceptRanges) res.setHeader('Accept-Ranges', acceptRanges);
      const contentRange = upstreamRes.headers.get('content-range');
      if (contentRange) res.setHeader('Content-Range', contentRange);

      const buffer = Buffer.from(await upstreamRes.arrayBuffer());
      res.status(upstreamRes.status).send(buffer);
    } catch (err) {
      const message = err instanceof Error ? err.message : 'PDF proxy error';
      res.status(502).json({success: false, message});
    }
  });

  // HMAC-signed AES-128 key endpoint for unwrapped CloudFront HLS playlists (zero upstream hop!)
  app.get(GB_KEY_PATH, (req, res) => {
    const keyHex = String(req.query.k || '').trim().toLowerCase();
    const sig = String(req.query.sig || '').trim();
    if (!isValidAesKeyHex(keyHex) || !verifyKeyHmac(keyHex, sig)) {
      res.status(403).json({success: false, message: 'Invalid media key signature'});
      return;
    }
    const keyBuf = Buffer.from(keyHex, 'hex');
    res.setHeader('Content-Type', 'application/octet-stream');
    res.setHeader('Content-Length', '16');
    res.setHeader('Cache-Control', 'private, max-age=86400, immutable');
    res.status(200).send(keyBuf);
  });

  // HMAC-signed SSRF-guarded media proxy for HLS & DASH manifests, keys, and video segments
  app.get(GB_MEDIA_PATH, async (req, res) => {
    try {
      const encodedU = typeof req.query.u === 'string' ? req.query.u : '';
      const sig = typeof req.query.sig === 'string' ? req.query.sig : '';
      const encodedP = typeof req.query.p === 'string' ? req.query.p : '';
      const encodedA = typeof req.query.a === 'string' ? req.query.a : '';
      const psig = typeof req.query.psig === 'string' ? req.query.psig : '';
      const relFile = typeof req.query.f === 'string' ? req.query.f : '';

      let targetParsed: URL | null = null;
      const extraAuthParams = new URLSearchParams();

      if (encodedP && psig && relFile) {
        if (!verifyPrefixHmac(encodedP, encodedA, psig)) {
          res.status(403).json({success: false, message: 'Invalid media prefix signature'});
          return;
        }
        const prefixStr = Buffer.from(encodedP, 'base64url').toString('utf8');
        const prefixUrl = isAllowedExternalMediaUrl(prefixStr);
        if (!prefixUrl) {
          res.status(400).json({success: false, message: 'Disallowed media prefix URL'});
          return;
        }
        if (
          relFile.startsWith('/') ||
          relFile.includes('..') ||
          relFile.includes('@') ||
          /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(relFile)
        ) {
          res.status(400).json({success: false, message: 'Disallowed relative media path'});
          return;
        }
        try {
          const candidate = new URL(relFile, prefixUrl);
          if (candidate.origin !== prefixUrl.origin || !candidate.pathname.startsWith(prefixUrl.pathname)) {
            res.status(403).json({success: false, message: 'Media path escaped signed prefix'});
            return;
          }
          targetParsed = isAllowedExternalMediaUrl(candidate.toString());
        } catch {
          targetParsed = null;
        }
        if (targetParsed && encodedA) {
          const decodedAuth = new URLSearchParams(Buffer.from(encodedA, 'base64url').toString('utf8'));
          decodedAuth.forEach((val, k) => {
            if (val) {
              extraAuthParams.set(k, val);
              if (!targetParsed!.searchParams.has(k)) targetParsed!.searchParams.set(k, val);
            }
          });
        }
      } else {
        if (!verifyMediaHmac(encodedU, sig)) {
          res.status(403).json({success: false, message: 'Invalid media signature'});
          return;
        }
        const rawTarget = Buffer.from(encodedU, 'base64url').toString('utf8');
        targetParsed = isAllowedExternalMediaUrl(rawTarget);
      }

      if (!targetParsed) {
        res.status(400).json({success: false, message: 'Disallowed media URL'});
        return;
      }

      let inlineKeyHex = '';
      for (const [k, v] of Object.entries(req.query)) {
        if (k === 'u' || k === 'sig' || k === 'p' || k === 'a' || k === 'psig' || k === 'f') continue;
        const val = Array.isArray(v) ? String(v[0] ?? '') : typeof v === 'string' ? v : '';
        if (!val) continue;
        if (k === 'gbk') {
          // Keep CloudFront/CDN URL pure; pass AES-128 key solely to playlist rewriter
          const normKey = val.trim().toLowerCase();
          if (isValidAesKeyHex(normKey)) {
            inlineKeyHex = normKey;
            extraAuthParams.set('gbk', normKey);
          }
          continue;
        }
        extraAuthParams.set(k, val);
        if (!targetParsed.searchParams.has(k)) {
          targetParsed.searchParams.set(k, val);
        }
      }

      const proxyOrigin = getProxyOrigin(req);
      const isPlaylistReq = /\.m3u8(?:$)/i.test(targetParsed.pathname);
      const vodCacheKey = isPlaylistReq ? `${proxyOrigin}|${targetParsed.toString()}|${inlineKeyHex}` : '';

      if (vodCacheKey) {
        const cachedVod = getCachedVodHls(vodCacheKey);
        if (cachedVod) {
          res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
          res.setHeader('Cache-Control', 'private, max-age=300');
          res.status(200).send(cachedVod);
          return;
        }
      }

      const extraHeaders: Record<string, string> = {};
      const rangeHeader = req.get('range');
      if (rangeHeader) extraHeaders['range'] = rangeHeader;
      const ifRangeHeader = req.get('if-range');
      if (ifRangeHeader) extraHeaders['if-range'] = ifRangeHeader;

      const mediaResult = await fetchExternalMediaSafe(targetParsed, {
        extraHeaders,
        extraAuthParams,
        preferPwOrigin: true,
        timeoutMs: 10_000,
        maxRetries: 1,
      });

      if (!mediaResult.ok) {
        res.status(mediaResult.status).json({success: false, message: mediaResult.message});
        return;
      }

      await streamMediaResponseToExpress(
        req,
        res,
        mediaResult.response,
        mediaResult.finalUrl,
        proxyOrigin,
        extraAuthParams,
        {
          cacheControlBinary: 'private, max-age=86400, immutable',
          vodCacheKey,
        },
      );
    } catch (err) {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : 'Media proxy error';
        res.status(502).json({success: false, message});
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // Serve cached ClearKeys from Marco DASH cache, PW_ORIGIN, or UI_ORIGIN (3-way failover)
  app.get('/api/get-otp', async (req, res) => {
    const kid = typeof req.query.kid === 'string' ? req.query.kid.trim() : '';
    const cachedKeys = getMarcoClearKeysByKid(kid);
    if (cachedKeys) {
      res.setHeader('Cache-Control', 'no-store, max-age=0');
      res.status(200).json({success: true, clearKeys: cachedKeys});
      return;
    }

    const cookies = parseCookieMap(req.headers.cookie || '');
    const extraSetCookies: string[] = [];
    const qs = req.originalUrl.includes('?') ? req.originalUrl.slice(req.originalUrl.indexOf('?')) : '';

    if (!isPwOriginDown()) {
      const pwRes = await fetchPwWithAutoGuest(req, `/api/get-otp${qs}`, cookies, extraSetCookies, {
        method: 'GET',
        timeoutMs: 4500,
      });
      if (pwRes.ok) {
        const pwJson = (await pwRes.json().catch(() => null)) as {clearKeys?: Record<string, string>} | null;
        if (pwJson?.clearKeys && Object.keys(pwJson.clearKeys).length > 0) {
          cacheMarcoClearKeys(pwJson.clearKeys);
          if (extraSetCookies.length > 0) res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
          res.setHeader('Cache-Control', 'no-store, max-age=0');
          res.status(200).json(pwJson);
          return;
        }
      }
    }

    if (kid) {
      try {
        const uiRes = await fetch(`${UI_ORIGIN}/api/get-otp?kid=${encodeURIComponent(kid)}`, {
          headers: {'user-agent': DEFAULT_UA, accept: 'application/json, */*', origin: UI_ORIGIN, referer: `${UI_ORIGIN}/watch`},
          signal: AbortSignal.timeout(4500),
        });
        if (uiRes.ok) {
          const uiJson = (await uiRes.json().catch(() => null)) as {clearKeys?: Record<string, string>; cache?: string} | null;
          if (uiJson?.clearKeys && Object.keys(uiJson.clearKeys).length > 0) {
            cacheMarcoClearKeys(uiJson.clearKeys);
            res.setHeader('Cache-Control', 'no-store, max-age=0');
            res.status(200).json({success: true, clearKeys: uiJson.clearKeys, ...(uiJson.cache ? {cache: uiJson.cache} : {})});
            return;
          }
        }
      } catch {
        // Non-fatal UI OTP fallback failure
      }
    }

    res.setHeader('Cache-Control', 'no-store, max-age=0');
    res.status(503).json({success: false, message: 'ClearKey license temporarily unavailable'});
  });

  const resolveScheduleMetaFast = async (
    req: Request,
    batchId: string,
    subjectId: string,
    videoId: string,
    cookies: Map<string, string>,
    extraSetCookies: string[],
  ): Promise<ScheduleMeta> => {
    const cached = scheduleMetaCache.get(`${batchId}|${videoId}`);
    if (cached && Date.now() - cached.at < 15 * 60_000) {
      return cached.meta;
    }
    const lookupPromise = resolveScheduleMeta(req, batchId, subjectId, videoId, cookies, extraSetCookies);
    if (isHex24(subjectId) && subjectId !== videoId) {
      // Never block lecture playback on slow UI_ORIGIN /api/Schedule calls when subjectId is already a 24-hex ID
      const fastFallback: ScheduleMeta = {
        subjectHex: subjectId,
        urlType: '',
        startTime: '',
        classActiveTime: '',
        endTime: '',
        title: '',
        topicId: '',
        detailVideoId: '',
      };
      return Promise.race([
        lookupPromise.catch(() => fastFallback),
        new Promise<ScheduleMeta>((resolve) => setTimeout(() => resolve(fastFallback), 250)),
      ]);
    }
    return lookupPromise;
  };

  // Smart HLS stream endpoint for BOTH Live & Recorded classes (instant t=0 parallel race across DeltaVerse, Marco & UI_ORIGIN)
  app.get('/api/stream/:videoId/index.m3u8', async (req, res) => {
    try {
      const videoId = String(req.params.videoId || '').trim();
      const batchId = String(req.query.batchId || req.query.batch_id || req.query.BatchId || '').trim();
      const subjectId = String(req.query.subjectId || req.query.subject_id || req.query.SubjectId || '').trim();
      if (!videoId || !batchId) {
        res.status(400).json({success: false, message: 'Missing batchId or videoId'});
        return;
      }

      const proxyOrigin = getProxyOrigin(req);
      const isHttps = isHttpsRequest(req);
      const cookies = parseCookieMap(req.headers.cookie || '');
      const extraSetCookies: string[] = [];

      const meta = await resolveScheduleMetaFast(req, batchId, subjectId, videoId, cookies, extraSetCookies);
      const subHex = meta.subjectHex || (isHex24(subjectId) && subjectId !== videoId ? subjectId : '');
      const marcoSub = subHex || subjectId || videoId;

      const live = isLiveWindow(meta, req.get('referer') || '', String(req.query.live || ''));
      const effectiveStartTime = meta.startTime || meta.classActiveTime;
      const startTimeParam = effectiveStartTime ? `&startTime=${encodeURIComponent(effectiveStartTime)}` : '';
      const endTimeParam = meta.endTime ? `&endTime=${encodeURIComponent(meta.endTime)}` : '';
      const liveStartSec = live ? computeLiveStartEpochSec(meta.startTime, meta.classActiveTime) : '';

      const videoCacheKey = `${batchId}|${subHex || marcoSub}|${videoId}|${live ? '1' : '0'}`;
      const cachedHls = getCachedResolvedVideo(`${proxyOrigin}|${videoCacheKey}|hls_body`, live ? 10_000 : 90_000);
      if (cachedHls && cachedHls.kind === 'hls' && cachedHls.url) {
        if (extraSetCookies.length > 0) {
          res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
        }
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, max-age=0');
        res.status(200).send(cachedHls.url);
        return;
      }

      const queries = !subHex
        ? []
        : live
          ? [
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&Type=awsVideo&live_probe=1${startTimeParam}${endTimeParam}`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&live=1${startTimeParam}${endTimeParam}`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}`,
              `/api/get-video-url?browser=1&marco=1&batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&live=1${startTimeParam}${endTimeParam}`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&provider=vidcloud&live=1${startTimeParam}${endTimeParam}`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&provider=samfygros&live=1${startTimeParam}${endTimeParam}`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&provider=vidcloud`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&provider=samfygros`,
            ]
          : [
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&provider=vidcloud`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&provider=samfygros`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&provider=aryavidya`,
            ];

      let lastPwAuthRequired = false;
      let lastPwThrottled = false;

      type StreamProbeOutcome =
        | {outcome: 'hls'; rewrittenPlaylist: string}
        | {outcome: 'dash_fallback'}
        | {outcome: 'miss'};

      const probeStreamQuery = async (qs: string, timeoutOverrideMs?: number, maxAttemptsOverride?: number): Promise<StreamProbeOutcome> => {
        try {
          const isPrimaryQuery = !qs.includes('provider=') && !qs.includes('marco=1');
          const maxAttempts = maxAttemptsOverride ?? (isPrimaryQuery ? 2 : 1);
          const reqTimeout = timeoutOverrideMs ?? 10_000;
          let r: globalThis.Response | null = null;
          let errText = '';
          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            r = await fetchPwWithAutoGuest(req, qs, cookies, extraSetCookies, {
              method: 'GET',
              timeoutMs: reqTimeout,
            });
            if (r.ok) break;
            errText = await r.text().catch(() => '');
            const isTransientResolver =
              r.status === 500 &&
              (errText.includes('VIDEO_RESOLVER_ERROR') || errText.includes('Video resolver failed'));
            if (!isTransientResolver || attempt + 1 >= maxAttempts) break;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          if (!r || !r.ok) {
            const kind = r ? classifyPwFailure(r, errText) : 'other';
            if (kind === 'auth') lastPwAuthRequired = true;
            if (kind === 'throttled') lastPwThrottled = true;
            return {outcome: 'miss'};
          }
          const j = (await r.json().catch(() => null)) as {
            success?: boolean;
            data?: {
              manifest_url?: string;
              m3u8_url?: string;
              hls_url?: string;
              url?: string;
              signedUrl?: string;
              video_container?: string;
            };
          } | null;
          if (!j?.success || !j.data) return {outcome: 'miss'};
          clearPwChallenged();

          const candidate = String(j.data.hls_url || j.data.m3u8_url || j.data.manifest_url || j.data.url || '').trim();
          if (!candidate) return {outcome: 'miss'};
          const rawSigned = String(j.data.signedUrl || '').trim();

          const parsedCandidate = new URL(candidate, PW_ORIGIN);
          if (rawSigned) {
            const extraParams = new URLSearchParams(rawSigned.replace(/^[?&]/, ''));
            extraParams.forEach((v, k) => {
              if (v && !parsedCandidate.searchParams.has(k)) parsedCandidate.searchParams.set(k, v);
            });
          }

          const looksDash =
            (!j.data.hls_url && !j.data.m3u8_url) &&
            (/\.mpd(?:[?#]|$)/i.test(candidate) || String(j.data.video_container || '').toUpperCase() === 'DASH');

          if (looksDash) {
            if (!live) {
              const safeDash = isAllowedExternalMediaUrl(parsedCandidate.toString());
              if (safeDash && parsedCandidate.origin !== PW_ORIGIN) {
                const probe = await fetchExternalMediaSafe(safeDash, {preferPwOrigin: true, timeoutMs: 4000, maxRetries: 1});
                if (probe.ok && probe.response.ok) {
                  const head = await probe.response.text().catch(() => '');
                  if (sniffManifestKind(head.slice(0, 4096)) === 'dash') {
                    setCachedResolvedVideo(videoCacheKey, {
                      url: rewritePwStreamUrlForProxy(candidate, proxyOrigin),
                      signedUrl: rawSigned,
                      kind: 'dash',
                      at: Date.now(),
                    });
                    return {outcome: 'dash_fallback'};
                  }
                } else if (probe.ok) {
                  await probe.response.arrayBuffer().catch(() => {});
                }
              }
            }
            return {outcome: 'miss'};
          }

          let effectiveCandidateUrl = parsedCandidate;
          let playlistRes: globalThis.Response | null = null;
          let playlistText = '';

          if (parsedCandidate.origin === PW_ORIGIN || parsedCandidate.hostname === PW_HOST) {
            playlistRes = await fetchPwWithAutoGuest(
              req,
              `${parsedCandidate.pathname}${parsedCandidate.search}`,
              cookies,
              extraSetCookies,
              {method: 'GET', timeoutMs: 4500},
            );
            if (playlistRes.ok) playlistText = await playlistRes.text();
          } else {
            const safeUrl = isAllowedExternalMediaUrl(parsedCandidate.toString());
            if (!safeUrl) return {outcome: 'miss'};

            if (live && liveStartSec && !safeUrl.searchParams.has('start')) {
              const dvrUrl = new URL(safeUrl.toString());
              dvrUrl.searchParams.set('start', liveStartSec);
              try {
                const dvrFetch = await fetchExternalMediaSafe(dvrUrl, {preferPwOrigin: true, timeoutMs: 4000, maxRetries: 0});
                if (dvrFetch.ok && dvrFetch.response.ok) {
                  const dvrTxt = await dvrFetch.response.text();
                  if (dvrTxt.trimStart().startsWith('#EXTM3U')) {
                    playlistRes = dvrFetch.response;
                    playlistText = dvrTxt;
                    effectiveCandidateUrl = dvrFetch.finalUrl;
                  }
                }
              } catch {
                // Fall back to plain manifest below
              }
            }

            if (!playlistText) {
              const mediaFetch = await fetchExternalMediaSafe(safeUrl, {preferPwOrigin: true, timeoutMs: 4500, maxRetries: 1});
              if (mediaFetch.ok && mediaFetch.response.ok) {
                playlistRes = mediaFetch.response;
                effectiveCandidateUrl = mediaFetch.finalUrl;
                playlistText = await playlistRes.text();
              } else if (mediaFetch.ok) {
                await mediaFetch.response.arrayBuffer().catch(() => {});
              }
            }
          }

          if (!playlistRes || !playlistRes.ok) return {outcome: 'miss'};
          const kind = sniffManifestKind(playlistText.slice(0, 4096));
          if (kind === 'dash' && !live) {
            setCachedResolvedVideo(videoCacheKey, {
              url: rewritePwStreamUrlForProxy(candidate, proxyOrigin),
              signedUrl: rawSigned,
              kind: 'dash',
              at: Date.now(),
            });
            return {outcome: 'dash_fallback'};
          }
          if (kind !== 'hls') return {outcome: 'miss'};

          return {
            outcome: 'hls',
            rewrittenPlaylist: rewriteHlsPlaylist(
              playlistText,
              effectiveCandidateUrl.toString(),
              proxyOrigin,
              effectiveCandidateUrl.searchParams,
            ),
          };
        } catch {
          return {outcome: 'miss'};
        }
      };

      const sendHlsPlaylist = (rewrittenPlaylist: string) => {
        setCachedResolvedVideo(`${proxyOrigin}|${videoCacheKey}|hls_body`, {
          url: rewrittenPlaylist,
          signedUrl: '',
          kind: 'hls',
          at: Date.now(),
        });
        if (extraSetCookies.length > 0) {
          res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
        }
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, max-age=0');
        res.status(200).send(rewrittenPlaylist);
      };

      const handleMarcoOutcome = (marco: MarcoStreamOutcome): boolean => {
        if (!marco.ok) return false;
        if (marco.kind === 'hls' && marco.rewrittenHls) {
          sendHlsPlaylist(marco.rewrittenHls);
          return true;
        }
        if (marco.kind === 'dash' && !live) {
          setCachedResolvedVideo(videoCacheKey, {
            url: marco.rawManifest,
            signedUrl: marco.rawSignedUrl,
            kind: 'dash',
            at: Date.now(),
          });
          if (extraSetCookies.length > 0) {
            res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
          }
          res.status(404).json({success: false, message: 'HLS stream unavailable; fallback to DASH'});
          return true;
        }
        return false;
      };

      const fetchUiStreamFallback = async (): Promise<StreamProbeOutcome> => {
        try {
          const uiCookies = new Map(cookies);
          mergeCookieString(uiCookies, UI_VIDEO_COOKIE, true);
          if (!uiCookies.get('studymeta_access')) {
            const uiToken = await Promise.race([
              ensureUiAccessCookie(getUpstreamUserAgent(req)),
              new Promise<string>((resolve) => setTimeout(() => resolve(''), 300)),
            ]);
            if (uiToken) uiCookies.set('studymeta_access', uiToken);
          }
          const uiStreamUrl = new URL(
            `/api/stream/${encodeURIComponent(videoId)}/index.m3u8?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex || subjectId)}${live ? '&live=1' : ''}`,
            UI_ORIGIN,
          );
          const uiRes = await fetch(uiStreamUrl.toString(), {
            headers: buildUpstreamHeaders(req, UI_ORIGIN, UI_HOST, serializeCookieMap(uiCookies)),
            signal: AbortSignal.timeout(9500),
          });
          if (uiRes.ok) {
            const uiText = await uiRes.text();
            if (uiText.trimStart().startsWith('#EXTM3U')) {
              return {
                outcome: 'hls',
                rewrittenPlaylist: rewriteHlsPlaylist(uiText, uiStreamUrl.toString(), proxyOrigin, uiStreamUrl.searchParams),
              };
            }
          }
        } catch {
          // Non-fatal UI fallback failure
        }
        return {outcome: 'miss'};
      };

      // Step 1: Launch ALL healthy origins in parallel from t = 0 so the fastest valid HLS stream wins immediately!
      void handleMarcoOutcome;
      const racers: Array<Promise<{src: 'delta' | 'marco' | 'ui'; hls?: string; dash?: boolean}>> = [];
      if (!isPwOriginDown() && !isPwChallenged() && queries.length > 0) {
        racers.push(
          probeStreamQuery(queries[0], 4500, 1).then((out) => ({
            src: 'delta' as const,
            hls: out.outcome === 'hls' ? out.rewrittenPlaylist : undefined,
            dash: out.outcome === 'dash_fallback',
          })),
        );
      }
      // Always attempt Marco on explicit user video playback requests (never silently drop a lecture due to an API cooldown)
      if (true) {
        racers.push(
          resolveFromMarco({
            batchId,
            subHex: marcoSub,
            videoId,
            meta,
            live,
            liveStartSec,
            proxyOrigin,
            preferKind: 'hls',
            allowAlternateKind: true,
          }).then((m) => {
            if (m.ok && m.kind === 'hls' && m.rewrittenHls) {
              return {src: 'marco' as const, hls: m.rewrittenHls};
            }
            if (m.ok && m.kind === 'dash' && !live) {
              setCachedResolvedVideo(videoCacheKey, {
                url: m.rawManifest,
                signedUrl: m.rawSignedUrl,
                kind: 'dash',
                at: Date.now(),
              });
              return {src: 'marco' as const, dash: true};
            }
            return {src: 'marco' as const};
          }),
        );
      }
      racers.push(
        fetchUiStreamFallback().then((out) => ({
          src: 'ui' as const,
          hls: out.outcome === 'hls' ? out.rewrittenPlaylist : undefined,
          dash: out.outcome === 'dash_fallback',
        })),
      );

      let dashSeen = false;
      const raceWinner = await new Promise<{hls?: string} | null>((resolve) => {
        let pending = racers.length;
        let settled = false;
        if (pending === 0) {
          resolve(null);
          return;
        }
        for (const p of racers) {
          void p.then(
            (resItem) => {
              if (settled) return;
              if (resItem.hls) {
                settled = true;
                resolve({hls: resItem.hls});
                return;
              }
              if (resItem.dash) dashSeen = true;
              pending -= 1;
              if (pending === 0) {
                settled = true;
                resolve(null);
              }
            },
            () => {
              if (settled) return;
              pending -= 1;
              if (pending === 0) {
                settled = true;
                resolve(null);
              }
            },
          );
        }
      });

      if (raceWinner?.hls) {
        sendHlsPlaylist(raceWinner.hls);
        return;
      }

      // Step 2: Only try secondary DeltaVerse backup providers if every t=0 racer missed and DeltaVerse isn't challenged/down
      const rest = !isPwOriginDown() && !isPwChallenged() && !lastPwAuthRequired && !lastPwThrottled ? queries.slice(1) : [];
      if (!dashSeen && rest.length > 0) {
        const step2Winner = await new Promise<StreamProbeOutcome>((resolve) => {
          let pending = rest.length;
          let settled = false;
          let localDash = false;
          for (const q of rest) {
            void probeStreamQuery(q, 4000, 1).then((out) => {
              if (settled) return;
              if (out.outcome === 'hls') {
                settled = true;
                resolve(out);
                return;
              }
              if (out.outcome === 'dash_fallback') localDash = true;
              pending -= 1;
              if (pending === 0) {
                settled = true;
                resolve(localDash ? {outcome: 'dash_fallback'} : {outcome: 'miss'});
              }
            });
          }
        });
        if (step2Winner.outcome === 'hls') {
          sendHlsPlaylist(step2Winner.rewrittenPlaylist);
          return;
        }
        if (step2Winner.outcome === 'dash_fallback') dashSeen = true;
      }

      if (dashSeen) {
        if (extraSetCookies.length > 0) {
          res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
        }
        res.status(404).json({success: false, message: 'HLS stream unavailable; fallback to DASH'});
        return;
      }

      if (extraSetCookies.length > 0) {
        res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
      }
      void isHttps;
      if (lastPwAuthRequired) {
        res.status(401).json({
          success: false,
          code: 'PW_AUTH_REQUIRED',
          message: 'Upstream requires PW sign-in (OTP) or API key to play lectures. Click "Sign in (PW OTP)" below.',
        });
        return;
      }
      if (lastPwThrottled) {
        res.status(429).json({
          success: false,
          code: 'PW_THROTTLED',
          message: 'Upstream verification is temporarily rate-limited. Click "Sign in (PW OTP)" or try again shortly.',
        });
        return;
      }
      res.status(404).json({success: false, message: 'HLS stream unavailable; fallback to DASH'});
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Stream resolution failed';
      res.status(502).json({success: false, message});
    }
  });

  // Fallback video-url endpoint (DeltaVerse primary + 1.6s Marco failover for ClearKey DASH & Live)
  app.get('/api/video-url', async (req, res) => {
    try {
      const batchId = String(req.query.batch_id || req.query.batchId || req.query.BatchId || '').trim();
      const subjectId = String(req.query.subject_id || req.query.subjectId || req.query.SubjectId || '').trim();
      const videoId = String(req.query.video_id || req.query.childId || req.query.ChildId || '').trim();
      if (!batchId || !videoId) {
        res.status(400).json({success: false, message: 'Missing batch_id or video_id'});
        return;
      }

      const proxyOrigin = getProxyOrigin(req);
      const cookies = parseCookieMap(req.headers.cookie || '');
      const extraSetCookies: string[] = [];

      const meta = await resolveScheduleMetaFast(req, batchId, subjectId, videoId, cookies, extraSetCookies);
      const subHex = meta.subjectHex || (isHex24(subjectId) && subjectId !== videoId ? subjectId : '');
      const marcoSub = subHex || subjectId || videoId;

      const live = isLiveWindow(meta, req.get('referer') || '', String(req.query.live || ''));
      const effectiveStartTime = meta.startTime || meta.classActiveTime;
      const startTimeParam = effectiveStartTime ? `&startTime=${encodeURIComponent(effectiveStartTime)}` : '';
      const endTimeParam = meta.endTime ? `&endTime=${encodeURIComponent(meta.endTime)}` : '';
      const liveStartSec = live ? computeLiveStartEpochSec(meta.startTime, meta.classActiveTime) : '';
      const videoCacheKey = `${batchId}|${subHex || marcoSub}|${videoId}|${live ? '1' : '0'}`;

      const formatAndSendVideoUrl = (rawManifest: string, rawSignedUrl: string, kind: 'dash' | 'hls') => {
        let outUrl = rawManifest.startsWith(UI_ORIGIN)
          ? rawManifest.slice(UI_ORIGIN.length) || '/'
          : rewritePwStreamUrlForProxy(rawManifest, '');
        let outSignedUrl = rawSignedUrl;

        // Proxy external HLS playlists and Marco manifests through root-relative signed GB_MEDIA_PATH
        const parsedExternal = isAllowedExternalMediaUrl(rawManifest);
        const isMarcoExternal = Boolean(
          parsedExternal && (parsedExternal.hostname.toLowerCase() === MARCO_HOST || parsedExternal.hostname.toLowerCase().endsWith('.pwmarco.xyz')),
        );
        if (kind === 'hls' || isMarcoExternal || (live && /\.m3u8(?:[?#]|$)/i.test(rawManifest))) {
          if (
            parsedExternal &&
            parsedExternal.origin !== UI_ORIGIN &&
            parsedExternal.origin !== PW_ORIGIN &&
            parsedExternal.origin !== proxyOrigin
          ) {
            if (outSignedUrl) {
              const extraParams = new URLSearchParams(outSignedUrl.replace(/^[?&]/, ''));
              extraParams.forEach((v, k) => {
                if (v && !parsedExternal.searchParams.has(k)) parsedExternal.searchParams.set(k, v);
              });
              outSignedUrl = '';
            }
            if (live && liveStartSec && !parsedExternal.searchParams.has('start')) {
              parsedExternal.searchParams.set('start', liveStartSec);
            }
            outUrl = signMediaProxyUrl(parsedExternal.toString(), '');
          }
        }

        if (extraSetCookies.length > 0) {
          res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
        }
        res.setHeader('Cache-Control', 'no-store, max-age=0');
        res.status(200).json({
          success: true,
          data: {
            url: outUrl,
            signedUrl: outSignedUrl,
            session: {
              signatureExpireAt: outSignedUrl ? Date.now() + 25 * 60_000 : 0,
            },
          },
        });
      };

      const cachedHit = getCachedResolvedVideo(videoCacheKey);
      if (cachedHit && (live || cachedHit.kind === 'dash')) {
        formatAndSendVideoUrl(cachedHit.url, cachedHit.signedUrl, cachedHit.kind);
        return;
      }

      const queries = !subHex
        ? []
        : live
          ? [
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&Type=awsVideo&live_probe=1${startTimeParam}${endTimeParam}`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&live=1${startTimeParam}${endTimeParam}`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}`,
              `/api/get-video-url?browser=1&marco=1&batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&live=1${startTimeParam}${endTimeParam}`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&provider=vidcloud&live=1${startTimeParam}${endTimeParam}`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&provider=samfygros&live=1${startTimeParam}${endTimeParam}`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&provider=vidcloud`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&provider=samfygros`,
            ]
          : [
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&Type=penpencilvdo`,
              `/api/get-video-url?browser=1&marco=1&batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}`,
              `/api/get-video-url?browser=1&marco=1&batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&Type=penpencilvdo`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&provider=vidcloud`,
              `/api/get-video-url?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex)}&childId=${encodeURIComponent(videoId)}&provider=samfygros`,
            ];

      const validateManifestCandidate = async (
        rawManifest: string,
        rawSignedUrl: string,
      ): Promise<'dash' | 'hls' | null> => {
        try {
          const parsed = new URL(rawManifest, PW_ORIGIN);
          if (rawSignedUrl) {
            const extraParams = new URLSearchParams(rawSignedUrl.replace(/^[?&]/, ''));
            extraParams.forEach((v, k) => {
              if (v && !parsed.searchParams.has(k)) parsed.searchParams.set(k, v);
            });
          }
          if (parsed.origin === PW_ORIGIN || parsed.hostname === PW_HOST) {
            const probeRes = await fetchPwWithAutoGuest(
              req,
              `${parsed.pathname}${parsed.search}`,
              cookies,
              extraSetCookies,
              {method: 'GET', timeoutMs: 4500},
            );
            if (!probeRes.ok) return null;
            const head = (await probeRes.text()).slice(0, 4096);
            const k = sniffManifestKind(head);
            return k === 'binary' ? null : k;
          }
          const safe = isAllowedExternalMediaUrl(parsed.toString());
          if (!safe) return null;
          const probe = await fetchExternalMediaSafe(safe, {preferPwOrigin: true, timeoutMs: 4500, maxRetries: 1});
          if (!probe.ok || !probe.response.ok) {
            if (probe.ok) await probe.response.arrayBuffer().catch(() => {});
            return null;
          }
          const head = (await probe.response.text()).slice(0, 4096);
          const k = sniffManifestKind(head);
          return k === 'binary' ? null : k;
        } catch {
          return null;
        }
      };

      let lastPwAuthRequired = false;
      let lastPwThrottled = false;
      let fallbackCandidate: {url: string; signedUrl: string; kind: 'dash' | 'hls'} | null = null;

      type VideoUrlCandidate = {url: string; signedUrl: string; kind: 'dash' | 'hls'} | null;

      const probeVideoUrlQuery = async (qs: string, timeoutMs = 4000, maxAttempts = 1): Promise<VideoUrlCandidate> => {
        try {
          let r: globalThis.Response | null = null;
          let errText = '';
          for (let attempt = 0; attempt < maxAttempts; attempt++) {
            r = await fetchPwWithAutoGuest(req, qs, cookies, extraSetCookies, {
              method: 'GET',
              timeoutMs,
            });
            if (r.ok) break;
            errText = await r.text().catch(() => '');
            const isTransientResolver =
              r.status === 500 &&
              (errText.includes('VIDEO_RESOLVER_ERROR') || errText.includes('Video resolver failed'));
            if (!isTransientResolver || attempt + 1 >= maxAttempts) break;
            await new Promise((resolve) => setTimeout(resolve, 200));
          }
          if (!r || !r.ok) {
            const kind = r ? classifyPwFailure(r, errText) : 'other';
            if (kind === 'auth') lastPwAuthRequired = true;
            if (kind === 'throttled') lastPwThrottled = true;
            return null;
          }
          const j = (await r.json().catch(() => null)) as {
            success?: boolean;
            data?: {manifest_url?: string; hls_url?: string; m3u8_url?: string; url?: string; signedUrl?: string};
          } | null;
          if (!j?.success || !j.data) return null;
          clearPwChallenged();
          const rawManifest = live
            ? String(j.data.hls_url || j.data.m3u8_url || j.data.manifest_url || j.data.url || '').trim()
            : String(j.data.manifest_url || j.data.url || j.data.hls_url || j.data.m3u8_url || '').trim();
          if (!rawManifest) return null;
          const rawSigned = String(j.data.signedUrl || '').trim();
          const manifestKind = await validateManifestCandidate(rawManifest, rawSigned);
          if (!manifestKind) return null;
          return {url: rawManifest, signedUrl: rawSigned, kind: manifestKind};
        } catch {
          return null;
        }
      };

      const requiredKind: 'dash' | null = live ? null : 'dash';

      const acceptVideoUrlCandidate = (cand: VideoUrlCandidate): boolean => {
        if (!cand) return false;
        if (requiredKind && cand.kind !== requiredKind) return false;
        setCachedResolvedVideo(videoCacheKey, {
          url: cand.url,
          signedUrl: cand.signedUrl,
          kind: cand.kind,
          at: Date.now(),
        });
        formatAndSendVideoUrl(cand.url, cand.signedUrl, cand.kind);
        return true;
      };

      const marcoAsVideoUrl = async (): Promise<VideoUrlCandidate> => {
        if (isMarcoOriginDown()) return null;
        const m = await resolveFromMarco({
          batchId,
          subHex: marcoSub,
          videoId,
          meta,
          live,
          liveStartSec,
          proxyOrigin,
          preferKind: live ? 'hls' : 'dash',
          allowAlternateKind: live,
        });
        if (!m.ok) return null;
        if (requiredKind && m.kind !== requiredKind) return null;
        return {url: m.rawManifest, signedUrl: m.rawSignedUrl, kind: m.kind};
      };

      const loadUiCookies = async (): Promise<Map<string, string>> => {
        const uiCookies = new Map(cookies);
        mergeCookieString(uiCookies, UI_VIDEO_COOKIE, true);
        if (!uiCookies.get('studymeta_access')) {
          const uiToken = await Promise.race([
            ensureUiAccessCookie(getUpstreamUserAgent(req)),
            new Promise<string>((resolve) => setTimeout(() => resolve(''), 600)),
          ]);
          if (uiToken) uiCookies.set('studymeta_access', uiToken);
        }
        return uiCookies;
      };

      const fetchUiDashFallback = async (): Promise<VideoUrlCandidate> => {
        try {
          const uiCookies = await loadUiCookies();
          const uiVideoUrl = new URL(
            `/api/video-url?video_id=${encodeURIComponent(videoId)}&batch_id=${encodeURIComponent(batchId)}&subject_id=${encodeURIComponent(subHex || subjectId)}`,
            UI_ORIGIN,
          );
          const uiRes = await fetch(uiVideoUrl.toString(), {
            headers: buildUpstreamHeaders(req, UI_ORIGIN, UI_HOST, serializeCookieMap(uiCookies)),
            signal: AbortSignal.timeout(3000),
          });
          if (uiRes.ok) {
            const uj = (await uiRes.json().catch(() => null)) as {
              success?: boolean;
              data?: {manifest_url?: string; url?: string; signedUrl?: string};
            } | null;
            const rawManifest = String(uj?.data?.manifest_url || uj?.data?.url || '').trim();
            if (uj?.success && rawManifest) {
              const rawSigned = String(uj.data?.signedUrl || '').trim();
              const verifiedKind = await validateManifestCandidate(rawManifest, rawSigned);
              if (verifiedKind && (!requiredKind || verifiedKind === requiredKind)) {
                return {url: rawManifest, signedUrl: rawSigned, kind: verifiedKind};
              }
            }
          }
        } catch {
          // Non-fatal UI /api/video-url failure
        }
        return null;
      };

      const fetchUiHlsFallback = async (): Promise<VideoUrlCandidate> => {
        try {
          const uiCookies = await loadUiCookies();
          const uiStreamUrl = new URL(
            `/api/stream/${encodeURIComponent(videoId)}/index.m3u8?batchId=${encodeURIComponent(batchId)}&subjectId=${encodeURIComponent(subHex || subjectId)}${live ? '&live=1' : ''}`,
            UI_ORIGIN,
          );
          const streamRes = await fetch(uiStreamUrl.toString(), {
            headers: buildUpstreamHeaders(req, UI_ORIGIN, UI_HOST, serializeCookieMap(uiCookies)),
            signal: AbortSignal.timeout(5500),
          });
          if (streamRes.ok) {
            const streamText = await streamRes.text();
            if (streamText.trimStart().startsWith('#EXTM3U')) {
              const rewritten = rewriteHlsPlaylist(streamText, uiStreamUrl.toString(), proxyOrigin, uiStreamUrl.searchParams);
              setCachedResolvedVideo(`${proxyOrigin}|${videoCacheKey}|hls_body`, {
                url: rewritten,
                signedUrl: '',
                kind: 'hls',
                at: Date.now(),
              });
              return {url: uiStreamUrl.toString(), signedUrl: '', kind: 'hls'};
            }
          }
        } catch {
          // Non-fatal UI stream fallback failure
        }
        return null;
      };

      // Step 1: Race ALL healthy origins (including UI DASH & UI HLS separately) in parallel from t = 0
      const videoRacers: Array<Promise<VideoUrlCandidate>> = [];
      if (!isPwOriginDown() && !isPwChallenged() && queries.length > 0) {
        videoRacers.push(
          probeVideoUrlQuery(queries[0], 3500, 1).then((cand) =>
            cand && requiredKind && cand.kind !== requiredKind ? null : cand,
          ),
        );
      }
      if (!isMarcoOriginDown()) {
        videoRacers.push(marcoAsVideoUrl());
      }
      videoRacers.push(fetchUiDashFallback());
      videoRacers.push(
        fetchUiHlsFallback().then((cand) => {
          if (!cand) return null;
          if (!requiredKind || cand.kind === requiredKind) return cand;
          if (!fallbackCandidate) fallbackCandidate = cand;
          return null;
        }),
      );

      const firstValid = await new Promise<VideoUrlCandidate>((resolve) => {
        let pending = videoRacers.length;
        let settled = false;
        if (pending === 0) {
          resolve(null);
          return;
        }
        for (const p of videoRacers) {
          void p.then(
            (cand) => {
              if (settled) return;
              if (cand) {
                settled = true;
                resolve(cand);
                return;
              }
              pending -= 1;
              if (pending === 0) {
                settled = true;
                resolve(null);
              }
            },
            () => {
              if (settled) return;
              pending -= 1;
              if (pending === 0) {
                settled = true;
                resolve(null);
              }
            },
          );
        }
      });

      if (acceptVideoUrlCandidate(firstValid)) return;

      // Step 2: Only try remaining DeltaVerse backup providers if all t=0 racers missed and DeltaVerse isn't challenged/down
      const preferredKind = live ? 'hls' : 'dash';
      const rest = !isPwOriginDown() && !isPwChallenged() && !lastPwAuthRequired && !lastPwThrottled ? queries.slice(1) : [];
      if (rest.length > 0) {
        const step2Cand = await new Promise<VideoUrlCandidate>((resolve) => {
          let pending = rest.length;
          let settled = false;
          for (const q of rest) {
            void probeVideoUrlQuery(q, 4000, 1).then((cand) => {
              if (settled) return;
              if (cand && (!requiredKind || cand.kind === requiredKind)) {
                if (cand.kind === preferredKind) {
                  settled = true;
                  resolve(cand);
                  return;
                }
                if (!fallbackCandidate) fallbackCandidate = cand;
              }
              pending -= 1;
              if (pending === 0) {
                settled = true;
                resolve(fallbackCandidate);
              }
            });
          }
        });
        if (acceptVideoUrlCandidate(step2Cand)) return;
      }

      // If no DASH stream was available anywhere for a recorded lecture, fall back to the fast unwrapped HLS stream
      const finalFallback = fallbackCandidate as VideoUrlCandidate;
      if (finalFallback) {
        setCachedResolvedVideo(videoCacheKey, {
          url: finalFallback.url,
          signedUrl: finalFallback.signedUrl,
          kind: finalFallback.kind,
          at: Date.now(),
        });
        formatAndSendVideoUrl(finalFallback.url, finalFallback.signedUrl, finalFallback.kind);
        return;
      }

      if (extraSetCookies.length > 0) {
        res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
      }
      if (lastPwAuthRequired) {
        res.status(401).json({
          success: false,
          code: 'PW_AUTH_REQUIRED',
          message: 'Upstream requires PW sign-in (OTP) or API key to play lectures. Click "Sign in (PW OTP)" below.',
        });
        return;
      }
      if (lastPwThrottled) {
        res.status(429).json({
          success: false,
          code: 'PW_THROTTLED',
          message: 'Upstream verification is temporarily rate-limited. Click "Sign in (PW OTP)" or try again shortly.',
        });
        return;
      }
      res.status(404).json({success: false, message: 'Video stream is currently unavailable'});
    } catch (err) {
      const message = err instanceof Error ? err.message : 'Video URL resolution error';
      res.status(502).json({success: false, message});
    }
  });

  // MPD / DASH segment proxy used by /watch Shaka Player
  app.get('/api/play', async (req, res) => {
    try {
      const rawUrl = typeof req.query.url === 'string' ? req.query.url.trim() : '';
      if (!rawUrl) {
        res.status(400).json({success: false, message: 'Missing url parameter'});
        return;
      }

      const proxyOrigin = getProxyOrigin(req);
      const proxyHost = new URL(proxyOrigin).host.toLowerCase();
      const cookies = parseCookieMap(req.headers.cookie || '');
      const extraSetCookies: string[] = [];

      let targetUrl: URL;
      let isPwStreamProxy = false;
      try {
        targetUrl = new URL(rawUrl, proxyOrigin);
      } catch {
        res.status(400).json({success: false, message: 'Invalid url parameter'});
        return;
      }

      const isSelfOrigin = targetUrl.origin === proxyOrigin || targetUrl.host.toLowerCase() === proxyHost;
      if (
        (isSelfOrigin || targetUrl.origin === PW_ORIGIN) &&
        (targetUrl.pathname === '/api/stream-proxy' || targetUrl.pathname.startsWith('/api/stream-side/'))
      ) {
        isPwStreamProxy = true;
      }

      const hasSignedMediaQuery =
        targetUrl.pathname === GB_MEDIA_PATH &&
        (isSelfOrigin ||
          Boolean(targetUrl.searchParams.get('psig') && targetUrl.searchParams.get('p')) ||
          Boolean(targetUrl.searchParams.get('sig') && targetUrl.searchParams.get('u')));

      let resolvedInternalMediaUrl: URL | null = null;
      if (!isPwStreamProxy && hasSignedMediaQuery) {
        const innerP = targetUrl.searchParams.get('p') || '';
        const innerA = targetUrl.searchParams.get('a') || '';
        const innerPsig = targetUrl.searchParams.get('psig') || '';
        const innerF = targetUrl.searchParams.get('f') || '';
        let safeInner: URL | null = null;
        if (innerP && innerPsig && innerF) {
          if (!verifyPrefixHmac(innerP, innerA, innerPsig)) {
            res.status(403).json({success: false, message: 'Invalid media prefix signature'});
            return;
          }
          const prefixUrl = isAllowedExternalMediaUrl(Buffer.from(innerP, 'base64url').toString('utf8'));
          if (
            !prefixUrl ||
            innerF.startsWith('/') ||
            innerF.includes('..') ||
            innerF.includes('@') ||
            /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(innerF)
          ) {
            res.status(403).json({success: false, message: 'Disallowed relative media path'});
            return;
          }
          try {
            const candidate = new URL(innerF, prefixUrl);
            if (candidate.origin === prefixUrl.origin && candidate.pathname.startsWith(prefixUrl.pathname)) {
              safeInner = isAllowedExternalMediaUrl(candidate.toString());
            }
          } catch {
            safeInner = null;
          }
          if (safeInner && innerA) {
            const decodedAuth = new URLSearchParams(Buffer.from(innerA, 'base64url').toString('utf8'));
            decodedAuth.forEach((val, k) => {
              if (val && !safeInner!.searchParams.has(k)) safeInner!.searchParams.set(k, val);
            });
          }
        } else {
          const innerU = targetUrl.searchParams.get('u') || '';
          const innerSig = targetUrl.searchParams.get('sig') || '';
          if (!verifyMediaHmac(innerU, innerSig)) {
            res.status(403).json({success: false, message: 'Invalid media signature'});
            return;
          }
          const rawInner = Buffer.from(innerU, 'base64url').toString('utf8');
          safeInner = isAllowedExternalMediaUrl(rawInner);
        }
        if (!safeInner) {
          res.status(403).json({success: false, message: 'Disallowed target URL'});
          return;
        }
        targetUrl.searchParams.forEach((val, k) => {
          if (k !== 'u' && k !== 'sig' && k !== 'p' && k !== 'a' && k !== 'psig' && k !== 'f' && val && !safeInner!.searchParams.has(k)) {
            safeInner!.searchParams.set(k, val);
          }
        });
        resolvedInternalMediaUrl = safeInner;
      }

      let upstreamRes: globalThis.Response;
      let finalManifestUrl = resolvedInternalMediaUrl ? resolvedInternalMediaUrl.toString() : targetUrl.toString();
      if (isPwStreamProxy) {
        const extraHeaders: Record<string, string> = {};
        const range = req.get('range');
        if (range) extraHeaders['range'] = range;
        upstreamRes = await fetchPwWithAutoGuest(
          req,
          `${targetUrl.pathname}${targetUrl.search}`,
          cookies,
          extraSetCookies,
          {method: 'GET', headers: extraHeaders, timeoutMs: 25_000},
        );
      } else {
        const safe = resolvedInternalMediaUrl ?? isAllowedExternalMediaUrl(targetUrl.toString());
        if (!safe) {
          res.status(403).json({success: false, message: 'Disallowed target URL'});
          return;
        }
        const extraHeaders: Record<string, string> = {};
        const range = req.get('range');
        if (range) extraHeaders['range'] = range;
        const ifRange = req.get('if-range');
        if (ifRange) extraHeaders['if-range'] = ifRange;
        const mediaResult = await fetchExternalMediaSafe(safe, {
          extraHeaders,
          preferPwOrigin: true,
          timeoutMs: 25_000,
        });
        if (!mediaResult.ok) {
          res.status(mediaResult.status).json({success: false, message: mediaResult.message});
          return;
        }
        upstreamRes = mediaResult.response;
        finalManifestUrl = mediaResult.finalUrl.toString();
      }

      if (extraSetCookies.length > 0) {
        res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
      }
      await streamMediaResponseToExpress(
        req,
        res,
        upstreamRes,
        new URL(finalManifestUrl),
        proxyOrigin,
        undefined,
        {cacheControlBinary: 'private, max-age=3600'},
      );
    } catch (err) {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : 'Play proxy error';
        res.status(502).json({success: false, message});
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  // Main hybrid reverse proxy:
  // - UI pages, Next.js static chunks/CSS/RSC, and NT data/tests APIs -> https://gbstudynexttopper.vercel.app
  // - PW media/DRM/test-engine APIs (and automatic fallback for PW batch APIs) -> https://pw.delta-verse.xyz
  app.all('*', async (req, res) => {
    try {
      const method = req.method.toUpperCase();
      const hasBody = !['GET', 'HEAD'].includes(method) && Buffer.isBuffer(req.body) && req.body.length > 0;
      const bodyPayload = hasBody
        ? (req.body.buffer.slice(req.body.byteOffset, req.body.byteOffset + req.body.byteLength) as ArrayBuffer)
        : undefined;
      const isHttps = isHttpsRequest(req);
      const proxyOrigin = getProxyOrigin(req);

      const cookies = parseCookieMap(req.headers.cookie || '');
      const extraSetCookies: string[] = [];

      // Serve immutable /_next/static/* chunks from memory/disk cache with automatic multi-attempt upstream recovery
      if (method === 'GET' && req.path.startsWith('/_next/static/')) {
        const staticCacheKey = `${proxyOrigin}|${req.originalUrl}`;
        const cachedStatic = staticAssetCache.get(staticCacheKey);
        if (cachedStatic) {
          res.setHeader('Content-Type', cachedStatic.contentType);
          res.setHeader('Cache-Control', 'public, max-age=3600');
          res.status(200).send(cachedStatic.buffer);
          return;
        }
        const rawStatic = await fetchRawStaticAssetWithRetry(req.originalUrl);
        if (rawStatic) {
          const rCt = rawStatic.contentType.toLowerCase();
          const staticIsJs = rCt.includes('javascript') || req.path.endsWith('.js') || req.path.endsWith('.mjs');
          if (staticIsJs) {
            const rewrittenJs = rewriteNtJsChunk(rawStatic.buffer.toString('utf8'), proxyOrigin, req.path);
            const outBuf = Buffer.from(rewrittenJs, 'utf8');
            cacheStaticAsset(staticCacheKey, outBuf, rawStatic.contentType || 'application/javascript; charset=utf-8');
            res.setHeader('Content-Type', rawStatic.contentType || 'application/javascript; charset=utf-8');
            res.setHeader('Cache-Control', 'public, max-age=3600');
            res.status(200).send(outBuf);
            return;
          }
          const headText = rawStatic.buffer.subarray(0, 4096).toString('utf8');
          const mKind = sniffManifestKind(headText);
          if (mKind === 'binary') {
            cacheStaticAsset(staticCacheKey, rawStatic.buffer, rawStatic.contentType || 'application/octet-stream');
            res.setHeader('Content-Type', rawStatic.contentType || 'application/octet-stream');
            res.setHeader('Cache-Control', 'public, max-age=3600');
            res.status(200).send(rawStatic.buffer);
            return;
          }
        }
        res.status(502).json({success: false, message: 'Static asset temporarily unavailable'});
        return;
      }

      if (method === 'POST' && PW_AUTH_MUTATING_PATHS.has(req.path)) {
        const reqOrigin = req.get('origin');
        if (reqOrigin && !isSameOriginRequest(reqOrigin, proxyOrigin)) {
          res.status(403).json({success: false, message: 'Forbidden origin'});
          return;
        }
        // Prevent non-owner visitors from overwriting or triggering OTPs once the permanent shared account is locked in
        if (req.path !== '/api/auth/logout' && hasActiveSharedAccount() && !isValidBrowserOwnerSession(cookies)) {
          res.status(403).json({
            success: false,
            code: 'SHARED_ACCOUNT_LOCKED',
            message: 'Shared permanent account is already active for all users.',
          });
          return;
        }
      }

      const usePwDirect = shouldRouteApiToPwDirect(req.path);
      const primaryOrigin = usePwDirect ? PW_ORIGIN : UI_ORIGIN;

      const targetUrl = new URL(req.originalUrl, primaryOrigin);
      if (targetUrl.origin !== primaryOrigin) {
        res.status(400).send('Invalid target path');
        return;
      }
      targetUrl.searchParams.delete('gbv');

      const isRscReqEarly = req.query._rsc !== undefined || req.headers.rsc === '1';
      const isCatalogGet = method === 'GET' && CATALOG_CACHEABLE_PATHS.has(req.path);
      const isBypassSwr = req.headers['x-gb-swr-refresh'] === '1';
      const apiCacheKey = isCatalogGet
        ? `${proxyOrigin}|${req.path}|${buildCanonicalQueryKey(targetUrl.search, false)}`
        : '';
      const normRoutePath = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
      const rscCacheKey =
        method === 'GET' && isRscReqEarly && isCacheableStudyRoute(normRoutePath)
          ? `${proxyOrigin}|${normRoutePath}|${buildCanonicalQueryKey(targetUrl.search, true)}`
          : '';
      const htmlCacheable =
        method === 'GET' &&
        !isRscReqEarly &&
        !req.path.startsWith('/api/') &&
        !req.path.startsWith('/_next/') &&
        isCacheableStudyRoute(normRoutePath);

      const triggerBackgroundSelfRefresh = (refreshHeaders: Record<string, string>) => {
        if (!shouldRunWarmup(`swr:${proxyOrigin}|${req.originalUrl}`, 30_000)) return;
        void (async () => {
          try {
            const uiRefreshUrl = new URL(
              usePwDirect ? mapPwApiRequestToUiPath(req.path, targetUrl.search) : `${targetUrl.pathname}${targetUrl.search}`,
              UI_ORIGIN,
            );
            const r = await fetch(uiRefreshUrl.toString(), {
              method: 'GET',
              headers: refreshHeaders,
              signal: AbortSignal.timeout(12_000),
            });
            if (!r.ok) return;
            const ct = (r.headers.get('content-type') || '').toLowerCase();
            if (isCatalogGet && ct.includes('application/json')) {
              const txt = await r.text();
              cacheApiResponse(apiCacheKey, rewriteNtJsonResponse(req.path, txt, proxyOrigin), ct);
            } else if (isRscReqEarly && rscCacheKey && ct.includes('text/x-component')) {
              const txt = await r.text();
              cacheUiRsc(rscCacheKey, rewriteNtHtmlOrRsc(txt, proxyOrigin, false, normRoutePath), ct);
            } else if (htmlCacheable && ct.includes('text/html')) {
              const txt = await r.text();
              if (!isUiBlockedOrRateLimitedHtml(txt)) {
                extractAndCacheCssPaths(txt);
                const rewritten = rewriteNtHtmlOrRsc(txt, proxyOrigin, true, normRoutePath);
                const qIdx = req.originalUrl.indexOf('?');
                const sStr = qIdx >= 0 ? req.originalUrl.slice(qIdx) : '';
                cacheUiHtml(`${proxyOrigin}|${normRoutePath}${sStr}`, rewritten);
                if (sStr) cacheUiHtml(`${proxyOrigin}|${normRoutePath}`, rewritten);
              }
            }
          } catch {
            // Non-fatal SWR refresh
          }
        })();
      };

      // Instant SWR hit (or join in-flight warm-up) for read-only catalog APIs
      if (isCatalogGet && !isBypassSwr) {
        const cachedApi = getCachedApiResponse(apiCacheKey);
        if (cachedApi) {
          if (!cachedApi.fresh) {
            triggerBackgroundSelfRefresh({
              'user-agent': DEFAULT_UA,
              accept: 'application/json, */*',
              referer: `${UI_ORIGIN}/study/batches`,
            });
          }
          if (extraSetCookies.length > 0) {
            res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
          }
          res.setHeader('Content-Type', cachedApi.contentType || 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'private, max-age=120, stale-while-revalidate=600');
          res.status(200).send(cachedApi.body);
          return;
        }
        const inFlight = apiCacheInFlight.get(apiCacheKey);
        if (inFlight) {
          const joined = await Promise.race([
            inFlight,
            new Promise<null>((resolve) => setTimeout(() => resolve(null), 10_000)),
          ]);
          if (joined) {
            if (extraSetCookies.length > 0) {
              res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
            }
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'private, max-age=120, stale-while-revalidate=600');
            res.status(200).send(joined);
            return;
          }
        }
      }

      // Instant SWR hit for Next.js RSC tab/batch navigations (ignores random ?_rsc= token)
      if (rscCacheKey && !isBypassSwr) {
        const cachedRsc = getCachedUiRsc(rscCacheKey);
        if (cachedRsc) {
          if (!cachedRsc.fresh) {
            triggerBackgroundSelfRefresh({
              'user-agent': DEFAULT_UA,
              accept: '*/*',
              rsc: '1',
              referer: `${UI_ORIGIN}/study/batches`,
            });
          }
          if (extraSetCookies.length > 0) {
            res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
          }
          res.setHeader('Content-Type', cachedRsc.contentType || 'text/x-component');
          res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=600');
          res.status(200).send(cachedRsc.body);
          return;
        }
        const rawRscFallback = uiRscCache.get(`raw|rsc:${normRoutePath}`);
        if (rawRscFallback?.body) {
          triggerBackgroundSelfRefresh({
            'user-agent': DEFAULT_UA,
            accept: '*/*',
            rsc: '1',
            referer: `${UI_ORIGIN}/study/batches`,
          });
          if (extraSetCookies.length > 0) {
            res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
          }
          res.setHeader('Content-Type', rawRscFallback.contentType || 'text/x-component');
          res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=600');
          res.status(200).send(rewriteNtHtmlOrRsc(rawRscFallback.body, proxyOrigin, false, normRoutePath));
          return;
        }
      }

      // Instant SWR hit for Study / Batches / My Batches HTML shells
      if (htmlCacheable && !isBypassSwr) {
        const qIdx = req.originalUrl.indexOf('?');
        const sStr = qIdx >= 0 ? req.originalUrl.slice(qIdx) : '';
        const cachedHtmlHit = getCachedUiHtmlWithFreshness(proxyOrigin, normRoutePath, sStr);
        if (cachedHtmlHit) {
          if (!cachedHtmlHit.fresh) {
            triggerBackgroundSelfRefresh({
              'user-agent': DEFAULT_UA,
              accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
              referer: `${UI_ORIGIN}/study/batches`,
            });
          }
          if (extraSetCookies.length > 0) {
            res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
          }
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=600');
          res.status(200).send(cachedHtmlHit.html);
          return;
        }
      }

      // Direct PW-MARCO 21,718-batch deep search endpoint (sanitized + cached)
      if (req.path === '/api/deep-search' && method === 'GET') {
        const marcoDeepRes = await fetchMarcoFallbackResponse('/api/deep-search', targetUrl.search, 8000, 'GET').catch(
          () => null,
        );
        if (marcoDeepRes && marcoDeepRes.ok) {
          const rawTxt = await marcoDeepRes.text().catch(() => '');
          const outPayload = rewriteNtJsonResponse('/api/deep-search', rawTxt, proxyOrigin);
          cacheApiResponse(apiCacheKey, outPayload, 'application/json; charset=utf-8');
          if (extraSetCookies.length > 0) {
            res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
          }
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'private, max-age=120, stale-while-revalidate=600');
          res.status(200).send(outPayload);
          return;
        }
        res.status(502).json({success: false, batches: [], data: [], total: 0, totalItems: 0, totalPages: 1});
        return;
      }

      // Unified simple search: merges exact matches (UI/Marco) FIRST + all 21,718-batch PW-MARCO deep search matches
      if (req.path === '/api/searchBatch' && method === 'GET') {
        const qVal = String(
          req.query.name || req.query.query || req.query.q || req.query.search || '',
        ).trim();
        const pageNum = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
        const uiSearchParams = new URLSearchParams();
        uiSearchParams.set('name', qVal);
        uiSearchParams.set('page', String(pageNum));

        const uiExactTask = fetch(`${UI_ORIGIN}/api/searchBatch?${uiSearchParams.toString()}`, {
          headers: {'user-agent': DEFAULT_UA, origin: UI_ORIGIN, referer: `${UI_ORIGIN}/study/batches`},
          signal: AbortSignal.timeout(5500),
        })
          .then(async (r) => (r.ok ? ((await r.json().catch(() => null)) as Record<string, unknown> | null) : null))
          .catch(() => null);

        const deepSearchParams = new URLSearchParams();
        deepSearchParams.set('q', qVal);
        deepSearchParams.set('page', String(pageNum));
        deepSearchParams.set('size', '20');
        const marcoDeepTask = isMarcoOriginDown()
          ? Promise.resolve<Record<string, unknown> | null>(null)
          : fetchMarcoJson<Record<string, unknown>>(
              `/api/deep-search?${deepSearchParams.toString()}`,
              '/study/batches/deepsearch',
              6000,
              'GET',
            )
              .then((resM) =>
                resM.data && (resM.data as {success?: unknown}).success !== false ? resM.data : null,
              )
              .catch(() => null);

        const [uiExactJson, deepJson] = await Promise.all([uiExactTask, marcoDeepTask]);

        let exactList = Array.isArray(uiExactJson?.batches)
          ? uiExactJson.batches
          : Array.isArray(uiExactJson?.data)
            ? uiExactJson.data
            : [];
        let exactTotal =
          typeof uiExactJson?.total === 'number'
            ? uiExactJson.total
            : typeof uiExactJson?.totalItems === 'number'
              ? uiExactJson.totalItems
              : exactList.length;

        // If UI exact search failed entirely, fall back to Marco regular searchBatch (20-item aligned)
        if (!uiExactJson && !isMarcoOriginDown()) {
          const mFallbackRes = await fetchMarcoPage20Response(
            '/api/searchBatch',
            `?${uiSearchParams.toString()}`,
            4500,
          ).catch(() => null);
          if (mFallbackRes && mFallbackRes.ok) {
            const mJson = (await mFallbackRes.json().catch(() => null)) as Record<string, unknown> | null;
            if (mJson) {
              exactList = Array.isArray(mJson.batches)
                ? mJson.batches
                : Array.isArray(mJson.data)
                  ? mJson.data
                  : [];
              exactTotal =
                typeof mJson.total === 'number'
                  ? mJson.total
                  : typeof mJson.totalItems === 'number'
                    ? mJson.totalItems
                    : exactList.length;
            }
          }
        }

        const deepList = Array.isArray(deepJson?.data)
          ? deepJson.data
          : Array.isArray(deepJson?.batches)
            ? deepJson.batches
            : [];
        const deepTotal =
          typeof deepJson?.totalItems === 'number'
            ? deepJson.totalItems
            : typeof deepJson?.total === 'number'
              ? deepJson.total
              : deepList.length;

        if (uiExactJson || deepJson || exactList.length > 0) {
          const seen = new Set<string>();
          const merged: unknown[] = [];
          for (const rawItem of [...exactList, ...deepList]) {
            if (!rawItem || typeof rawItem !== 'object') continue;
            const rec = rawItem as Record<string, unknown>;
            const bid = String(rec._id || rec.batchId || rec.id || '');
            if (bid && seen.has(bid)) continue;
            if (bid) seen.add(bid);
            merged.push(rawItem);
          }

          const totalCount = Math.max(exactTotal, deepTotal, merged.length);
          const totalPages = Math.max(1, Math.ceil(totalCount / 20));
          const rawPayload = JSON.stringify({
            success: true,
            batches: merged,
            data: merged,
            currentPage: pageNum,
            pageSize: 20,
            totalPages,
            totalItems: totalCount,
            total: totalCount,
          });
          const outPayload = rewriteNtJsonResponse('/api/searchBatch', rawPayload, proxyOrigin);
          cacheApiResponse(apiCacheKey, outPayload, 'application/json; charset=utf-8');
          if (extraSetCookies.length > 0) {
            res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
          }
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'private, max-age=120, stale-while-revalidate=600');
          res.status(200).send(outPayload);
          return;
        }
      }

      // Overflow AllBatches pages beyond UI's 945 pages (18,893) seamlessly load from PW-MARCO's 21,718 deep-search index
      if (req.path === '/api/AllBatches' && method === 'GET') {
        const allPageNum = Math.max(1, Number.parseInt(String(req.query.page || '1'), 10) || 1);
        if (allPageNum > 945 && !isMarcoOriginDown()) {
          const deepAll = await fetchMarcoJson<Record<string, unknown>>(
            `/api/deep-search?q=&page=${allPageNum}&size=20`,
            '/study/batches/deepsearch',
            6000,
            'GET',
          ).catch(() => ({status: 0, data: null}));
          if (deepAll.data && (deepAll.data as {success?: unknown}).success !== false) {
            const dList = Array.isArray(deepAll.data.data)
              ? deepAll.data.data
              : Array.isArray(deepAll.data.batches)
                ? deepAll.data.batches
                : [];
            const dTotal =
              typeof deepAll.data.totalItems === 'number'
                ? deepAll.data.totalItems
                : typeof deepAll.data.total === 'number'
                  ? deepAll.data.total
                  : 21718;
            const rawPayload = JSON.stringify({
              success: true,
              batches: dList,
              data: dList,
              currentPage: allPageNum,
              pageSize: 20,
              totalPages: Math.max(1, Math.ceil(dTotal / 20)),
              totalItems: dTotal,
              total: dTotal,
            });
            const outPayload = rewriteNtJsonResponse('/api/AllBatches', rawPayload, proxyOrigin);
            cacheApiResponse(apiCacheKey, outPayload, 'application/json; charset=utf-8');
            if (extraSetCookies.length > 0) {
              res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
            }
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'private, max-age=120, stale-while-revalidate=600');
            res.status(200).send(outPayload);
            return;
          }
        }
      }

      // Merge flagship page-1 batches from UI_ORIGIN + live 21718+ catalog from PW_ORIGIN, MARCO_ORIGIN & MARCO deep-search (fast parallel race)
      if (req.path === '/api/AllBatches' && method === 'GET' && (!req.query.page || String(req.query.page) === '1')) {
        const pwBatchTask: Promise<Record<string, unknown> | null> =
          isPwOriginDown() || isPwChallenged()
            ? Promise.resolve<Record<string, unknown> | null>(null)
            : fetchPwWithAutoGuest(req, `${targetUrl.pathname}${targetUrl.search}`, cookies, extraSetCookies, {
                method: 'GET',
                timeoutMs: 3500,
              })
                .then(async (r) => {
                  if (!r.ok) {
                    const errTxt = await r.text().catch(() => '');
                    classifyPwFailure(r, errTxt);
                    return null;
                  }
                  clearPwChallenged();
                  return (await r.json().catch(() => null)) as Record<string, unknown> | null;
                })
                .catch(() => null);

        const uiBatchTask = fetch(`${UI_ORIGIN}/api/AllBatches?page=1`, {
          headers: {'user-agent': DEFAULT_UA, origin: UI_ORIGIN, referer: `${UI_ORIGIN}/study/batches`},
          signal: AbortSignal.timeout(5500),
        })
          .then(async (r) => (r.ok ? ((await r.json().catch(() => null)) as Record<string, unknown> | null) : null))
          .catch(() => null);

        const marcoBatchTask = isMarcoOriginDown()
          ? Promise.resolve<Record<string, unknown> | null>(null)
          : fetchMarcoJson<Record<string, unknown>>(`/api/AllBatches${targetUrl.search}`, '/study/batches', 3500)
              .then((resM) => resM.data || null)
              .catch(() => null);

        const marcoDeepCountTask = isMarcoOriginDown()
          ? Promise.resolve<Record<string, unknown> | null>(null)
          : fetchMarcoJson<Record<string, unknown>>('/api/deep-search?q=&page=1&size=1', '/study/batches/deepsearch', 3500)
              .then((resD) => resD.data || null)
              .catch(() => null);

        // Return quickly once ANY source returns batches (wait max 800ms extra to merge other fast origins)
        const results = await new Promise<
          [
            Record<string, unknown> | null,
            Record<string, unknown> | null,
            Record<string, unknown> | null,
            Record<string, unknown> | null,
          ]
        >((resolve) => {
          const vals: [
            Record<string, unknown> | null,
            Record<string, unknown> | null,
            Record<string, unknown> | null,
            Record<string, unknown> | null,
          ] = [null, null, null, null];
          let doneCount = 0;
          let graceTimer: ReturnType<typeof setTimeout> | null = null;
          let settled = false;
          const finish = () => {
            if (settled) return;
            settled = true;
            if (graceTimer) clearTimeout(graceTimer);
            resolve(vals);
          };
          const handle = (idx: 0 | 1 | 2 | 3, data: Record<string, unknown> | null) => {
            if (settled) return;
            vals[idx] = data;
            doneCount += 1;
            const hasList =
              idx < 3 &&
              data &&
              ((Array.isArray(data.batches) && data.batches.length > 0) ||
                (Array.isArray(data.data) && data.data.length > 0));
            if (doneCount === 4) {
              finish();
            } else if (hasList && !graceTimer) {
              graceTimer = setTimeout(finish, 800);
            }
          };
          void pwBatchTask.then((d) => handle(0, d));
          void uiBatchTask.then((d) => handle(1, d));
          void marcoBatchTask.then((d) => handle(2, d));
          void marcoDeepCountTask.then((d) => handle(3, d));
        });

        const [pwJson, uiJson, marcoJson, deepCountJson] = results;

        const freshUiList = Array.isArray(uiJson?.batches)
          ? uiJson.batches
          : Array.isArray(uiJson?.data)
            ? uiJson.data
            : [];
        if (freshUiList.length > 0) {
          cachedUiBatchPage1 = freshUiList;
        }
        const effectiveUiList = freshUiList.length > 0 ? freshUiList : cachedUiBatchPage1;
        const pwList = Array.isArray(pwJson?.data)
          ? pwJson.data
          : Array.isArray(pwJson?.batches)
            ? pwJson.batches
            : [];
        const marcoList = Array.isArray(marcoJson?.data)
          ? marcoJson.data
          : Array.isArray(marcoJson?.batches)
            ? marcoJson.batches
            : [];

        if (pwJson || marcoJson || effectiveUiList.length > 0) {
          const seen = new Set<string>();
          const merged: unknown[] = [];
          for (const rawItem of [...effectiveUiList, ...pwList, ...marcoList]) {
            if (!rawItem || typeof rawItem !== 'object') continue;
            const rec = rawItem as Record<string, unknown>;
            const bid = String(rec.batchId || rec._id || rec.id || '');
            const oid = String(rec._id || rec.id || rec.batchId || '');
            if (!bid || seen.has(bid) || (oid && seen.has(oid))) continue;
            seen.add(bid);
            if (oid) seen.add(oid);
            merged.push(rawItem);
          }

          const counts = [
            typeof pwJson?.totalItems === 'number' ? pwJson.totalItems : typeof pwJson?.total === 'number' ? pwJson.total : 0,
            typeof uiJson?.total === 'number' ? uiJson.total : typeof uiJson?.totalItems === 'number' ? uiJson.totalItems : 0,
            typeof marcoJson?.totalItems === 'number' ? marcoJson.totalItems : typeof marcoJson?.total === 'number' ? marcoJson.total : 0,
            typeof deepCountJson?.totalItems === 'number' ? deepCountJson.totalItems : typeof deepCountJson?.total === 'number' ? deepCountJson.total : 0,
          ];
          const maxCount = Math.max(...counts);
          const totalCount = maxCount > 0 ? maxCount : merged.length;
          const totalPages = Math.max(1, Math.ceil(totalCount / 20));

          const rawPayload = JSON.stringify({
            success: true,
            batches: merged,
            data: merged,
            currentPage: 1,
            pageSize: 20,
            totalPages,
            totalItems: totalCount,
            total: totalCount,
          });
          const outPayload = rewriteNtJsonResponse('/api/AllBatches', rawPayload, proxyOrigin);
          cacheApiResponse(apiCacheKey, outPayload, 'application/json; charset=utf-8');

          // Gently warm core Study/Batches/MyBatches/Watch/Live RSC shells + top flagship batch via bounded queue
          warmStudyShellRoute('/study', proxyOrigin);
          warmStudyShellRoute('/study/batches', proxyOrigin);
          warmStudyShellRoute('/study/mybatches', proxyOrigin);
          warmStudyShellRoute('/watch', proxyOrigin);
          warmStudyShellRoute('/live', proxyOrigin);
          warmStudyShellRoute('/history', proxyOrigin);
          warmStudyShellRoute('/contact', proxyOrigin);
          for (const item of merged.slice(0, 1)) {
            const rec = item as Record<string, unknown>;
            const bid = String(rec.batchId || rec._id || rec.id || '').trim();
            if (isHex24(bid)) {
              warmStudyShellRoute(`/study/batches/${bid}`, proxyOrigin);
              warmCatalogPathFromUi(`/api/BatchInfo?BatchId=${encodeURIComponent(bid)}`, proxyOrigin);
            }
          }

          if (extraSetCookies.length > 0) {
            res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
          }
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.setHeader('Cache-Control', 'private, max-age=120, stale-while-revalidate=600');
          res.status(200).send(outPayload);
          return;
        }
      }

      let fellBackToPw = false;
      let fellBackToUi = false;
      let fellBackToMarco = false;
      let upstreamRes: globalThis.Response | null = null;
      let preReadHtmlText: string | null = null;
      let uiFailed = false;

      if (usePwDirect) {
        const pwTargetPath = mapUiApiRequestToPwPath(req.path, targetUrl.search);
        const isSafePostRace =
          method === 'POST' && (req.path === '/api/todays-schedule' || req.path === '/api/get-user-details-list');
        const postBodyStr = isSafePostRace && bodyPayload ? Buffer.from(bodyPayload).toString('utf8').trim() : '';
        const postCacheKey = isSafePostRace && postBodyStr ? `${proxyOrigin}|POST|${req.path}|${postBodyStr}` : '';
        const canUiFallback = shouldFallbackPwToUi(req.path);
        const canMarcoFallback =
          (method === 'GET' || isSafePostRace) && shouldFallbackPwToMarco(req.path) && !isMarcoOriginDown();

        if (postCacheKey) {
          const hit = getCachedPostRace(postCacheKey);
          if (hit?.fresh) {
            if (extraSetCookies.length > 0) {
              res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
            }
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'private, max-age=30, stale-while-revalidate=300');
            res.status(200).send(hit.body);
            return;
          }
        }

        if ((method === 'GET' || isSafePostRace) && (canUiFallback || canMarcoFallback)) {
          // Parallel t=0 race across healthy origins (skipping challenged/down DeltaVerse completely!)
          type ApiRacerOut = {src: 'pw' | 'ui' | 'marco'; res: globalThis.Response | null};
          const apiRacers: Array<Promise<ApiRacerOut>> = [];
          const reqMethod: 'GET' | 'POST' = isSafePostRace ? 'POST' : 'GET';

          if (!isPwOriginDown() && !isPwChallenged()) {
            apiRacers.push(
              fetchPwWithAutoGuest(req, pwTargetPath, cookies, extraSetCookies, {
                method: reqMethod,
                body: isSafePostRace ? bodyPayload : undefined,
                timeoutMs: 3500,
              })
                .then(async (r) => {
                  if (!r.ok) {
                    const errTxt = await r.text().catch(() => '');
                    classifyPwFailure(r, errTxt);
                    return {src: 'pw' as const, res: null};
                  }
                  clearPwChallenged();
                  return {src: 'pw' as const, res: r};
                })
                .catch(() => ({src: 'pw' as const, res: null})),
            );
          }

          if (canUiFallback) {
            apiRacers.push(
              (async () => {
                try {
                  const mappedUiPath = mapPwApiRequestToUiPath(req.path, targetUrl.search);
                  const uiTarget = new URL(mappedUiPath, UI_ORIGIN);
                  uiTarget.searchParams.delete('gbv');
                  const hdrs = buildUpstreamHeaders(req, UI_ORIGIN, UI_HOST);
                  let effMethod: 'GET' | 'POST' = reqMethod;
                  let effBody: ArrayBuffer | undefined = isSafePostRace ? bodyPayload : undefined;
                  // UI_ORIGIN /api/todays-schedule requires POST JSON { batchId }
                  if (req.path === '/api/todays-schedule' && reqMethod === 'GET') {
                    const qBid = uiTarget.searchParams.get('batchId') || uiTarget.searchParams.get('BatchId') || '';
                    if (isHex24(qBid)) {
                      effMethod = 'POST';
                      hdrs['content-type'] = 'application/json';
                      effBody = new TextEncoder().encode(JSON.stringify({batchId: qBid})).buffer as ArrayBuffer;
                      uiTarget.search = '';
                    }
                  }
                  const isDppSlug =
                    req.path === '/api/tests/dpp-list' &&
                    !isHex24(
                      uiTarget.searchParams.get('chapterId') ||
                        uiTarget.searchParams.get('topicId') ||
                        '',
                    );
                  const uiTimeoutMs =
                    req.path === '/api/todays-schedule'
                      ? 8_000
                      : req.path === '/api/tests/dpp-list'
                        ? isDppSlug
                          ? 3_500
                          : 8_000
                        : 15_000;
                  const fetchUiOnce = async (u: URL) => {
                    try {
                      return await fetch(u.toString(), {
                        method: effMethod,
                        headers: hdrs,
                        body: effBody,
                        redirect: 'manual',
                        signal: AbortSignal.timeout(uiTimeoutMs),
                      });
                    } catch {
                      return null;
                    }
                  };
                  let uiRes = await fetchUiOnce(uiTarget);
                  // Retry transient 429/502/503/504 once for critical PDF/test/DPP/schedule/chapter APIs (skip slug dpp-list which hangs upstream)
                  if (
                    (!uiRes || uiRes.status === 429 || uiRes.status >= 502) &&
                    !isDppSlug &&
                    (req.path === '/api/GetPdf' ||
                      req.path === '/api/tests/list' ||
                      req.path === '/api/tests/instructions' ||
                      req.path === '/api/tests/dpp-list' ||
                      req.path === '/api/Schedule' ||
                      req.path === '/api/TopicInfo' ||
                      req.path === '/api/SubjectInfo' ||
                      req.path === '/api/BatchInfo')
                  ) {
                    await new Promise((r) => setTimeout(r, 250));
                    uiRes = await fetchUiOnce(uiTarget);
                  }
                  // Auto-swap PdfId <-> ContentId for /api/GetPdf when UI_ORIGIN rejects one param style with 400/404
                  if (req.path === '/api/GetPdf' && uiRes && (uiRes.status === 400 || uiRes.status === 404)) {
                    const altUrl = new URL(uiTarget.toString());
                    const pid = altUrl.searchParams.get('PdfId') || '';
                    const cid = altUrl.searchParams.get('ContentId') || '';
                    if (pid && !cid) {
                      altUrl.searchParams.delete('PdfId');
                      altUrl.searchParams.set('ContentId', pid);
                      const altRes = await fetchUiOnce(altUrl);
                      if (altRes?.ok) uiRes = altRes;
                    } else if (cid && !pid) {
                      altUrl.searchParams.delete('ContentId');
                      altUrl.searchParams.set('PdfId', cid);
                      const altRes = await fetchUiOnce(altUrl);
                      if (altRes?.ok) uiRes = altRes;
                    }
                  }
                  if (req.path === '/api/tests/list' && uiRes && uiRes.status === 404) {
                    return {
                      src: 'ui' as const,
                      res: new globalThis.Response(JSON.stringify({success: true, data: []}), {
                        status: 200,
                        headers: {'content-type': 'application/json; charset=utf-8'},
                      }),
                    };
                  }
                  return {src: 'ui' as const, res: uiRes?.ok ? uiRes : null};
                } catch {
                  return {src: 'ui' as const, res: null};
                }
              })(),
            );
          }

          if (canMarcoFallback) {
            const marcoTimeout =
              isSafePostRace ||
              req.path === '/api/Schedule' ||
              req.path === '/api/TopicInfo' ||
              req.path === '/api/SubjectInfo' ||
              req.path === '/api/BatchInfo'
                ? 9500
                : 4500;
            apiRacers.push(
              fetchMarcoFallbackResponse(
                req.path,
                targetUrl.search,
                marcoTimeout,
                reqMethod,
                isSafePostRace ? bodyPayload : undefined,
              )
                .then((r) => ({src: 'marco' as const, res: r && r.ok ? r : null}))
                .catch(() => ({src: 'marco' as const, res: null})),
            );
          }

          const preferNonEmpty =
            req.path === '/api/TopicInfo' ||
            req.path === '/api/SubjectInfo' ||
            req.path === '/api/BatchInfo' ||
            req.path === '/api/Schedule' ||
            req.path === '/api/searchBatch' ||
            req.path === '/api/AllBatches' ||
            req.path === '/api/tests/dpp-list' ||
            req.path === '/api/tests/list';
          const preferUiCatalog = req.path === '/api/AllBatches' || req.path === '/api/searchBatch';

          const winner = await new Promise<ApiRacerOut | null>((resolve) => {
            let pending = apiRacers.length;
            let settled = false;
            let emptyCandidate: ApiRacerOut | null = null;
            let fallbackCandidate: ApiRacerOut | null = null;
            let emptyTimer: ReturnType<typeof setTimeout> | null = null;
            let uiGraceTimer: ReturnType<typeof setTimeout> | null = null;
            const finish = (out: ApiRacerOut | null) => {
              if (settled) return;
              settled = true;
              if (emptyTimer) clearTimeout(emptyTimer);
              if (uiGraceTimer) clearTimeout(uiGraceTimer);
              resolve(out);
            };
            if (pending === 0) {
              finish(null);
              return;
            }
            for (const p of apiRacers) {
              void p.then(
                async (item) => {
                  if (settled) return;
                  if (item.res?.ok) {
                    if (preferNonEmpty && pending > 1) {
                      const txt = await item.res.clone().text().catch(() => '');
                      const looksEmpty =
                        !txt ||
                        (txt.length < 400 &&
                          (/"data"\s*:\s*\[\s*\]/.test(txt) ||
                            /"batches"\s*:\s*\[\s*\]/.test(txt) ||
                            /"subjects"\s*:\s*\[\s*\]/.test(txt) ||
                            /"data"\s*:\s*null\b/.test(txt) ||
                            /"total"\s*:\s*0\b/.test(txt) ||
                            txt.trim() === '{}'));
                      if (looksEmpty) {
                        if (!emptyCandidate) {
                          emptyCandidate = item;
                          const waitMs =
                            req.path === '/api/TopicInfo' ||
                            req.path === '/api/SubjectInfo' ||
                            req.path === '/api/BatchInfo'
                              ? 6500
                              : 2000;
                          emptyTimer = setTimeout(() => finish(fallbackCandidate || emptyCandidate), waitMs);
                        }
                        pending -= 1;
                        if (pending === 0) finish(fallbackCandidate || emptyCandidate);
                        return;
                      }
                    }
                    // For catalog/search, wait briefly for UI_ORIGIN/PW_ORIGIN because UI returns more search results & native 20-item pages
                    if (preferUiCatalog && item.src === 'marco' && pending > 1) {
                      if (!fallbackCandidate) {
                        fallbackCandidate = item;
                        uiGraceTimer = setTimeout(() => finish(fallbackCandidate || emptyCandidate), 1400);
                      }
                      pending -= 1;
                      if (pending === 0) finish(fallbackCandidate || emptyCandidate);
                      return;
                    }
                    finish(item);
                    return;
                  }
                  pending -= 1;
                  if (pending === 0) finish(fallbackCandidate || emptyCandidate);
                },
                () => {
                  if (settled) return;
                  pending -= 1;
                  if (pending === 0) finish(fallbackCandidate || emptyCandidate);
                },
              );
            }
          });

          if (winner?.res) {
            upstreamRes = winner.res;
            if (winner.src === 'ui') fellBackToUi = true;
            if (winner.src === 'marco') fellBackToMarco = true;
            if (postCacheKey) {
              const clonedTxt = await winner.res.clone().text().catch(() => '');
              if (clonedTxt && !clonedTxt.trimStart().startsWith('<')) {
                const rewrittenPost = rewriteNtJsonResponse(req.path, clonedTxt, proxyOrigin);
                const freshMs = req.path === '/api/todays-schedule' ? 60_000 : 5 * 60_000;
                const staleMs = req.path === '/api/todays-schedule' ? 15 * 60_000 : 60 * 60_000;
                cachePostRace(postCacheKey, rewrittenPost, freshMs, staleMs);
              }
            }
          } else if (req.path === '/api/todays-schedule') {
            // Serve stale cache or derive today's classes from weekly-schedules so Live Classes never shows a red error banner
            const staleHit = postCacheKey ? getCachedPostRace(postCacheKey) : null;
            if (staleHit) {
              if (extraSetCookies.length > 0) {
                res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
              }
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Cache-Control', 'no-store, max-age=0');
              res.status(200).send(staleHit.body);
              return;
            }
            let batchIdFromBody = String(req.query.batchId || req.query.BatchId || '').trim();
            if (!batchIdFromBody && postBodyStr) {
              try {
                const parsedBody = JSON.parse(postBodyStr) as {batchId?: string; BatchId?: string};
                batchIdFromBody = String(parsedBody.batchId || parsedBody.BatchId || '').trim();
              } catch {
                // ignore
              }
            }
            const weeklyFallback = await fetchWeeklyAsTodaysScheduleFallback(batchIdFromBody);
            if (weeklyFallback) {
              upstreamRes = weeklyFallback;
              fellBackToUi = true;
              const wfTxt = await weeklyFallback.clone().text().catch(() => '');
              if (postCacheKey && wfTxt) {
                cachePostRace(postCacheKey, rewriteNtJsonResponse(req.path, wfTxt, proxyOrigin), 30_000, 10 * 60_000);
              }
            } else {
              upstreamRes = new globalThis.Response(JSON.stringify({success: true, data: []}), {
                status: 200,
                headers: {'content-type': 'application/json; charset=utf-8'},
              });
            }
          } else if (req.path === '/api/tests/dpp-list') {
            const batchId = String(req.query.batchId || req.query.BatchId || '').trim();
            const subjectId = String(req.query.subjectId || req.query.batchSubjectId || req.query.SubjectId || '').trim();
            const topicId = String(req.query.topicId || req.query.chapterId || req.query.TopicId || '').trim();
            let converted: unknown[] = [];
            if (batchId && subjectId && topicId && !isMarcoOriginDown()) {
              const tiPath = `/api/TopicInfo?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subjectId)}&TopicId=${encodeURIComponent(topicId)}&ContentType=exercises&Page=1`;
              const mTi = await fetchMarcoJson<{data?: Array<Record<string, unknown>>}>(tiPath, '/study/batches', 7500).catch(
                () => ({status: 0, data: null}),
              );
              if (mTi.data && Array.isArray(mTi.data.data)) {
                converted = convertExercisesToDppList(mTi.data.data);
              }
            }
            upstreamRes = new globalThis.Response(JSON.stringify({success: true, data: converted}), {
              status: 200,
              headers: {'content-type': 'application/json; charset=utf-8'},
            });
            fellBackToMarco = true;
          } else if (isSafePostRace && postCacheKey) {
            const staleHit = getCachedPostRace(postCacheKey);
            if (staleHit) {
              if (extraSetCookies.length > 0) {
                res.setHeader('set-cookie', dedupeSetCookies(extraSetCookies));
              }
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Cache-Control', 'no-store, max-age=0');
              res.status(200).send(staleHit.body);
              return;
            }
            upstreamRes = makePwUnavailableResponse();
          } else {
            upstreamRes = makePwUnavailableResponse();
          }
        } else {
          upstreamRes = await fetchPwWithAutoGuest(
            req,
            pwTargetPath,
            cookies,
            extraSetCookies,
            {method, body: bodyPayload, timeoutMs: 12_000},
          );
          if (!upstreamRes.ok) {
            const errTxt = await upstreamRes.clone().text().catch(() => '');
            classifyPwFailure(upstreamRes, errTxt);
          }
        }
      } else {
        const isPageRequest =
          method === 'GET' &&
          !req.path.startsWith('/api/') &&
          !req.path.startsWith('/_next/') &&
          req.query._rsc === undefined &&
          req.headers.rsc !== '1';

        if (!usePwDirect && targetUrl.pathname === '/study/nexttoppers') {
          targetUrl.pathname = '/study/batches';
        } else if (isPageRequest && targetUrl.pathname.length > 1 && targetUrl.pathname.endsWith('/')) {
          targetUrl.pathname = targetUrl.pathname.replace(/\/+$/, '');
        }

        const isRscNav = req.query._rsc !== undefined || req.headers.rsc === '1';
        const skipCooldown = req.path.startsWith('/api/') || req.path.startsWith('/_next/static/') || isRscNav;
        if (skipCooldown || !isUiCoolingDown()) {
          try {
            const uiCookies = new Map<string, string>();
            if (!req.path.startsWith('/_next/')) {
              const existingUiToken = cookies.get('studymeta_access');
              if (existingUiToken && decodeJwtExpiryMs(existingUiToken, 60 * 12) > Date.now() + 60_000) {
                uiCookies.set('studymeta_access', existingUiToken);
              } else {
                // Never stall RSC/API/page navigation waiting on an empty studymeta_access cookie fetch
                const uiToken = await Promise.race([
                  ensureUiAccessCookie(getUpstreamUserAgent(req)),
                  new Promise<string>((resolve) => setTimeout(() => resolve(''), 300)),
                ]);
                if (uiToken) uiCookies.set('studymeta_access', uiToken);
              }
            }
            const makeUiHeaders = () => {
              const hdrs = buildUpstreamHeaders(req, UI_ORIGIN, UI_HOST, serializeCookieMap(uiCookies));
              if (req.path.endsWith('.js') || req.path.endsWith('.mjs') || !req.path.includes('.')) {
                delete hdrs['if-none-match'];
                delete hdrs['if-modified-since'];
              }
              return hdrs;
            };

            let isUiDppSlug = false;
            if (req.path === '/api/dpp-list') {
              const normDppPath = mapPwApiRequestToUiPath('/api/dpp-list', targetUrl.search);
              targetUrl.pathname = '/api/dpp-list';
              targetUrl.search = normDppPath.includes('?') ? normDppPath.slice(normDppPath.indexOf('?')) : '';
              const chParam = targetUrl.searchParams.get('chapterId') || '';
              if (chParam && !isHex24(chParam)) isUiDppSlug = true;
            }
            let fetchUrl = targetUrl.toString();
            const uiFetchTimeout = isPageRequest ? 7_000 : isRscNav ? 6_000 : isUiDppSlug ? 3_500 : 10_000;
            try {
              upstreamRes = await fetch(fetchUrl, {
                method,
                headers: makeUiHeaders(),
                body: bodyPayload,
                redirect: 'manual',
                signal: AbortSignal.timeout(uiFetchTimeout),
              });
            } catch (firstErr) {
              if (
                !isUiDppSlug &&
                (isPageRequest ||
                  isRscNav ||
                  req.path === '/api/test-instructions' ||
                  req.path === '/api/batch-tests' ||
                  req.path === '/api/dpp-list' ||
                  req.path === '/api/GetPdf')
              ) {
                await new Promise((r) => setTimeout(r, 200));
                upstreamRes = await fetch(fetchUrl, {
                  method,
                  headers: makeUiHeaders(),
                  body: bodyPayload,
                  redirect: 'manual',
                  signal: AbortSignal.timeout(isPageRequest || isRscNav ? 9_000 : uiFetchTimeout),
                });
              } else {
                throw firstErr;
              }
            }

            // One quick retry on transient 429/5xx for HTML pages, RSC navigation, and critical test/DPP/PDF APIs
            if (
              !isUiDppSlug &&
              (upstreamRes.status === 429 || upstreamRes.status >= 502) &&
              (isPageRequest ||
                isRscNav ||
                req.path === '/api/test-instructions' ||
                req.path === '/api/batch-tests' ||
                req.path === '/api/dpp-list' ||
                req.path === '/api/GetPdf')
            ) {
              await new Promise((r) => setTimeout(r, 250));
              upstreamRes = await fetch(fetchUrl, {
                method,
                headers: makeUiHeaders(),
                body: bodyPayload,
                redirect: 'manual',
                signal: AbortSignal.timeout(isPageRequest || isRscNav ? 9_000 : uiFetchTimeout),
              });
            }

            // Refresh studymeta_access on 307 redirect once
            if (upstreamRes.status === 307 && !req.path.startsWith('/_next/')) {
              const hadUiToken = uiCookies.has('studymeta_access');
              const refreshedToken = await ensureUiAccessCookie(getUpstreamUserAgent(req), true);
              if (refreshedToken || hadUiToken) {
                if (refreshedToken) uiCookies.set('studymeta_access', refreshedToken);
                else uiCookies.delete('studymeta_access');
                upstreamRes = await fetch(fetchUrl, {
                  method,
                  headers: makeUiHeaders(),
                  body: bodyPayload,
                  redirect: 'manual',
                  signal: AbortSignal.timeout(uiFetchTimeout),
                });
              }
            }

            // Follow safe same-origin HTML page redirects internally (up to 2 hops) so 307/308 never degrades UI
            if (isPageRequest) {
              for (let hop = 0; hop < 2 && upstreamRes.status >= 300 && upstreamRes.status < 400; hop++) {
                const loc = upstreamRes.headers.get('location');
                if (!loc) break;
                const setRaw = extractCookieByName(extractSetCookieValues(upstreamRes), 'studymeta_access');
                const setVal = setRaw ? parseCookieValueFromSetHeader(setRaw, 'studymeta_access') : null;
                if (setVal) uiCookies.set('studymeta_access', setVal);
                try {
                  const nextUrl = new URL(loc, fetchUrl);
                  if (nextUrl.origin !== UI_ORIGIN) break;
                  if (nextUrl.pathname === '/study/nexttoppers') nextUrl.pathname = '/study/batches';
                  fetchUrl = nextUrl.toString();
                  upstreamRes = await fetch(fetchUrl, {
                    method: 'GET',
                    headers: makeUiHeaders(),
                    redirect: 'manual',
                    signal: AbortSignal.timeout(uiFetchTimeout),
                  });
                } catch {
                  break;
                }
              }
            }

            if (isUiBlockedStatus(upstreamRes.status)) {
              if (!req.path.startsWith('/api/') && (upstreamRes.status === 402 || upstreamRes.status === 429)) markUiLimited();
              uiFailed = true;
            } else {
              const uCt = (upstreamRes.headers.get('content-type') || '').toLowerCase();
              if (req.path.startsWith('/api/') && (upstreamRes.status === 401 || upstreamRes.status === 404 || uCt.includes('text/html'))) {
                uiFailed = true;
              } else if (
                method === 'GET' &&
                !req.path.startsWith('/api/') &&
                !req.path.startsWith('/_next/') &&
                uCt.includes('text/html') &&
                req.query._rsc === undefined &&
                req.headers.rsc !== '1'
              ) {
                preReadHtmlText = await upstreamRes.text();
                if (isUiBlockedOrRateLimitedHtml(preReadHtmlText)) {
                  markUiLimited();
                  uiFailed = true;
                }
              }
            }
          } catch {
            uiFailed = true;
          }
        } else {
          uiFailed = true;
        }

        // Handle UI_ORIGIN failures/source limits for APIs & pages seamlessly
        if (uiFailed || !upstreamRes || upstreamRes.status === 404) {
          // 1) DPP Quiz list failover (PW /api/tests/dpp-list -> /api/TopicInfo?ContentType=exercises)
          if (req.path === '/api/dpp-list') {
            const pwDppPath = mapUiApiRequestToPwPath('/api/dpp-list', targetUrl.search);
            const pwDppRes = await fetchPwWithAutoGuest(req, pwDppPath, cookies, extraSetCookies, {
              method: 'GET',
              timeoutMs: 15_000,
            });
            if (pwDppRes.ok) {
              upstreamRes = pwDppRes;
              fellBackToPw = true;
              uiFailed = false;
            } else {
              const batchId = String(req.query.batchId || req.query.BatchId || '');
              const subjectId = String(req.query.subjectId || req.query.batchSubjectId || req.query.SubjectId || '');
              const topicId = String(req.query.topicId || req.query.chapterId || req.query.TopicId || '');
              const tiPath = `/api/TopicInfo?BatchId=${encodeURIComponent(batchId)}&SubjectId=${encodeURIComponent(subjectId)}&TopicId=${encodeURIComponent(topicId)}&ContentType=exercises&Page=1`;
              const tiRes = await fetchPwWithAutoGuest(req, tiPath, cookies, extraSetCookies, {
                method: 'GET',
                timeoutMs: 10_000,
              });
              let tiJson = tiRes.ok ? ((await tiRes.json().catch(() => null)) as {data?: Array<Record<string, unknown>>} | null) : null;
              if ((!tiJson || !Array.isArray(tiJson.data) || tiJson.data.length === 0) && !isMarcoOriginDown()) {
                const mTi = await fetchMarcoJson<{data?: Array<Record<string, unknown>>}>(tiPath, '/study/batches', 7500).catch(
                  () => ({status: 0, data: null}),
                );
                if (mTi.data && Array.isArray(mTi.data.data) && mTi.data.data.length > 0) {
                  tiJson = mTi.data;
                }
              }
              const converted = convertExercisesToDppList(tiJson?.data);
              res.setHeader('Cache-Control', 'no-store, max-age=0');
              res.status(200).json({success: true, data: converted});
              return;
            }
          }

          // 2) DPP Quiz questions failover (stale cache -> PW /api/tests/start-dpp -> /api/tests/start -> /api/tests/instructions)
          if (req.path === '/api/batch-tests' && upstreamRes?.status === 404) {
            res.setHeader('Cache-Control', 'no-store, max-age=0');
            res.status(200).json({success: true, data: []});
            return;
          }

          if (req.path === '/api/dpp-tests') {
            const cachedQuiz = cachedDppTests.get(targetUrl.search);
            if (cachedQuiz) {
              res.setHeader('Content-Type', 'application/json; charset=utf-8');
              res.setHeader('Cache-Control', 'no-store, max-age=0');
              res.status(200).send(cachedQuiz);
              return;
            }
            const dppCandidates = [
              mapUiApiRequestToPwPath('/api/dpp-tests', targetUrl.search),
              `/api/tests/start${targetUrl.search}${targetUrl.search.includes('testSource=') ? '' : (targetUrl.search ? '&' : '?') + 'testSource=BATCH_QUIZ'}`,
              `/api/tests/instructions${targetUrl.search}`,
            ];
            for (const candPath of dppCandidates) {
              try {
                const candRes = await fetchPwWithAutoGuest(req, candPath, cookies, extraSetCookies, {
                  method: 'GET',
                  timeoutMs: 12_000,
                });
                if (candRes.ok) {
                  const txt = await candRes.text();
                  const parsed = JSON.parse(txt) as {success?: boolean; data?: unknown};
                  if (parsed?.success && parsed.data) {
                    const outTxt = rewriteNtJsonResponse(req.path, txt, proxyOrigin);
                    cacheDppTestJson(targetUrl.search, outTxt);
                    res.setHeader('Content-Type', 'application/json; charset=utf-8');
                    res.setHeader('Cache-Control', 'no-store, max-age=0');
                    res.status(200).send(outTxt);
                    return;
                  }
                }
              } catch {
                // Try next DPP endpoint
              }
            }
          }

          // 2b) Test instructions UI alias fallback (UI serves /api/test-instructions cleanly when PW returns 403/503)
          if (req.path === '/api/nexttoppers/test-instructions' || req.path === '/api/missionjeet/test-instructions') {
            try {
              const tiUiRes = await fetch(`${UI_ORIGIN}/api/test-instructions${targetUrl.search}`, {
                headers: {'user-agent': DEFAULT_UA, origin: UI_ORIGIN, referer: `${UI_ORIGIN}/study/batches`},
                signal: AbortSignal.timeout(10_000),
              });
              if (tiUiRes.ok) {
                upstreamRes = tiUiRes;
                fellBackToUi = true;
                uiFailed = false;
              }
            } catch {
              // Fall through to generic PW failover
            }
          }

          // 3) Generic mapped PW failover for batches, tests, slides, profile, progress, weekly-schedule
          if (uiFailed && shouldFallbackApiToPw(req.path)) {
            const pwMappedPath = mapUiApiRequestToPwPath(req.path, targetUrl.search);
            const pwRes = await fetchPwWithAutoGuest(req, pwMappedPath, cookies, extraSetCookies, {
              method,
              body: bodyPayload,
              timeoutMs: 25_000,
            });
            if (pwRes.ok || !upstreamRes || uiFailed || upstreamRes.status === 404 || upstreamRes.status === 403) {
              upstreamRes = pwRes;
              fellBackToPw = true;
              if (pwRes.ok) uiFailed = false;
            }
          }
        }

        // 4) Clean local JSON fallbacks so non-critical endpoints never break the client UI
        if (uiFailed || !upstreamRes || !upstreamRes.ok) {
          if (req.path === '/api/auth/serverInfo') {
            res.setHeader('Content-Type', 'application/json; charset=utf-8');
            res.setHeader('Cache-Control', 'no-store, max-age=0');
            res.status(200).send(cachedServerInfoJson || buildServerInfoFallbackJson());
            return;
          }
          if (req.path === '/api/player-notes') {
            res.status(200).json({success: true, data: []});
            return;
          }
          if (req.path === '/api/CheckTgStatus') {
            res.status(200).json({success: true, connected: true, verified: true});
            return;
          }
          if (req.path === '/api/AboutMe') {
            res.status(200).json({success: true, user: {name: 'Student', isGuest: true}, enrolledBatches: []});
            return;
          }
          if (req.path === '/api/progress') {
            res.status(200).json({success: true, items: {}});
            return;
          }
          if (req.path === '/api/enrollBatch' || req.path === '/api/UnenrollBatch') {
            res.status(200).json({success: true});
            return;
          }
        }
      }

      const isRscRequest = req.query._rsc !== undefined || req.headers.rsc === '1';

      if (
        method === 'GET' &&
        !usePwDirect &&
        !fellBackToPw &&
        !isRscRequest &&
        isFallbackUiPath(req.path) &&
        (!upstreamRes || uiFailed || upstreamRes.status >= 300)
      ) {
        const searchIdx = req.originalUrl.indexOf('?');
        const searchStr = searchIdx >= 0 ? req.originalUrl.slice(searchIdx) : '';
        const cachedRealHtml = getCachedUiHtml(proxyOrigin, req.path, searchStr);
        res.removeHeader('location');
        res.removeHeader('etag');
        res.removeHeader('last-modified');
        res.setHeader('Content-Type', 'text/html; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, max-age=0');
        res.status(200).send(cachedRealHtml || renderFallbackPageHtml(req.path, searchStr, cachedUiCssPaths));
        return;
      }

      if (isRscRequest && uiFailed) {
        const normRscPath = req.path.length > 1 ? req.path.replace(/\/+$/, '') : req.path;
        const staleRsc = rscCacheKey ? getCachedUiRsc(rscCacheKey) : null;
        if (staleRsc?.body) {
          res.setHeader('Content-Type', staleRsc.contentType || 'text/x-component; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store, max-age=0');
          res.status(200).send(staleRsc.body);
          return;
        }
        const rawRsc = uiRscCache.get(`raw|rsc:${normRscPath}`);
        if (rawRsc?.body) {
          res.setHeader('Content-Type', rawRsc.contentType || 'text/x-component; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store, max-age=0');
          res.status(200).send(rewriteNtHtmlOrRsc(rawRsc.body, proxyOrigin, false, normRscPath));
          return;
        }
        const searchIdx = req.originalUrl.indexOf('?');
        const searchStr = searchIdx >= 0 ? req.originalUrl.slice(searchIdx) : '';
        const cachedHtmlForNav = getCachedUiHtml(proxyOrigin, req.path, searchStr);
        if (cachedHtmlForNav) {
          // Returning HTML forces Next.js App Router to cleanly perform a full-page load instead of rendering a blank screen
          res.setHeader('Content-Type', 'text/html; charset=utf-8');
          res.setHeader('Cache-Control', 'no-store, max-age=0');
          res.status(200).send(cachedHtmlForNav);
          return;
        }
        res.status(404).json({success: false, message: 'RSC unavailable; fallback to full load'});
        return;
      }

      if (!upstreamRes) {
        res.status(502).json({success: false, message: 'Upstream temporarily unavailable'});
        return;
      }

      const effectiveOrigin = fellBackToMarco
        ? MARCO_ORIGIN
        : (usePwDirect && !fellBackToUi) || fellBackToPw
          ? PW_ORIGIN
          : UI_ORIGIN;
      const contentType = (upstreamRes.headers.get('content-type') || '').toLowerCase();
      const isHtml = contentType.includes('text/html');
      const isRsc = contentType.includes('text/x-component') || isRscRequest;
      const isJs = contentType.includes('javascript') || req.path.endsWith('.js') || req.path.endsWith('.mjs');
      const isJson = contentType.includes('application/json');
      const isStaticAsset = method === 'GET' && req.path.startsWith('/_next/static/');

      let preReadJsonText: string | null = null;
      if (PW_AUTH_MUTATING_PATHS.has(req.path) && !upstreamRes.ok && !isJson && upstreamRes.status >= 500) {
        res.setHeader('Cache-Control', 'no-store, max-age=0');
        res.status(502).json({
          success: false,
          code: 'UPSTREAM_AUTH_ERROR',
          message: 'Authentication server is temporarily unavailable. Please try again in a few seconds.',
        });
        return;
      }

      if (req.path === '/api/auth/verify-otp' && method === 'POST' && upstreamRes.ok) {
        const upstreamCookieList = extractSetCookieValues(upstreamRes);
        const rawAccessCookie = extractCookieByName(upstreamCookieList, 'accessToken');
        const cookieAccessVal = rawAccessCookie ? parseCookieValueFromSetHeader(rawAccessCookie, 'accessToken') : null;
        let verifySucceeded = true;
        let jsonAccessTok = '';
        let jsonRefreshTok = '';
        if (isJson) {
          preReadJsonText = await upstreamRes.text();
          try {
            const parsedVerify = JSON.parse(preReadJsonText) as {
              success?: boolean;
              ok?: boolean;
              accessToken?: string;
              access_token?: string;
              token?: string;
              refreshToken?: string;
              refresh_token?: string;
              data?: {
                accessToken?: string;
                access_token?: string;
                token?: string;
                refreshToken?: string;
                refresh_token?: string;
                user?: {accessToken?: string; access_token?: string};
              };
            };
            if (parsedVerify && (parsedVerify.success === false || parsedVerify.ok === false)) {
              verifySucceeded = false;
            }
            const rawAccess = String(
              parsedVerify?.accessToken ||
                parsedVerify?.access_token ||
                parsedVerify?.token ||
                parsedVerify?.data?.accessToken ||
                parsedVerify?.data?.access_token ||
                parsedVerify?.data?.token ||
                parsedVerify?.data?.user?.accessToken ||
                parsedVerify?.data?.user?.access_token ||
                '',
            ).trim();
            jsonAccessTok = rawAccess.replace(/^Bearer\s+/i, '').trim();
            const rawRefresh = String(
              parsedVerify?.refreshToken ||
                parsedVerify?.refresh_token ||
                parsedVerify?.data?.refreshToken ||
                parsedVerify?.data?.refresh_token ||
                '',
            ).trim();
            jsonRefreshTok = rawRefresh.replace(/^Bearer\s+/i, '').trim();
          } catch {
            // Keep verifySucceeded=true if upstream returned HTTP 2xx non-JSON
          }
        }
        if (verifySucceeded) {
          extraSetCookies.push(buildAuthCookieHeader('gb_user_auth', signUserAuthMarker(31536000), 31536000, isHttps));
          const effectiveAccessTok = cookieAccessVal || jsonAccessTok;
          if (effectiveAccessTok) {
            extraSetCookies.push(buildAuthCookieHeader('accessToken', effectiveAccessTok, 2592000, isHttps));
          }
          const rawRefreshCookie = extractCookieByName(upstreamCookieList, 'refreshToken');
          const cookieRefreshVal = rawRefreshCookie ? parseCookieValueFromSetHeader(rawRefreshCookie, 'refreshToken') : null;
          const effectiveRefreshTok = cookieRefreshVal || jsonRefreshTok;
          if (effectiveRefreshTok) {
            extraSetCookies.push(buildAuthCookieHeader('refreshToken', effectiveRefreshTok, 31536000, isHttps));
          }
          if (effectiveAccessTok) {
            lockInSharedAccount(
              {
                accessToken: effectiveAccessTok,
                refreshToken: effectiveRefreshTok || '',
                dv: cookies.get('dv') || cachedVerifySession?.dv || '',
                verifyValue: cookies.get('deltaverse_cf_verify') || cachedVerifySession?.verifyValue || '',
              },
              true,
            );
          }
        }
      }

      const stripAuthCookiesForVisitor =
        hasActiveSharedAccount() &&
        !isValidBrowserOwnerSession(cookies) &&
        !(req.path === '/api/auth/verify-otp' && method === 'POST');

      forwardResponseHeaders(
        upstreamRes,
        res,
        isHttps,
        proxyOrigin,
        effectiveOrigin,
        extraSetCookies,
        true,
        stripAuthCookiesForVisitor,
      );

      if (upstreamRes.status >= 300 && upstreamRes.status < 400) {
        res.status(upstreamRes.status).end();
        return;
      }

      if (isHtml || isRsc) {
        const allowBrowserCache = (htmlCacheable || Boolean(rscCacheKey)) && upstreamRes.ok;
        res.setHeader(
          'Cache-Control',
          allowBrowserCache ? 'private, max-age=60, stale-while-revalidate=600' : 'no-store, max-age=0',
        );
        res.removeHeader('etag');
        res.removeHeader('last-modified');
        const text = preReadHtmlText !== null ? preReadHtmlText : await upstreamRes.text();
        if (isHtml && !isRsc) extractAndCacheCssPaths(text);
        const rewrittenHtml = rewriteNtHtmlOrRsc(text, proxyOrigin, isHtml && !isRsc, req.path);
        if (method === 'GET' && isHtml && !isRsc && upstreamRes.ok && !isUiBlockedOrRateLimitedHtml(text)) {
          const searchIdx = req.originalUrl.indexOf('?');
          const searchStr = searchIdx >= 0 ? req.originalUrl.slice(searchIdx) : '';
          cacheUiHtml(`${proxyOrigin}|${normRoutePath}${searchStr}`, rewrittenHtml);
          if (searchStr) {
            cacheUiHtml(`${proxyOrigin}|${normRoutePath}`, rewrittenHtml);
          }
          const tplKey = getStaticUiTemplateKey(normRoutePath);
          if (tplKey && isRealNextHtml(text)) {
            uiHtmlCache.set(`raw|${tplKey}`, text);
          }
        } else if (method === 'GET' && isRsc && rscCacheKey && upstreamRes.ok && rewrittenHtml) {
          cacheUiRsc(rscCacheKey, rewrittenHtml, contentType || 'text/x-component');
          if (getStaticUiTemplateKey(normRoutePath) && text && !isUiBlockedOrRateLimitedHtml(text)) {
            uiRscCache.set(`raw|rsc:${normRoutePath}`, {body: text, contentType: contentType || 'text/x-component', at: Date.now()});
          }
        }
        res.status(upstreamRes.status).send(rewrittenHtml);
        return;
      }

      if (isJs) {
        res.setHeader('Cache-Control', isStaticAsset ? 'public, max-age=3600' : 'no-store, max-age=0');
        res.removeHeader('etag');
        res.removeHeader('last-modified');
        const text = await upstreamRes.text();
        const rewrittenJs = rewriteNtJsChunk(text, proxyOrigin, req.path);
        if (isStaticAsset && upstreamRes.ok) {
          cacheStaticAsset(`${proxyOrigin}|${req.originalUrl}`, Buffer.from(rewrittenJs, 'utf8'), contentType || 'application/javascript; charset=utf-8');
        }
        res.status(upstreamRes.status).send(rewrittenJs);
        return;
      }

      if (isJson) {
        res.setHeader(
          'Cache-Control',
          isCatalogGet && upstreamRes.ok ? 'private, max-age=120, stale-while-revalidate=600' : 'no-store, max-age=0',
        );
        const text = preReadJsonText !== null ? preReadJsonText : await upstreamRes.text();
        if (
          req.path === '/api/player-notes' &&
          method === 'GET' &&
          upstreamRes.status >= 500 &&
          text.includes('Cast to ObjectId failed')
        ) {
          res.status(200).json({success: true, data: []});
          return;
        }
        const rewrittenJson = rewriteNtJsonResponse(req.path, text, proxyOrigin);
        if (upstreamRes.ok) {
          if (isCatalogGet && apiCacheKey) {
            cacheApiResponse(apiCacheKey, rewrittenJson, contentType || 'application/json; charset=utf-8');
          }
          if (req.path === '/api/auth/serverInfo') {
            cachedServerInfoJson = rewrittenJson;
          } else if (req.path === '/api/dpp-tests') {
            cacheDppTestJson(targetUrl.search, rewrittenJson);
          } else if (req.path === '/api/BatchInfo') {
            try {
              const parsedBi = JSON.parse(rewrittenJson) as {
                data?: {subjects?: Array<Record<string, unknown>>};
                subjects?: Array<Record<string, unknown>>;
              };
              const biBatchId = String(req.query.BatchId || req.query.batchId || '').trim();
              const subs = parsedBi?.data?.subjects || parsedBi?.subjects || [];
              if (biBatchId && Array.isArray(subs) && subs.length > 0) {
                seedBatchSubjectsCache(biBatchId, subs);
                // Warm first 2 subjects gently via bounded queue so clicking a subject opens instantaneously
                for (const s of subs.slice(0, 2)) {
                  const sid = extractHex24(s);
                  if (sid) {
                    warmCatalogPathFromUi(
                      `/api/SubjectInfo?BatchId=${encodeURIComponent(biBatchId)}&SubjectId=${encodeURIComponent(sid)}`,
                      proxyOrigin,
                    );
                  }
                }
              }
            } catch {
              // Non-fatal cache seed
            }
          } else if (
            req.path === '/api/Schedule' ||
            req.path === '/api/TopicInfo' ||
            req.path === '/api/todays-schedule' ||
            req.path === '/api/weekly-schedule' ||
            req.path === '/api/weekly-schedules'
          ) {
            try {
              const parsedSched = JSON.parse(rewrittenJson) as Record<string, unknown>;
              const schedBatchId = String(req.query.BatchId || req.query.batchId || '').trim();
              const schedSubjId = String(req.query.SubjectId || req.query.subjectId || '').trim();
              const schedCid = String(req.query.ContentId || req.query.contentId || '').trim();
              const fallbackSub = isHex24(schedSubjId) && schedSubjId !== schedCid ? schedSubjId : '';
              seedScheduleMetaFromListJson(schedBatchId, fallbackSub, parsedSched);
              if (schedBatchId && schedCid) {
                const rawItems = parsedSched?.data;
                const itemList = Array.isArray(rawItems) ? rawItems : rawItems ? [rawItems] : [];
                for (const rawItem of itemList) {
                  if (rawItem && typeof rawItem === 'object') {
                    const rec = rawItem as Record<string, unknown>;
                    const itemId = String(rec._id || schedCid || '').trim();
                    if (itemId) seedScheduleMetaFromItem(schedBatchId, itemId, rec, fallbackSub);
                  }
                }
              }
            } catch {
              // Non-fatal cache seed
            }
          }
        }
        res.status(upstreamRes.status).send(rewrittenJson);
        return;
      }

      const rawStreamInnerUrl =
        req.path === '/api/stream-proxy' && typeof req.query.url === 'string' ? req.query.url.trim() : '';
      let manifestBaseUrl = targetUrl.toString();
      let manifestExtraParams: URLSearchParams | undefined;
      if (rawStreamInnerUrl) {
        try {
          const parsedInner = new URL(rawStreamInnerUrl);
          manifestBaseUrl = parsedInner.toString();
          manifestExtraParams = parsedInner.searchParams;
        } catch {
          // Keep targetUrl
        }
      }

      if (!isStaticAsset) {
        await streamMediaResponseToExpress(
          req,
          res,
          upstreamRes,
          new URL(manifestBaseUrl),
          proxyOrigin,
          manifestExtraParams,
        );
        return;
      }

      const buffer = Buffer.from(await upstreamRes.arrayBuffer());
      const manifestKind = sniffManifestKind(buffer.subarray(0, 4096).toString('utf8'));
      if (manifestKind === 'hls') {
        res.setHeader('Content-Type', 'application/vnd.apple.mpegurl; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, max-age=0');
        res.status(upstreamRes.status).send(
          rewriteHlsPlaylist(buffer.toString('utf8'), manifestBaseUrl, proxyOrigin, manifestExtraParams),
        );
        return;
      }
      if (manifestKind === 'dash') {
        res.setHeader('Content-Type', 'application/dash+xml; charset=utf-8');
        res.setHeader('Cache-Control', 'no-store, max-age=0');
        res.status(upstreamRes.status).send(rewriteDashManifest(buffer.toString('utf8'), manifestBaseUrl, proxyOrigin));
        return;
      }
      if (isStaticAsset && upstreamRes.ok) {
        res.setHeader('Cache-Control', 'public, max-age=3600');
        cacheStaticAsset(`${proxyOrigin}|${req.originalUrl}`, buffer, contentType || 'application/octet-stream');
      }
      res.status(upstreamRes.status).send(buffer);
    } catch (err) {
      if (!res.headersSent) {
        const message = err instanceof Error ? err.message : 'Proxy error';
        res.status(502).json({success: false, message});
      } else if (!res.writableEnded) {
        res.end();
      }
    }
  });

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, '0.0.0.0', () => {
    console.log(`${BRAND_NAME} 1:1 hybrid proxy listening on http://0.0.0.0:${port}`);
    void warmupCriticalStaticAssets();
  });
}

startServer();
