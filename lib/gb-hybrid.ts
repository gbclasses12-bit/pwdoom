export const UI_ORIGIN = 'https://gbstudynexttopper.vercel.app';
export const UI_HOST = 'gbstudynexttopper.vercel.app';
export const PW_ORIGIN = 'https://pw.delta-verse.xyz';
export const PW_HOST = 'pw.delta-verse.xyz';
export const MARCO_ORIGIN = 'https://web.pwmarco.xyz';
export const MARCO_HOST = 'web.pwmarco.xyz';

export const BRAND_NAME = 'PW DOOM';
export const TELEGRAM_URL = 'https://t.me/GBFreestudy';
export const TELEGRAM_HANDLE = 'GBFreestudy';
export const CONTACT_SUPPORT_URL = 'https://t.me/sarvottamji';
export const CONTACT_SUPPORT_HANDLE = 'sarvottamji';
export const ICON_PAGE_URL = '/assets/pw-doom-logo.jpeg';
export const ICON_DIRECT_URL = '/assets/pw-doom-logo.jpeg';
export const ICON_LOCAL_PATH = '/assets/pw-doom-logo.jpeg';
export const GB_MEDIA_PATH = '/api/gb-media';
export const GB_KEY_PATH = '/api/gb-key';

export const DEFAULT_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

export const HLS_SIGNING_QUERY_KEYS = [
  'Signature',
  'Key-Pair-Id',
  'Policy',
  'Expires',
  'token',
  'md5',
  'hdnts',
];

export const HLS_DVR_QUERY_KEYS = ['start', 'end'];

export function computeLiveStartEpochSec(startTime?: string | null, classActiveTime?: string | null): string {
  const activeMs = Date.parse(String(classActiveTime || '').trim());
  const schedMs = Date.parse(String(startTime || '').trim());
  const effectiveMs =
    Number.isFinite(activeMs) && activeMs > 0
      ? activeMs
      : Number.isFinite(schedMs) && schedMs > 0
        ? schedMs
        : 0;
  return effectiveMs > 0 ? String(Math.floor(effectiveMs / 1000)) : '';
}

export function sanitizeRedirectPath(raw: string | null | undefined): string {
  const val = String(raw || '').trim();
  if (!val || !val.startsWith('/') || val.startsWith('//') || val.startsWith('/\\')) {
    return '/study/batches';
  }
  const pathOnly = val.split('?')[0];
  if (pathOnly === '/' || pathOnly === '/auth' || pathOnly.startsWith('/api/')) {
    return '/study/batches';
  }
  return val;
}

export function unwrapCookieToken(raw: string | null | undefined): string {
  let val = String(raw || '').trim();
  if (!val) return '';
  if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
    val = val.slice(1, -1).trim();
  }
  if (val.includes('%')) {
    try {
      val = decodeURIComponent(val).trim();
    } catch {
      // Keep raw value if percent-decoding fails
    }
  }
  if (/^bearer\s+/i.test(val)) {
    val = val.replace(/^bearer\s+/i, '').trim();
  }
  return val;
}

function decodeBase64UrlUtf8(b64u: string): string {
  const b64 = b64u.replace(/-/g, '+').replace(/_/g, '/');
  const pad = b64.length % 4 === 0 ? '' : '='.repeat(4 - (b64.length % 4));
  const bin = atob(b64 + pad);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }
  return new TextDecoder('utf-8').decode(bytes);
}

export function decodeMarcoEnvelope<T = unknown>(obj: unknown): T {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return obj as T;
  const rec = obj as {v?: unknown; d?: unknown};
  if (rec.v !== '1' || typeof rec.d !== 'string') return obj as T;
  const dot = rec.d.indexOf('.');
  if (dot < 0) return obj as T;
  try {
    const salt = rec.d.slice(0, dot);
    const b64 = rec.d.slice(dot + 1);
    const bin = atob(b64);
    const bytes = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) {
      bytes[i] = bin.charCodeAt(bin.length - 1 - i);
    }
    const keyStr = `p9Wm4rc0::sEaLv1${salt}`;
    let h = 0x811c9dc5;
    for (let i = 0; i < keyStr.length; i++) {
      h ^= keyStr.charCodeAt(i);
      h = Math.imul(h, 0x1000193) >>> 0;
    }
    let n = h || 0x9e3779b9;
    const out = new Uint8Array(bytes.length);
    for (let i = 0; i < bytes.length; i++) {
      n ^= n << 13;
      n >>>= 0;
      n ^= n >>> 17;
      n ^= n << 5;
      n >>>= 0;
      out[i] = (bytes[i] ^ (n & 255)) & 255;
    }
    return JSON.parse(new TextDecoder('utf-8').decode(out)) as T;
  } catch {
    return obj as T;
  }
}

export function inspectUserAccessToken(
  rawToken: string | null | undefined,
): 'valid_jwt' | 'invalid_jwt' | 'opaque' | 'empty' {
  const token = unwrapCookieToken(rawToken);
  if (!token) return 'empty';
  const parts = token.split('.');
  if (parts.length < 2) return 'opaque';
  try {
    const payload = JSON.parse(decodeBase64UrlUtf8(parts[1])) as {
      exp?: number;
      isGuest?: boolean;
      guest?: boolean;
      userName?: string;
    };
    if (!payload || typeof payload !== 'object') return 'opaque';
    if (payload.isGuest === true || payload.guest === true || payload.userName === 'Guest User') {
      return 'invalid_jwt';
    }
    if (typeof payload.exp === 'number' && Number.isFinite(payload.exp)) {
      return payload.exp * 1000 > Date.now() + 30_000 ? 'valid_jwt' : 'invalid_jwt';
    }
    return 'valid_jwt';
  } catch {
    return 'opaque';
  }
}

export function isSameOriginRequest(reqOrigin: string | null | undefined, proxyOrigin: string): boolean {
  if (!reqOrigin) return true;
  if (reqOrigin === proxyOrigin) return true;
  try {
    const a = new URL(reqOrigin);
    const b = new URL(proxyOrigin);
    return a.hostname.toLowerCase() === b.hostname.toLowerCase() && (a.port || '') === (b.port || '');
  } catch {
    return false;
  }
}

export const HOP_BY_HOP_REQUEST_HEADERS = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-length',
  'accept-encoding',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-proto',
  'x-forwarded-port',
  'x-real-ip',
  'true-client-ip',
  'forwarded',
  'via',
  'cdn-loop',
  'cf-connecting-ip',
  'cf-ipcountry',
  'cf-ray',
  'cf-visitor',
  'cf-worker',
  'cf-ew-via',
]);

export const HOP_BY_HOP_RESPONSE_HEADERS = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
  'content-encoding',
  'content-length',
  'x-frame-options',
  'strict-transport-security',
  'cross-origin-opener-policy',
  'cross-origin-embedder-policy',
  'cross-origin-resource-policy',
  'nel',
  'report-to',
  'reporting-endpoints',
  'set-cookie',
]);

const HEX24_RE = /^[0-9a-f]{24}$/i;

export function isHex24(val: string | null | undefined): val is string {
  return typeof val === 'string' && HEX24_RE.test(val.trim());
}

export function extractHex24(val: unknown): string {
  if (!val) return '';
  if (typeof val === 'string') {
    const t = val.trim();
    return HEX24_RE.test(t) ? t : '';
  }
  if (typeof val === 'object') {
    const o = val as Record<string, unknown>;
    return (
      extractHex24(o.batchSubjectId) ||
      extractHex24(o._id) ||
      extractHex24(o.id) ||
      extractHex24(o.subjectId) ||
      ''
    );
  }
  return '';
}

export function parseIpv4Parts(ip: string): number[] | null {
  const m = ip.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return null;
  const parts = [Number(m[1]), Number(m[2]), Number(m[3]), Number(m[4])];
  if (parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return parts;
}

export function isIpLiteral(host: string): boolean {
  return Boolean(parseIpv4Parts(host)) || host.includes(':');
}

export function isPrivateOrReservedIp(rawIp: string): boolean {
  let ip = rawIp.trim().toLowerCase();
  if (ip.startsWith('[') && ip.endsWith(']')) {
    ip = ip.slice(1, -1);
  }
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) {
    ip = ip.slice(0, zoneIdx);
  }
  if (ip.startsWith('::ffff:')) {
    ip = ip.slice(7);
  }
  const parts = parseIpv4Parts(ip);
  if (parts) {
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 198 && (b === 18 || b === 19)) return true;
    if (a >= 224) return true;
    return false;
  }
  if (ip.includes(':')) {
    if (ip === '::' || ip === '::1') return true;
    if (ip.startsWith('fe8') || ip.startsWith('fe9') || ip.startsWith('fea') || ip.startsWith('feb')) return true;
    if (ip.startsWith('fc') || ip.startsWith('fd') || ip.startsWith('ff')) return true;
    return false;
  }
  return true;
}

export function isAllowedExternalMediaUrl(rawUrl: string): URL | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    if (!host) return null;
    if (
      host === 'localhost' ||
      host.endsWith('.localhost') ||
      host.endsWith('.local') ||
      host.endsWith('.internal') ||
      host === 'metadata.google.internal'
    ) {
      return null;
    }
    if (isIpLiteral(host) && isPrivateOrReservedIp(host)) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function isUnwantedBannerOrLogoUrl(raw: unknown): boolean {
  if (typeof raw !== 'string') return false;
  const s = raw.trim().toLowerCase();
  if (!s) return false;
  if (
    s.includes('yt0v1fcc') ||
    s.includes('file-000000008d1c8211a64b48d531d3d091') ||
    s.includes('v8cbjrg') ||
    s.includes('q3g9fgst') ||
    s.includes('0r7qc34v') ||
    s.includes('pwmarco') ||
    s.includes('pw-marco') ||
    s.includes('official_marco') ||
    s.includes('learnx') ||
    s.includes('/gb-icon.png') ||
    s.includes('gb_study_84f9063c') ||
    s === '/logo.png' ||
    s.endsWith('/logo.png') ||
    s.includes('/logo.png?') ||
    s === '/icon.png' ||
    s.endsWith('/icon.png') ||
    s === '/apple-icon.png' ||
    s.endsWith('/apple-icon.png') ||
    s === '/apple-touch-icon.png' ||
    s.endsWith('/apple-touch-icon.png')
  ) {
    return true;
  }
  // Third-party image hosts used for proxy/telegram banners instead of real PW batch posters
  if (
    s.includes('i.ibb.co/') ||
    s.includes('ibb.co/') ||
    s.includes('postimg.cc/') ||
    s.includes('catbox.moe/') ||
    s.includes('i.imgur.com/')
  ) {
    return true;
  }
  return false;
}

export function rewriteBrandAndOriginStrings(text: string, proxyOrigin: string): string {
  const escapedProxy = proxyOrigin.replace(/\//g, '\\/');
  const escapedIcon = ICON_LOCAL_PATH.replace(/\//g, '\\/');
  return text
    .replace(/https:\\\/\\\/gbstudynexttopper\.vercel\.app/g, escapedProxy)
    .replace(/https:\/\/gbstudynexttopper\.vercel\.app/g, proxyOrigin)
    .replace(/https:\\\/\\\/pw\.delta-verse\.xyz/g, escapedProxy)
    .replace(/https:\/\/pw\.delta-verse\.xyz/g, proxyOrigin)
    // Next.js RSC splits "https://i.ibb.co/V8CbjrG/image.png" right between "image" and ".png" across script tags
    .replace(
      /https:(?:\\\/\\\/|\/\/)i\.ibb\.co(?:\\\/|\/)V8CbjrG(?:\\\/|\/)image(?:"\]\)<\/script><script>self\.__next_f\.push\(\[1,"\.png)/gi,
      ICON_LOCAL_PATH,
    )
    .replace(/https:\\\/\\\/i\.ibb\.co\\\/V8CbjrG\\\/image\.png/gi, escapedIcon)
    .replace(/https:\/\/i\.ibb\.co\/V8CbjrG\/image\.png/gi, ICON_LOCAL_PATH)
    .replace(/https:\\\/\\\/i\.ibb\.co\\\/V8CbjrG\\\/image/gi, escapedIcon)
    .replace(/https:\/\/i\.ibb\.co\/V8CbjrG\/image/gi, ICON_LOCAL_PATH)
    .replace(/https:\\\/\\\/i\.ibb\.co\\\/YT0v1Fcc\\\/file-000000008d1c8211a64b48d531d3d091\.png/gi, escapedIcon)
    .replace(/https:\/\/i\.ibb\.co\/YT0v1Fcc\/file-000000008d1c8211a64b48d531d3d091\.png/gi, ICON_LOCAL_PATH)
    .replace(/https:(?:\\\/\\\/|\/\/)(?:i\.)?ibb\.co(?:\\\/|\/)YT0v1Fcc(?:\\\/|\/)[^\s"'<>\\)]*/gi, ICON_LOCAL_PATH)
    .replace(/https:\\\/\\\/i\.ibb\.co\\\/Q3g9fGSt\\\/1791541921524\.png/gi, ICON_LOCAL_PATH)
    .replace(/https:\/\/i\.ibb\.co\/Q3g9fGSt\/1791541921524\.png/gi, ICON_LOCAL_PATH)
    .replace(/\/gb-icon\.png/g, ICON_LOCAL_PATH)
    .replace(/("sidebarLogoUrl"\s*:\s*\\?")\\?\/logo\.png/gi, `$1${ICON_LOCAL_PATH}`)
    .replace(/Next Toppers - GB STUDY/gi, BRAND_NAME)
          .replace(/\bGB\s+STUDY\b/gi, BRAND_NAME)
    .replace(/\bGB\s+STUDY\b/gi, BRAND_NAME)
    .replace(/PW-MARCO/gi, BRAND_NAME)
    .replace(/@official_marco_22/gi, TELEGRAM_HANDLE)
    .replace(/official_marco_22/gi, TELEGRAM_HANDLE)
    .replace(/https:\/\/t\.me\/LearnX_9\/58/g, TELEGRAM_URL)
    .replace(/https:\/\/t\.me\/LearnX_9/g, TELEGRAM_URL)
    .replace(/LearnX_9\/58/g, TELEGRAM_HANDLE)
    .replace(/LearnX_9/g, TELEGRAM_HANDLE)
    .replace(/https:\/\/t\.me\/Mikkimeoww/g, CONTACT_SUPPORT_URL)
    .replace(/Mikkimeoww/g, CONTACT_SUPPORT_HANDLE)
    .replace(/https:\/\/t\.me\/delta_dv/g, TELEGRAM_URL)
    .replace(/https:\/\/telegram\.me\/delta_dv/g, TELEGRAM_URL)
    .replace(/@delta_dv/g, TELEGRAM_URL)
    .replace(/Delta Verse/g, BRAND_NAME)
    .replace(/DeltaVerse/g, BRAND_NAME);
}

const GB_LAYOUT_ENHANCER = `;(function(){try{if(typeof window==='undefined')return;var GB_ICON=${JSON.stringify(ICON_LOCAL_PATH)};var gbSessionState={checked:false,sharedAccount:true,isOwner:false};function isBadImg(s){if(!s||!s.trim())return true;var l=s.toLowerCase();return l.includes('undefined')||l.includes('null')||l.includes('/gb-icon.png')||l.includes('/logo.png')||l.includes('gb_study_84f9063c')||l.includes('yt0v1fcc')||l.includes('file-000000008d1c8211a64b48d531d3d091')||l.includes('v8cbjrg')||l.includes('q3g9fgst')||l.includes('0r7qc34v')||l.includes('i.ibb.co/')||l.includes('ibb.co/')||l.includes('postimg.cc/')||l.includes('catbox.moe/')||l.includes('i.imgur.com/')||l.includes('pwmarco')||l.includes('pw-marco')||l.includes('official_marco')||l.includes('learnx');}function loadGbSession(){if(gbSessionState.checked)return;gbSessionState.checked=true;try{fetch('/api/auth/session',{credentials:'include',cache:'no-store'}).then(function(r){return r.ok?r.json():null;}).then(function(j){if(j&&typeof j==='object'){gbSessionState.sharedAccount=Boolean(j.sharedAccount);gbSessionState.isOwner=Boolean(j.isOwner);fixSidebar();}}).catch(function(){});}catch(e){}}if(!window.__gbWoPatched&&typeof window.open==='function'){window.__gbWoPatched=1;var _wo=window.open.bind(window);window.open=function(u,t,f){var w=_wo(u,t,f);if(!w&&u&&typeof u==='string'&&u!=='about:blank'){try{var a=document.createElement('a');a.href=u;a.target='_blank';a.rel='noopener noreferrer';document.body.appendChild(a);a.click();a.remove();}catch(e){}}return w;};}function applyCleanStyle(){try{if(!document.querySelector('#gb-platform-clean')){var st=document.createElement('style');st.id='gb-platform-clean';st.textContent='a[data-gb-downloads="1"], #gb-downloads-btn, a[href*="download"], a[href*="zips"] { display: none !important; }';(document.head||document.documentElement).appendChild(st);}}catch(e){}}function fixSidebar(){try{var navs=document.querySelectorAll('nav');navs.forEach(function(nav){nav.querySelectorAll('a').forEach(function(a){var h=a.getAttribute('href')||'';var txt=(a.textContent||'').trim().toLowerCase();if(a.getAttribute('data-gb-downloads')==='1'||h.includes('download')||h.includes('zip')||txt.includes('platform zip')||txt.includes('download')){a.remove();}});var existingLogout=nav.querySelector('[data-gb-logout="1"]');if(gbSessionState.sharedAccount){if(existingLogout)existingLogout.remove();}else if(!existingLogout){var lb=document.createElement('button');lb.type='button';lb.setAttribute('data-gb-logout','1');lb.className='w-full flex items-center text-foreground gap-3 px-4 py-3 rounded-lg cursor-pointer text-sm transition-colors duration-200 hover:bg-red-500/15 text-red-500';lb.innerHTML='<svg xmlns="http://www.w3.org/2000/svg" width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" class="w-5 h-5 flex-shrink-0"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"></path><polyline points="16 17 21 12 16 7"></polyline><line x1="21" x2="9" y1="12" y2="12"></line></svg><span>Logout</span>';lb.onclick=async function(){try{await fetch('/api/auth/logout',{method:'POST',credentials:'include'});try{localStorage.removeItem('USER_DATA');}catch(e){}}catch(e){}window.location.href='/';};nav.appendChild(lb);}});var fb=document.querySelector('#gb-downloads-btn');if(fb)fb.remove();}catch(e){}}function swapImgToGb(img){img.removeAttribute('srcset');img.removeAttribute('data-nimg');if((img.getAttribute('src')||'')!==GB_ICON){img.setAttribute('src',GB_ICON);img.src=GB_ICON;}}function fixBanners(){try{if(document.title&&/next toppers|learnx|pw-marco|gb study/i.test(document.title)){document.title='PW DOOM';}document.querySelectorAll('link[rel*="icon"]').forEach(function(lk){var h=lk.getAttribute('href')||'';if(h!==GB_ICON){lk.setAttribute('href',GB_ICON);}});document.querySelectorAll('img').forEach(function(img){var s=img.getAttribute('src')||img.src||'';var ss=img.getAttribute('srcset')||'';var alt=(img.getAttribute('alt')||'').toLowerCase();var isChromeLogo=Boolean(img.closest('aside,header'))&&(alt.includes('logo')||alt.includes('gb study')||alt.includes('pw doom')||alt.includes('next toppers')||alt.includes('learnx'));if(isBadImg(s)||(ss&&isBadImg(ss))||isChromeLogo){swapImgToGb(img);}if(!img.dataset.gbErr){img.dataset.gbErr='1';img.addEventListener('error',function(){swapImgToGb(this);});}});}catch(e){}}function injectPoweredBy(){try{if(document.querySelector('[data-gb-powered="1"]'))return;var btns=document.querySelectorAll('button');for(var i=0;i<btns.length;i++){var t=(btns[i].textContent||'').trim().toLowerCase();if(t==='load more'||t==='loading...'){var wrap=btns[i].parentElement;if(wrap&&wrap.parentElement){var p=document.createElement('p');p.setAttribute('data-gb-powered','1');p.className='mt-3 text-center text-xs font-bold uppercase tracking-[0.16em] text-muted-foreground';p.textContent='POWERED BY PW DOOM';wrap.insertAdjacentElement('afterend',p);break;}}}}catch(e){}}function openPwAuthModal(){try{if(gbSessionState.sharedAccount&&!gbSessionState.isOwner)return;if(document.getElementById('gb-pw-auth-modal'))return;var ov=document.createElement('div');ov.id='gb-pw-auth-modal';ov.style.cssText='position:fixed;inset:0;z-index:99999;background:rgba(0,0,0,0.75);display:flex;align-items:center;justify-content:center;padding:16px;';var card=document.createElement('div');card.style.cssText='width:100%;max-width:380px;background:#111827;color:#f9fafb;border:1px solid rgba(255,255,255,0.14);border-radius:14px;padding:20px;font-family:system-ui,-apple-system,sans-serif;box-shadow:0 20px 50px rgba(0,0,0,0.5);';card.innerHTML='<div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:12px;"><h3 style="margin:0;font-size:16px;font-weight:700;">Sign in to Play Lectures</h3><button id="gb-pw-close" type="button" style="background:transparent;border:0;color:#9ca3af;font-size:20px;cursor:pointer;line-height:1;">&times;</button></div><p style="margin:0 0 12px;font-size:12px;color:#d1d5db;line-height:1.45;">Enter your 10-digit PW mobile number to receive OTP and unlock live + recorded lectures.</p><div id="gb-pw-step1"><input id="gb-pw-phone" type="tel" maxlength="10" placeholder="10-digit mobile number" style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #374151;background:#1f2937;color:#fff;font-size:14px;margin-bottom:10px;"/><button id="gb-pw-send" type="button" style="width:100%;padding:10px;border-radius:8px;border:0;background:#5a4bda;color:#fff;font-weight:600;font-size:14px;cursor:pointer;">Send OTP</button></div><div id="gb-pw-step2" style="display:none;"><input id="gb-pw-otp" type="text" inputmode="numeric" maxlength="6" placeholder="Enter OTP" style="width:100%;box-sizing:border-box;padding:10px 12px;border-radius:8px;border:1px solid #374151;background:#1f2937;color:#fff;font-size:14px;margin-bottom:10px;"/><button id="gb-pw-verify" type="button" style="width:100%;padding:10px;border-radius:8px;border:0;background:#16a34a;color:#fff;font-weight:600;font-size:14px;cursor:pointer;">Verify &amp; Play</button></div><div id="gb-pw-msg" style="margin-top:10px;font-size:12px;color:#fca5a5;"></div>';ov.appendChild(card);document.body.appendChild(ov);document.getElementById('gb-pw-close').onclick=function(){ov.remove();};var phoneEl=document.getElementById('gb-pw-phone'),otpEl=document.getElementById('gb-pw-otp'),msgEl=document.getElementById('gb-pw-msg'),step1=document.getElementById('gb-pw-step1'),step2=document.getElementById('gb-pw-step2');document.getElementById('gb-pw-send').onclick=async function(){var ph=(phoneEl.value||'').replace(/\\D/g,'');if(!/^[6-9]\\d{9}$/.test(ph)){msgEl.textContent='Enter a valid 10-digit mobile number.';return;}msgEl.style.color='#93c5fd';msgEl.textContent='Sending OTP...';try{var r=await fetch('/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'include',body:JSON.stringify({phoneNumber:ph,smsType:0})});var j=await r.json().catch(function(){return {};});if(!r.ok||!j.success)throw new Error(j.message||'Failed to send OTP');step1.style.display='none';step2.style.display='block';msgEl.style.color='#86efac';msgEl.textContent=j.message||'OTP sent!';otpEl.focus();}catch(err){msgEl.style.color='#fca5a5';msgEl.textContent=(err&&err.message)||'OTP send failed';}};document.getElementById('gb-pw-verify').onclick=async function(){var ph=(phoneEl.value||'').replace(/\\D/g,'');var otp=(otpEl.value||'').trim();if(otp.length<4){msgEl.style.color='#fca5a5';msgEl.textContent='Enter the OTP you received.';return;}msgEl.style.color='#93c5fd';msgEl.textContent='Verifying...';try{var r=await fetch('/api/auth/verify-otp',{method:'POST',headers:{'Content-Type':'application/json'},credentials:'include',body:JSON.stringify({phoneNumber:ph,otp:otp})});var j=await r.json().catch(function(){return {};});if(!r.ok||!j.success)throw new Error(j.message||'Invalid OTP');if(j.user){try{localStorage.setItem('USER_DATA',JSON.stringify(j.user));}catch(e){}}msgEl.style.color='#86efac';msgEl.textContent='Signed in! Reloading lecture...';setTimeout(function(){window.location.reload();},600);}catch(err){msgEl.style.color='#fca5a5';msgEl.textContent=(err&&err.message)||'Verification failed';}};}catch(e){}}window.__gbOpenPwAuth=openPwAuthModal;function checkWatchErrorAction(){try{if(gbSessionState.sharedAccount&&!gbSessionState.isOwner)return;var p=window.location.pathname||'';if(p.indexOf('/watch')!==0&&p.indexOf('/live')!==0)return;var btns=document.querySelectorAll('button');for(var i=0;i<btns.length;i++){var t=(btns[i].textContent||'').trim();if((t==='Try Again'||t==='Try again')&&!btns[i].parentElement.querySelector('[data-gb-pw-signin="1"]')){var boxTxt=(btns[i].parentElement.textContent||'');if(/unavailable|Stream API failed|Sign in|PW_AUTH_REQUIRED|VIDEO_VERIFICATION|AUTH_REQUIRED/i.test(boxTxt)){var b=document.createElement('button');b.type='button';b.setAttribute('data-gb-pw-signin','1');b.style.cssText='margin-left:8px;background:#5a4bda;color:#fff;padding:8px 16px;border-radius:9999px;font-size:13px;font-weight:600;border:0;cursor:pointer;';b.textContent='Sign in (PW OTP)';b.onclick=openPwAuthModal;btns[i].insertAdjacentElement('afterend',b);}}}}catch(e){}}function runAll(){loadGbSession();applyCleanStyle();fixSidebar();fixBanners();injectPoweredBy();checkWatchErrorAction();}function start(){if(window.__gbEnhancerOn)return;window.__gbEnhancerOn=1;runAll();setInterval(runAll,1000);}if(document.readyState==='complete'||document.readyState==='interactive'){setTimeout(start,250);}else{document.addEventListener('DOMContentLoaded',function(){setTimeout(start,250);},{once:true});window.addEventListener('load',function(){setTimeout(start,250);},{once:true});}}catch(e){}})();`;

export function rewriteNtHtmlOrRsc(body: string, proxyOrigin: string, isFullHtml: boolean, pathname = ''): string {
  let out = body;

  if (isFullHtml) {
    // Strip upstream edge-injected <head> scripts that aren't in React's tree (cause of React #418)
    out = out.replace(/<script>document\.querySelectorAll\([\s\S]*?\}\)\(\);<\/script>/g, '');
    out = out.replace(/<script[^>]*googletagmanager\.com\/gtm\.js[^>]*><\/script>/gi, '');
    out = out.replace(/<title>(?:Next Toppers - )?GB STUDY<\/title>/gi, `<title>${BRAND_NAME}</title>`);

    // Align SSR <aside> Batches link with /study/batches and active highlight matching 7891 M()
    const isBatchesRoute = pathname === '/study/batches' || pathname.startsWith('/study/batches/');
    out = out.replace(/<aside\b[\s\S]*?<\/aside>/, (asideHtml) =>
      asideHtml
        .replace('w-10 h-10 rounded-full dark:bg-foreground overflow-hidden', 'w-10 h-10 rounded-lg dark:bg-foreground overflow-hidden')
        .replace(
          /<a href="\/study\/nexttoppers">([\s\S]*?)<\/a>/,
          (_full, inner: string) => {
            const updatedInner = isBatchesRoute
              ? inner.replace('hover:bg-foreground/20 text-background', 'bg-foreground/90 !text-background')
              : inner;
            return `<a href="/study/batches">${updatedInner}</a>`;
          },
        ),
    );

    // Restore Batches link inside /contact SSR Resources & Links so it matches contact/page client JS (#418)
    out = out.replace(
      /(<a href="\/study"([^>]*)>Study Home<\/a>)(<a href="\/study\/mybatches")/g,
      '$1<a href="/study/batches"$2>Batches</a>$3',
    );

    // Strip SSR "Secure video access" Cloudflare gate on /watch and /live so it never flashes or blocks lectures
    if (out.includes('Secure video access')) {
      out = out.replace(
        /<main\b[^>]*>\s*<section\b[^>]*>[\s\S]*?Secure video access[\s\S]*?<\/section>\s*<\/main>/gi,
        '<div id="gb-video-boot" class="flex min-h-[65vh] items-center justify-center bg-background px-4 text-sm text-muted-foreground">Loading lecture...</div>',
      );
    }
  }

  out = rewriteBrandAndOriginStrings(out, proxyOrigin);
  return out;
}

export function rewriteNtJsChunk(body: string, proxyOrigin: string, pathname = ''): string {
  let out = rewriteBrandAndOriginStrings(body, proxyOrigin);

  // Sync sidebar array in 7891 chunk with upstream's 6-link SSR <aside> to prevent React #418 hydration mismatch
  out = out.replace(
    /\[\{icon:"study",text:"Study",href:"\/study"\},[\s\S]*?\{icon:"contact",text:"Contact Us",href:"\/contact"\}\]/,
    '[{icon:"study",text:"Study",href:"/study"},{icon:"nexttoppers",text:"Batches",href:"/study/batches"},{icon:"mybatches",text:"My Batches",href:"/study/mybatches"},{icon:"history",text:"History",href:"/history"},{icon:"telegram",text:"Join Telegram",href:o||"/contact"},{icon:"contact",text:"Contact Us",href:"/contact"}]',
  );
  out = out.replace(
    /className:"w-10 h-10 rounded-full dark:bg-foreground overflow-hidden"/g,
    'className:"w-10 h-10 rounded-lg dark:bg-foreground overflow-hidden"',
  );

  // Safe localStorage guards inside restricted third-party iframe previews
  out = out.replace(
    /let e=localStorage\.getItem\("USER_THEME"\);("LIGHT"===e\|\|"DARK"===e\|\|"SYSTEM"===e)\?(\w+)\(e\):localStorage\.setItem\("USER_THEME","SYSTEM"\)/g,
    'try{let e=localStorage.getItem("USER_THEME");($1)?$2(e):localStorage.setItem("USER_THEME","SYSTEM")}catch(e){}',
  );
  out = out.replace(
    'localStorage.setItem("USER_THEME",o)',
    '(()=>{try{localStorage.setItem("USER_THEME",o)}catch(e){}})()',
  );

  // Guard window.fetch override in watch/layout and live/layout when window.fetch has only a getter
  out = out.replace(
    /let ([a-zA-Z0-9_$]+)=window\.fetch;return window\.fetch=([\s\S]{10,1500}?),\(\)=>\{window\.fetch=\1\}/g,
    'let $1=window.fetch;try{window.fetch=$2}catch(err){}return()=>{try{window.fetch=$1}catch(err){}}',
  );

  // Guard popup window.open("", "_blank") when opening PDFs inside sandboxed iframes
  out = out.replace(
    /let ([a-zA-Z0-9_$]+)=window\.open\("","_blank"\);/g,
    'let $1=null;try{$1=window.open("","_blank")}catch(_){};',
  );

  // Anti-stall HLS.js configuration + automatic network/media/gap recovery (safe for mobile & WebView memory)
  out = out.replace(
    /new ([a-zA-Z0-9_$]+\.[a-zA-Z0-9_$]+)\(\{enableWorker:!0,lowLatencyMode:!0,maxBufferLength:180,maxMaxBufferLength:600,maxBufferSize:0x10000000,backBufferLength:30,highBufferWatchdogPeriod:2,xhrSetup:(\([^)]+\)=>[^}]+)\}\)/g,
    'new $1({enableWorker:!1,lowLatencyMode:!1,maxBufferLength:90,maxMaxBufferLength:240,maxBufferSize:75000000,backBufferLength:180,highBufferWatchdogPeriod:2,maxBufferHole:1.2,nudgeOffset:0.25,nudgeMaxRetry:15,maxFragLookUpTolerance:0.5,startFragPrefetch:!0,abrEwmaDefaultEstimate:1200000,abrBandWidthFactor:0.85,abrBandWidthUpFactor:0.65,manifestLoadingTimeOut:25000,manifestLoadingMaxRetry:6,manifestLoadingRetryDelay:600,levelLoadingTimeOut:25000,levelLoadingMaxRetry:6,levelLoadingRetryDelay:600,fragLoadingTimeOut:60000,fragLoadingMaxRetry:8,fragLoadingRetryDelay:500,fragLoadingMaxRetryTimeout:8000,xhrSetup:$2})',
  );
  out = out.replace(
    /([a-zA-Z0-9_$]+)\.on\(([a-zA-Z0-9_$]+\.[a-zA-Z0-9_$]+)\.Events\.ERROR,\((\w+),(\w+)\)=>\{\4\.fatal&&\(\4\.type===\2\.ErrorTypes\.NETWORK_ERROR\?\1\.startLoad\(\):\4\.type===\2\.ErrorTypes\.MEDIA_ERROR\?\1\.recoverMediaError\(\):([a-zA-Z0-9_$]+)\(!1\)\)\}\)/g,
    '((gbHls,gbCls,gbVid,gbSetWait)=>{let gbMe=0,gbLe=0,gbNe=0,gbStallCount=0,gbLastTime=-1;gbHls.on(gbCls.Events.FRAG_BUFFERED,()=>{gbMe=0;gbNe=0});gbHls.on(gbCls.Events.ERROR,($3,$4)=>{if(!$4)return;if($4.details==="bufferStalledError"||$4.details==="bufferNudgeOnStall"||$4.details==="bufferSeekOverHole"){if(!gbVid.paused&&gbVid.buffered&&gbVid.buffered.length){let ct=gbVid.currentTime;for(let bi=0;bi<gbVid.buffered.length;bi++){let bs=gbVid.buffered.start(bi),be=gbVid.buffered.end(bi);if(bs>ct&&bs-ct<2.5){gbVid.currentTime=bs+0.05;gbVid.play().catch(()=>{});break}}}return}if($4.fatal){if($4.type===gbCls.ErrorTypes.NETWORK_ERROR){if(gbNe<10){gbNe+=1;setTimeout(()=>{try{gbHls.startLoad();gbVid.play().catch(()=>{})}catch{}},Math.min(4000,500*gbNe))}else{gbSetWait(!1)}}else if($4.type===gbCls.ErrorTypes.MEDIA_ERROR){let now=Date.now();if(now-gbLe<15000)gbMe+=1;else gbMe=1;gbLe=now;if(gbMe>=2){try{gbHls.swapAudioCodec()}catch{}}try{gbHls.recoverMediaError();gbVid.play().catch(()=>{})}catch{}}else{gbSetWait(!1)}}});let gbWd=setInterval(()=>{try{if(!gbVid||gbVid.paused||gbVid.ended)return;let ct=gbVid.currentTime;if(gbVid.readyState<3&&Math.abs(ct-gbLastTime)<0.01){gbStallCount+=1;if(gbStallCount>=4&&gbVid.buffered&&gbVid.buffered.length){for(let bi=0;bi<gbVid.buffered.length;bi++){let bs=gbVid.buffered.start(bi),be=gbVid.buffered.end(bi);if(ct>=bs&&ct<be-0.2&&gbStallCount>=6){gbVid.currentTime=Math.min(be-0.1,ct+0.2);gbVid.play().catch(()=>{});gbStallCount=0;break}if(bs>ct&&bs-ct<3){gbVid.currentTime=bs+0.05;gbVid.play().catch(()=>{});gbStallCount=0;break}}}}else{gbStallCount=0;gbLastTime=ct}}catch{}},1500);gbHls.on(gbCls.Events.DESTROYING,()=>{clearInterval(gbWd)})})($1,$2,e,$5)',
  );

  // Anti-stall Shaka Player configuration + automatic streaming/network recovery for DASH lectures
  out = out.replace(
    /([a-zA-Z0-9_$]+)\.configure\(\{abr:\{enabled:!0\},\.\.\.\(null==([a-zA-Z0-9_$]+)\?void 0:\2\.clearKeys\)&&Object\.keys\(\2\.clearKeys\)\.length>0\?\{drm:\{clearKeys:\2\.clearKeys\}\}:\{\}\}\),(\1)\.addEventListener\("error",(\w+)=>\{console\.warn\("Shaka playback error:",\4\),([a-zA-Z0-9_$]+)\|\|([a-zA-Z0-9_$]+)\(null\)\}\)/g,
    '(()=>{let gbShkR=0,gbShkAt=0;$1.configure({abr:{enabled:!0,defaultBandwidthEstimate:1200000,bandwidthDowngradeTarget:0.85,bandwidthUpgradeTarget:0.7,switchInterval:4},streaming:{bufferingGoal:60,rebufferingGoal:2,bufferBehind:90,stallEnabled:!0,stallThreshold:1,stallSkip:0.25,gapDetectionThreshold:0.5,gapPadding:0.1,ignoreTextStreamFailures:!0,alwaysStreamText:!1,retryParameters:{maxAttempts:6,baseDelay:500,backoffFactor:1.5,fuzzFactor:0.3,timeout:45000}},manifest:{retryParameters:{maxAttempts:5,baseDelay:500,backoffFactor:1.5,fuzzFactor:0.3,timeout:30000}},...(null==$2?void 0:$2.clearKeys)&&Object.keys($2.clearKeys).length>0?{drm:{clearKeys:$2.clearKeys}}:{}}),$1.addEventListener("error",gbErrEvt=>{console.warn("Shaka playback error:",gbErrEvt);let now=Date.now();if(now-gbShkAt>20000)gbShkR=0;if(!$5&&gbShkR<6){gbShkR+=1;gbShkAt=now;setTimeout(()=>{if(!$5){try{$1.retryStreaming(0.5);e.play().catch(()=>{})}catch{}}},500)}else{$5||$6(null)}})})()',
  );

  // Fallback HLS.js worker/buffer rules for any remaining stream chunks
  out = out.replace(/enableWorker:!0/g, 'enableWorker:!1');
  out = out.replace(/lowLatencyMode:!0/g, 'lowLatencyMode:!1');
  out = out.replace(/backBufferLength:30(?=[,}])/g, 'backBufferLength:180');

  // Ensure /live stream requests preserve live=1 even when Referer header is stripped
  out = out.replace(
    /"\/api\/stream\/"\.concat\(encodeURIComponent\(([^)]+)\),"\/index\.m3u8\?batchId="\)\.concat\(encodeURIComponent\(([^)]+)\)\)/g,
    '"/api/stream/".concat(encodeURIComponent($1),"/index.m3u8?batchId=").concat(encodeURIComponent($2),"&live=1")',
  );

  // Bypass "Secure video access" Cloudflare Turnstile gate in watch/layout and live/layout
  // Render matching #gb-video-boot during initial hydration so SSR HTML matches 1:1 (no React #418),
  // then immediately mount e.children in useEffect.
  if (out.includes('Secure video access') && out.includes('/api/video-security/status')) {
    const replaced = out.replace(
      /([a-zA-Z_$]+)\.d\(([a-zA-Z_$]+),\{default:\(\)=>[a-zA-Z_$]+\}\);var ([a-zA-Z_$]+)=\1\((\d+)\),([a-zA-Z_$]+)=\1\((\d+)\)[\s\S]*?(?=\},\d+:\()/g,
      '$1.d($2,{default:()=>gbPass});var $3=$1($4),$5=$1($6);function gbPass(e){let[m,s]=(0,$5.useState)(!1);return(0,$5.useEffect)(()=>{s(!0)},[]),m?e.children:(0,$3.jsx)("div",{id:"gb-video-boot",className:"flex min-h-[65vh] items-center justify-center bg-background px-4 text-sm text-muted-foreground",children:"Loading lecture..."})}',
    );
    if (replaced !== out) {
      out = replaced;
    } else {
      out = out
        .replace(/useState\)\("checking"\)/g, 'useState)("verified")')
        .replace(/useState\)\(!1\)/g, 'useState)(!0)')
        .replace(/return\s+\w+\?\(0,\w+\.jsxs\)\(\w+\.Fragment,\{children:\[(\w+),"verified"!==\w+&&\w+\]\}:\w+/g, 'return $1');
    }
  }

  // Render "POWERED BY PW DOOM" directly below the Load More button on the Batches page
  out = out.replace(
    /(\w+)&&\(0,(\w+)\.jsx\)\("div",\{className:"flex justify-center mt-4",children:\(0,\2\.jsx\)\(([^,]+),\{variant:"outline",onClick:(\(\)=>\{[^}]*\}|[^,]+),disabled:(\w+),children:\5\?"Loading\.\.\.":"Load More"\}\)\}\)/g,
    '$1&&(0,$2.jsxs)("div",{className:"flex flex-col items-center justify-center gap-3 mt-4",children:[(0,$2.jsx)($3,{variant:"outline",onClick:$4,disabled:$5,children:$5?"Loading...":"Load More"}),(0,$2.jsx)("p",{"data-gb-powered":"1",className:"text-xs font-bold uppercase tracking-[0.16em] text-muted-foreground text-center",children:"POWERED BY PW DOOM"})]})',
  );

  if (pathname.includes('/chunks/app/layout-')) {
    out = `${GB_LAYOUT_ENHANCER}\n${out}`;
  }

  return out;
}

const UNWANTED_IMAGE_KEYS = new Set([
  'batchImage',
  'previewImage',
  'thumbnail',
  'banner',
  'sidebarLogoUrl',
  'logoUrl',
  'logo',
  'icon',
  'iconUrl',
  'image',
]);

function sanitizeBrandAndImageFields(node: unknown, depth = 0): boolean {
  if (!node || typeof node !== 'object' || depth > 8) return false;
  let changed = false;
  if (Array.isArray(node)) {
    for (const item of node) {
      if (sanitizeBrandAndImageFields(item, depth + 1)) changed = true;
    }
    return changed;
  }
  const obj = node as Record<string, unknown>;
  for (const [k, v] of Object.entries(obj)) {
    if (UNWANTED_IMAGE_KEYS.has(k)) {
      if (typeof v === 'string') {
        if ((k === 'sidebarLogoUrl' || k === 'logoUrl') && !v.trim()) {
          obj[k] = ICON_LOCAL_PATH;
          changed = true;
        } else if (isUnwantedBannerOrLogoUrl(v)) {
          obj[k] = ICON_LOCAL_PATH;
          changed = true;
        }
      } else if (v && typeof v === 'object' && !Array.isArray(v)) {
        const imgObj = v as Record<string, unknown>;
        const combined = `${String(imgObj.baseUrl || '')}${String(imgObj.key || '')}`;
        if (combined && isUnwantedBannerOrLogoUrl(combined)) {
          imgObj.baseUrl = '';
          imgObj.key = ICON_LOCAL_PATH;
          changed = true;
        }
      }
    } else if (typeof v === 'string' && (k === 'byName' || k === 'webName' || k === 'sidebarTitle')) {
      if (/pw-marco|pwmarco|official_marco|learnx|next toppers|gb study/i.test(v)) {
        obj[k] = v
          .replace(/Next Toppers - GB STUDY/gi, BRAND_NAME)
          .replace(/PW-MARCO/gi, BRAND_NAME)
          .replace(/pwmarco/gi, BRAND_NAME)
          .replace(/@?official_marco_22/gi, TELEGRAM_HANDLE)
          .replace(/LearnX_9/gi, TELEGRAM_HANDLE);
        changed = true;
      }
    } else if (v && typeof v === 'object') {
      if (sanitizeBrandAndImageFields(v, depth + 1)) changed = true;
    }
  }
  return changed;
}

export function rewriteNtJsonResponse(pathname: string, body: string, proxyOrigin: string): string {
  const rewritten = rewriteBrandAndOriginStrings(body, proxyOrigin);
  try {
    const data = JSON.parse(rewritten) as Record<string, unknown>;

    if (pathname === '/api/auth/serverInfo') {
      data.webName = BRAND_NAME;
      data.sidebarTitle = BRAND_NAME;
      data.sidebarLogoUrl = ICON_LOCAL_PATH;
      data.tg_channel = TELEGRAM_URL;
      data.tg_username = TELEGRAM_HANDLE;
      data.tg_bot = CONTACT_SUPPORT_HANDLE;
      return JSON.stringify(data);
    }

    if (pathname === '/api/AboutMe' && typeof data === 'object' && data !== null) {
      const stripPrivateFields = (obj: Record<string, unknown>) => {
        delete obj.phone;
        delete obj.phoneNumber;
        delete obj.mobile;
        delete obj.mobileNumber;
        delete obj.email;
        delete obj.accessToken;
        delete obj.access_token;
        delete obj.refreshToken;
        delete obj.refresh_token;
        delete obj.token;
      };
      stripPrivateFields(data);
      if (data.user && typeof data.user === 'object' && !Array.isArray(data.user)) {
        stripPrivateFields(data.user as Record<string, unknown>);
      }
      if (data.data && typeof data.data === 'object' && !Array.isArray(data.data)) {
        stripPrivateFields(data.data as Record<string, unknown>);
      }
      sanitizeBrandAndImageFields(data);
      return JSON.stringify(data);
    }

    let changed = sanitizeBrandAndImageFields(data);

    if (
      (pathname === '/api/AllBatches' || pathname === '/api/searchBatch' || pathname === '/api/deep-search') &&
      typeof data === 'object' &&
      data !== null
    ) {
      if (Array.isArray(data.data) && !Array.isArray(data.batches)) {
        data.batches = data.data;
        changed = true;
      }
      if (Array.isArray(data.batches) && !Array.isArray(data.data)) {
        data.data = data.batches;
        changed = true;
      }
      if (typeof data.totalItems === 'number' && typeof data.total !== 'number') {
        data.total = data.totalItems;
        changed = true;
      }
      if (typeof data.total === 'number' && typeof data.totalItems !== 'number') {
        data.totalItems = data.total;
        changed = true;
      }
      const list = Array.isArray(data.batches) ? data.batches : [];
      const totalNum = typeof data.total === 'number' ? data.total : list.length;
      const ps = typeof data.pageSize === 'number' && data.pageSize > 0 ? data.pageSize : 20;
      if (list.length >= 15 && ps === 20 && totalNum > 0) {
        const expectedPages = Math.max(1, Math.ceil(totalNum / 20));
        if (data.totalPages !== expectedPages) {
          data.totalPages = expectedPages;
          changed = true;
        }
        if (data.pageSize !== 20) {
          data.pageSize = 20;
          changed = true;
        }
      }
    }

    if (changed) return JSON.stringify(data);
  } catch {
    // Non-JSON or malformed JSON passes through cleanly
  }
  return rewritten;
}

export function rewriteCspHeader(csp: string): string {
  return csp
    .replace(/frame-ancestors[^;]*(;|$)/gi, '')
    .replace(/img-src\s+/gi, 'img-src https://i.ibb.co https://ibb.co ')
    .replace(/style-src\s+/gi, "style-src 'unsafe-inline' https://fonts.googleapis.com ")
    .replace(/font-src\s+/gi, 'font-src https://fonts.gstatic.com ')
    .trim();
}

export function isUiBlockedOrRateLimitedHtml(text: string): boolean {
  if (!text) return true;
  const lower = text.toLowerCase();
  if (
    lower.includes('vercel security checkpoint') ||
    lower.includes('deployment_paused') ||
    lower.includes('deployment_disabled') ||
    lower.includes('too many requests') ||
    lower.includes('rate limit') ||
    lower.includes('source limit') ||
    lower.includes('bandwidth limit') ||
    lower.includes('usage limit') ||
    lower.includes('access denied') ||
    lower.includes('just a moment...') ||
    lower.includes('cf-browser-verification')
  ) {
    return true;
  }
  if (!lower.includes('/_next/static/') && !lower.includes('__next_f')) {
    return true;
  }
  return false;
}

export function buildServerInfoFallbackJson(): string {
  return JSON.stringify({
    success: true,
    webName: BRAND_NAME,
    sidebarTitle: BRAND_NAME,
    sidebarLogoUrl: ICON_LOCAL_PATH,
    tg_channel: TELEGRAM_URL,
    tg_username: TELEGRAM_HANDLE,
    tg_bot: CONTACT_SUPPORT_HANDLE,
    isDirectLoginOpen: true,
    authEnabled: false,
  });
}

export function shouldRouteApiToPwDirect(pathname: string): boolean {
  return (
    pathname === '/api/AllBatches' ||
    pathname === '/api/searchBatch' ||
    pathname === '/api/deep-search' ||
    pathname === '/api/BatchInfo' ||
    pathname === '/api/SubjectInfo' ||
    pathname === '/api/TopicInfo' ||
    pathname === '/api/Schedule' ||
    pathname === '/api/GetPdf' ||
    pathname === '/api/todays-schedule' ||
    pathname === '/api/weekly-schedule' ||
    pathname === '/api/weekly-schedules' ||
    pathname === '/api/get-user-details-list' ||
    pathname === '/api/stream-proxy' ||
    pathname === '/api/play/m3u8' ||
    pathname.startsWith('/api/stream-side/') ||
    pathname === '/api/get-video-url' ||
    pathname === '/api/get-otp' ||
    pathname === '/api/guest/create' ||
    pathname === '/api/guest/check-session' ||
    pathname === '/api/auth/login' ||
    pathname === '/api/auth/verify-otp' ||
    pathname === '/api/auth/resend-otp' ||
    pathname === '/api/auth/logout' ||
    pathname.startsWith('/api/verify/') ||
    pathname.startsWith('/api/tests/') ||
    pathname.startsWith('/api/aura-media/')
  );
}

export function shouldFallbackApiToPw(pathname: string): boolean {
  return (
    pathname === '/pdf-viewer' ||
    pathname.startsWith('/pdf-viewer/') ||
    pathname === '/api/auth/serverInfo' ||
    pathname === '/api/AboutMe' ||
    pathname === '/api/progress' ||
    pathname === '/api/xp-leaderboard' ||
    pathname === '/api/weekly-schedule' ||
    pathname === '/api/weekly-schedules' ||
    pathname === '/api/dpp-list' ||
    pathname === '/api/dpp-tests' ||
    pathname === '/api/batch-tests' ||
    pathname === '/api/test-instructions' ||
    pathname === '/api/slides' ||
    pathname === '/api/khazana' ||
    pathname === '/api/get-khazana-subject-details' ||
    pathname === '/api/nexttoppers/test-instructions' ||
    pathname === '/api/nexttoppers/test-data' ||
    pathname === '/api/missionjeet/test-instructions' ||
    pathname === '/api/missionjeet/test-data'
  );
}

export function mapUiApiRequestToPwPath(pathname: string, rawSearch = ''): string {
  const inParams = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch);

  if (pathname === '/api/weekly-schedules') {
    const out = new URLSearchParams(inParams);
    if (!out.has('BatchId') && out.get('batchId')) out.set('BatchId', out.get('batchId')!);
    if (!out.has('StartDate') && out.get('startDate')) out.set('StartDate', out.get('startDate')!);
    if (!out.has('EndDate') && out.get('endDate')) out.set('EndDate', out.get('endDate')!);
    return `/api/weekly-schedule?${out.toString()}`;
  }

  if (pathname === '/api/dpp-list') {
    const out = new URLSearchParams();
    const batchId = inParams.get('batchId') || inParams.get('BatchId') || '';
    const subjectId = inParams.get('subjectId') || inParams.get('batchSubjectId') || inParams.get('SubjectId') || '';
    const topicId = inParams.get('topicId') || inParams.get('chapterId') || inParams.get('TopicId') || '';
    if (batchId) out.set('batchId', batchId);
    if (subjectId) out.set('subjectId', subjectId);
    if (topicId) out.set('topicId', topicId);
    out.set('dppType', inParams.get('dppType') || 'ALL');
    out.set('page', inParams.get('page') || '1');
    out.set('limit', inParams.get('limit') || '20');
    return `/api/tests/dpp-list?${out.toString()}`;
  }

  if (pathname === '/api/batch-tests') {
    return `/api/tests/list${rawSearch}`;
  }

  if (
    pathname === '/api/test-instructions' ||
    pathname === '/api/nexttoppers/test-instructions' ||
    pathname === '/api/missionjeet/test-instructions'
  ) {
    return `/api/tests/instructions${rawSearch}`;
  }

  if (pathname === '/api/dpp-tests') {
    const out = new URLSearchParams(inParams);
    if (!out.has('testSource')) out.set('testSource', 'BATCH_QUIZ');
    return `/api/tests/start-dpp?${out.toString()}`;
  }

  if (pathname === '/api/nexttoppers/test-data' || pathname === '/api/missionjeet/test-data') {
    const out = new URLSearchParams(inParams);
    if (!out.has('testId') && out.get('testid')) out.set('testId', out.get('testid')!);
    return `/api/tests/start?${out.toString()}`;
  }

  if (pathname === '/api/slides') {
    const out = new URLSearchParams(inParams);
    if (!out.has('videoId')) {
      const fallbackVid = out.get('scheduleId') || out.get('childId') || '';
      if (fallbackVid) out.set('videoId', fallbackVid);
    }
    return `/api/slides?${out.toString()}`;
  }

  return `${pathname}${rawSearch}`;
}

export function shouldFallbackPwToUi(pathname: string): boolean {
  return (
    pathname === '/api/AllBatches' ||
    pathname === '/api/searchBatch' ||
    pathname === '/api/BatchInfo' ||
    pathname === '/api/SubjectInfo' ||
    pathname === '/api/TopicInfo' ||
    pathname === '/api/Schedule' ||
    pathname === '/api/GetPdf' ||
    pathname === '/api/todays-schedule' ||
    pathname === '/api/weekly-schedule' ||
    pathname === '/api/weekly-schedules' ||
    pathname === '/api/get-user-details-list' ||
    pathname === '/api/tests/list' ||
    pathname === '/api/tests/dpp-list' ||
    pathname === '/api/tests/instructions' ||
    pathname === '/api/tests/start-dpp'
  );
}

export function mapPwApiRequestToUiPath(pathname: string, rawSearch = ''): string {
  const inParams = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch);

  if (pathname === '/api/tests/list') {
    return `/api/batch-tests${rawSearch}`;
  }
  if (pathname === '/api/tests/instructions') {
    return `/api/test-instructions${rawSearch}`;
  }
  if (pathname === '/api/tests/start-dpp') {
    return `/api/dpp-tests${rawSearch}`;
  }
  if (pathname === '/api/tests/dpp-list' || pathname === '/api/dpp-list') {
    const out = new URLSearchParams();
    const batchId = inParams.get('batchId') || inParams.get('BatchId') || '';
    const subjectId = inParams.get('batchSubjectId') || inParams.get('subjectId') || inParams.get('SubjectId') || '';
    const topicId = inParams.get('chapterId') || inParams.get('topicId') || inParams.get('TopicId') || '';
    if (batchId) out.set('batchId', batchId);
    if (subjectId) out.set('batchSubjectId', subjectId);
    if (topicId) out.set('chapterId', topicId);
    return `/api/dpp-list?${out.toString()}`;
  }
  if (pathname === '/api/searchBatch') {
    const out = new URLSearchParams(inParams);
    if (!out.get('query')) {
      const q = out.get('name') || out.get('q') || out.get('search') || '';
      if (q) out.set('query', q);
    }
    return `/api/searchBatch?${out.toString()}`;
  }
  if (pathname === '/api/weekly-schedule') {
    return `/api/weekly-schedules${rawSearch}`;
  }
  return `${pathname}${rawSearch}`;
}

export function shouldFallbackPwToMarco(pathname: string): boolean {
  return (
    pathname === '/api/AllBatches' ||
    pathname === '/api/searchBatch' ||
    pathname === '/api/deep-search' ||
    pathname === '/api/BatchInfo' ||
    pathname === '/api/SubjectInfo' ||
    pathname === '/api/TopicInfo' ||
    pathname === '/api/Schedule' ||
    pathname === '/api/GetPdf' ||
    pathname === '/api/todays-schedule' ||
    pathname === '/api/weekly-schedule' ||
    pathname === '/api/weekly-schedules' ||
    pathname === '/api/get-user-details-list' ||
    pathname === '/api/AboutMe'
  );
}

export function mapPwApiRequestToMarcoPath(pathname: string, rawSearch = ''): string {
  const inParams = new URLSearchParams(rawSearch.startsWith('?') ? rawSearch.slice(1) : rawSearch);

  if (pathname === '/api/searchBatch') {
    const out = new URLSearchParams(inParams);
    if (!out.get('name')) {
      const q = out.get('query') || out.get('q') || out.get('search') || '';
      if (q) out.set('name', q);
    }
    return `/api/searchBatch?${out.toString()}`;
  }

  if (pathname === '/api/deep-search') {
    const out = new URLSearchParams();
    const q = inParams.get('q') || inParams.get('query') || inParams.get('name') || inParams.get('search') || '';
    const page = inParams.get('page') || '1';
    const size = inParams.get('size') || '20';
    out.set('q', q);
    out.set('page', page);
    out.set('size', size);
    return `/api/deep-search?${out.toString()}`;
  }

  if (pathname === '/api/BatchInfo') {
    const out = new URLSearchParams(inParams);
    if (!out.get('BatchId') && out.get('batchId')) {
      out.set('BatchId', out.get('batchId')!);
      out.delete('batchId');
    }
    if (!out.get('Type')) {
      const t = out.get('type');
      out.set('Type', t || 'details');
      out.delete('type');
    }
    return `/api/BatchInfo?${out.toString()}`;
  }

  if (pathname === '/api/SubjectInfo') {
    const out = new URLSearchParams(inParams);
    if (!out.get('BatchId') && out.get('batchId')) {
      out.set('BatchId', out.get('batchId')!);
      out.delete('batchId');
    }
    if (!out.get('SubjectId') && out.get('subjectId')) {
      out.set('SubjectId', out.get('subjectId')!);
      out.delete('subjectId');
    }
    if (!out.get('Page')) {
      const p = out.get('page');
      out.set('Page', p || '1');
      out.delete('page');
    }
    return `/api/SubjectInfo?${out.toString()}`;
  }

  if (pathname === '/api/TopicInfo') {
    const out = new URLSearchParams(inParams);
    if (!out.get('BatchId') && out.get('batchId')) {
      out.set('BatchId', out.get('batchId')!);
      out.delete('batchId');
    }
    if (!out.get('SubjectId') && out.get('subjectId')) {
      out.set('SubjectId', out.get('subjectId')!);
      out.delete('subjectId');
    }
    if (!out.get('TopicId')) {
      const tid = out.get('topicId') || out.get('chapterId') || out.get('ChapterId');
      if (tid) out.set('TopicId', tid);
      out.delete('topicId');
      out.delete('chapterId');
      out.delete('ChapterId');
    }
    if (!out.get('ContentType')) {
      const ct = out.get('contentType') || out.get('type') || out.get('Type');
      if (ct) out.set('ContentType', ct);
      out.delete('contentType');
      out.delete('type');
      out.delete('Type');
    }
    if (!out.get('Page')) {
      const p = out.get('page');
      out.set('Page', p || '1');
      out.delete('page');
    }
    return `/api/TopicInfo?${out.toString()}`;
  }

  if (pathname === '/api/todays-schedule') {
    const out = new URLSearchParams(inParams);
    if (!out.get('batchId') && out.get('BatchId')) {
      out.set('batchId', out.get('BatchId')!);
    }
    return `/api/todays-schedule?${out.toString()}`;
  }

  if (pathname === '/api/weekly-schedules') {
    const out = new URLSearchParams(inParams);
    if (!out.has('BatchId') && out.get('batchId')) out.set('BatchId', out.get('batchId')!);
    if (!out.has('StartDate') && out.get('startDate')) out.set('StartDate', out.get('startDate')!);
    if (!out.has('EndDate') && out.get('endDate')) out.set('EndDate', out.get('endDate')!);
    return `/api/weekly-schedule?${out.toString()}`;
  }

  return `${pathname}${rawSearch}`;
}

export function isValidAesKeyHex(raw: string | null | undefined): boolean {
  return /^[0-9a-f]{32}$/i.test(String(raw || '').trim());
}

export function isPenpencilHlsKeyUri(uri: string): boolean {
  return /get-hls-key/i.test(uri) || /api\.penpencil\.co\/v1\/videos\//i.test(uri);
}

export function unwrapProxyMediaUrl(rawUrl: string): {url: string; keyHex: string} | null {
  try {
    const parsed = new URL(rawUrl);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (!/^\/api\/stream\/[^/]+\/proxy$/i.test(parsed.pathname)) return null;
    const innerRaw = parsed.searchParams.get('url') || '';
    if (!innerRaw) return null;
    const innerParsed = isAllowedExternalMediaUrl(innerRaw);
    if (!innerParsed) return null;
    // Only unwrap nested HLS playlists directly (keep segments on prefix fast-path automatically)
    if (!/\.m3u8(?:[?#]|$)/i.test(innerParsed.pathname)) return null;
    const rawKey = String(parsed.searchParams.get('key') || '').trim().toLowerCase();
    const keyHex = isValidAesKeyHex(rawKey) ? rawKey : '';
    return {url: innerParsed.toString(), keyHex};
  } catch {
    return null;
  }
}

export function isCloudflareChallengeResponse(
  status: number,
  bodySample: string,
  cfMitigatedHeader?: string | null,
): boolean {
  if (cfMitigatedHeader && /challenge/i.test(cfMitigatedHeader)) return true;
  if (status !== 403 && status !== 503) return false;
  const lower = bodySample.toLowerCase();
  return (
    lower.includes('just a moment...') ||
    lower.includes('cf-browser-verification') ||
    lower.includes('challenge-platform') ||
    lower.includes('enable javascript and cookies')
  );
}

export function convertExercisesToDppList(items: Array<Record<string, unknown>> | null | undefined): unknown[] {
  const converted: unknown[] = [];
  if (!Array.isArray(items)) return converted;
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    if (item.dppQuizDetails) {
      converted.push(item);
      continue;
    }
    const exList = Array.isArray(item.exerciseIds) ? (item.exerciseIds as Array<Record<string, unknown>>) : [];
    for (const ex of exList) {
      const contents = Array.isArray(ex.content) ? (ex.content as Array<Record<string, unknown>>) : [];
      const content = contents[0] || {};
      const det = (content.exerciseDetails as Record<string, unknown> | undefined) || {};
      const exId = String(content.exerciseId || det._id || ex._id || '');
      if (!exId) continue;
      converted.push({
        _id: item._id,
        type: 'DPP_QUIZ',
        topic: item.topic || ex.title,
        dppQuizDetails: {
          scheduleId: item._id,
          contentId: content._id || '',
          test: {
            _id: exId,
            name: ex.title || item.topic || 'DPP Quiz',
            totalQuestions: det.totalQuestions || 0,
            totalMarks: det.totalMarks || 0,
            maxDuration: det.maxDuration || 30,
          },
        },
      });
    }
  }
  return converted;
}

