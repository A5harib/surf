// surf fetch: an HTTP call made by the page itself, with fetch() inside the current tab.
//
// surf request (src/net.js) goes out through Playwright's own HTTP stack: same cookies, different TLS and
// header fingerprint, no page headers. surf fetch runs in the tab, so the site sees exactly what its own
// scripts send: the browser's TLS, cookies (credentials: 'include'), Origin, Referer and sec-fetch headers.
// On top of that it adds the app headers a site's own XHRs carry when the page has them and the caller did not
// set them: x-csrftoken, x-ig-app-id on Instagram, x-requested-with.
//
//   surf fetch <url> [--method GET|POST|PUT|PATCH|DELETE] [--json] [--header "k: v" | --headers '{...}']
//              [--body "..." | --body-file path] [--timeout ms] [--raw] [--force] [--max N] [--out file]
//   surf fetch --ledger [clear <domain>]
//
// The shared ledger (src/ledger.js): a mutating call (POST, PUT, PATCH, DELETE) is checked against the domain's
// pacing rule, and every call against its cooldowns, unless --force. A 429, a Meta rate-limit answer or a wall
// page records a cooldown that every agent on this profile then sees.
//
// --json: the answer must be JSON. An HTML page (login, checkpoint, challenge) becomes a clear error instead of
// "Unexpected token '<'", and Meta's "for (;;);" prefix is stripped. Note: the CLI's own --json output switch
// reaches commands too, so any `surf ... --json` call of fetch expects JSON.
import fs from 'node:fs';
import path from 'node:path';

// Defined here, not imported: import() resolves paths against the file it is written in.
const optional = (f) => import(f).catch(() => ({}));
const ledger = await optional('../ledger.js');

const MUTATE = /^(POST|PUT|PATCH|DELETE)$/;
const METHODS = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS)$/;
const BODY_MAX = 4000;

const clip = (s, n) => (s.length > n ? s.slice(0, n - 1) + '…' : s);
const one = (e) => String(e?.message ?? e).split('\n')[0].replace(/^[A-Za-z]+\.[A-Za-z]+: /, '');
const bytes = (n) => (n < 1024 ? `${n}B` : n < 1 << 20 ? `${(n / 1024).toFixed(1)}KB` : `${(n / 1048576).toFixed(1)}MB`);
const looksJson = (t) => { const x = t.trim(); if (!/^[[{]/.test(x)) return false; try { JSON.parse(x); return true; } catch { return false; } };
const TYPES = { '.json': 'application/json', '.txt': 'text/plain;charset=UTF-8', '.html': 'text/html;charset=UTF-8', '.xml': 'application/xml', '.csv': 'text/csv', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif', '.webp': 'image/webp', '.pdf': 'application/pdf', '.mp4': 'video/mp4' };

// The client gives a value only to flags in spec valueFlags. --method, --header, --headers, --body, --body-file
// and --timeout all are, but "--method=POST" style also works; a flag that came through bare is a mistake.
function val(f, k) {
  if (f[k] === undefined) return undefined;
  if (f[k] === true) throw new Error(`--${k} needs a value, for example --${k}=VALUE`);
  return String(f[k]);
}

function parseHeaders(f) {
  const out = {};
  const h = val(f, 'header');
  if (h !== undefined) {
    for (const line of h.split(/\n|\s*;;\s*/)) {
      if (!line.trim()) continue;
      const i = line.indexOf(':');
      if (i < 1) throw new Error(`bad --header "${line}". Use --header "Name: value", or --headers '{"Name":"value"}' for several.`);
      out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
    }
  }
  const hs = val(f, 'headers');
  if (hs !== undefined) {
    let o;
    try { o = JSON.parse(hs); } catch { o = null; }
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw new Error(`--headers must be a JSON object, for example --headers '{"X-Test":"1"}'`);
    for (const [k, v] of Object.entries(o)) out[k] = String(v);
  }
  return out;
}

// ---- in the page ----------------------------------------------------------------------------------------------

// Runs in the tab. Adds the page's app headers the caller did not set, makes the call, returns what came back.
// Never throws: a network or CORS failure comes back as { error }.
async function inPage({ url, method, headers, body, bodyB64, timeout, expectJson, wantB64 }) {
  const have = new Set(Object.keys(headers).map((k) => k.toLowerCase()));
  const auto = [];
  const add = (k, v) => { if (v && !have.has(k)) { headers[k] = v; have.add(k); auto.push(k); } };
  let target;
  try { target = new URL(url, location.href); } catch (e) { return { error: `bad url: ${e.message}` }; }
  const same = target.origin === location.origin;
  if (same) {
    const cookie = (n) => { const m = document.cookie.match(new RegExp('(?:^|;\\s*)' + n + '=([^;]*)')); return m ? decodeURIComponent(m[1]) : ''; };
    const meta = document.querySelector('meta[name="csrf-token"], meta[name="csrf_token"], meta[name="_csrf"]')?.content || '';
    add('x-csrftoken', cookie('csrftoken') || meta);
    if (meta && !cookie('csrftoken')) add('x-csrf-token', meta);
    if (/(^|\.)instagram\.com$/.test(location.hostname)) {
      let app = '';
      for (const s of document.querySelectorAll('script:not([src])')) {
        const m = (s.textContent || '').match(/"(?:X-IG-App-ID|appId|app_id|APP_ID)"\s*:\s*"?(\d{6,})/);
        if (m) { app = m[1]; break; }
      }
      add('x-ig-app-id', app || '936619743392459');
      try { const claim = sessionStorage.getItem('www-claim-v2'); if (claim) add('x-ig-www-claim', claim); } catch {}
    }
    if (expectJson || /^(POST|PUT|PATCH|DELETE)$/.test(method)) add('x-requested-with', 'XMLHttpRequest');
  }
  let payload;
  if (bodyB64 != null) payload = Uint8Array.from(atob(bodyB64), (c) => c.charCodeAt(0));
  else if (body != null) payload = body;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), timeout);
  const t0 = performance.now();
  try {
    const r = await fetch(target.href, { method, headers, body: payload, credentials: 'include', redirect: 'follow', signal: ctl.signal });
    const h = {};
    r.headers.forEach((v, k) => { h[k] = v; });
    let text = null, b64 = null, size = 0;
    if (wantB64) {
      const buf = new Uint8Array(await r.arrayBuffer());
      size = buf.length;
      let bin = '';
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode.apply(null, buf.subarray(i, i + 0x8000));
      b64 = btoa(bin);
    } else { text = await r.text(); size = text.length; }
    return { status: r.status, statusText: r.statusText, url: r.url, redirected: r.redirected, headers: h, text, b64, size, ms: Math.round(performance.now() - t0), auto, same, page: location.href };
  } catch (e) {
    const aborted = e?.name === 'AbortError';
    return { error: aborted ? `timed out after ${timeout}ms` : `${e?.name || 'Error'}: ${e?.message || e}`, auto, same, page: location.href, aborted };
  } finally { clearTimeout(timer); }
}

// ---- reading the answer -----------------------------------------------------------------------------------------

const RATE_WORDS = /please wait a few minutes|try again later|too many requests|rate.?limit|temporarily blocked|we restrict certain activity|action blocked|spam/i;

// Is this text an HTML page? And if so, which kind: wall, rate, login or page.
// Only strong signs count as a wall (challenge titles, a checkpoint URL, CAPTCHA markup on an error status):
// plenty of ordinary pages carry a reCAPTCHA script for some form, and a cooldown for them would be wrong.
function htmlKind(text, type, status, finalUrl) {
  const head = text.slice(0, 4000);
  const html = /^\s*(<!doctype html|<html|<head|<body|<meta|<title)/i.test(head) || (/text\/html/i.test(type) && /<[a-z!]/i.test(head));
  if (!html) return null;
  const title = (head.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] || '').trim();
  const lc = text.slice(0, 20000).toLowerCase();
  if (/^(just a moment|attention required|checking your browser|one more step|access denied|security check|are you a robot)/i.test(title)) return { kind: 'wall', title };
  if (RATE_WORDS.test(title) || /<h1[^>]*>\s*(429|too many requests)/i.test(head)) return { kind: 'rate', title };
  if (/\/(checkpoint|challenge)(\/|\?|$)/i.test(finalUrl || '')) return { kind: 'wall', title };
  if (/(log ?in|sign ?in)/i.test(title) || /type=["']password["']|name=["'](password|pass|enc_password)["']/i.test(lc)) return { kind: 'login', title };
  if (status >= 400 && /challenges\.cloudflare\.com|cf-chl-|g-recaptcha|h-captcha|px-captcha|captcha-delivery/.test(lc)) return { kind: 'wall', title };
  return { kind: 'page', title };
}

// Meta (Instagram, Facebook, Threads) answers XHRs with a "for (;;);" guard in front of the JSON.
const stripGuard = (t) => t.replace(/^\s*for\s*\(\s*;\s*;\s*\)\s*;\s*/, '').replace(/^\s*\)\]\}',?\s*\n?/, '');

// A JSON answer that is really a wall or a rate limit (Meta, Instagram). -> { kind, why } or null
function jsonWall(o, status) {
  if (!o || typeof o !== 'object' || Array.isArray(o)) return null;
  const msg = [o.message, o.errorSummary, o.errorDescription, o.error?.message, typeof o.error === 'string' ? o.error : '', o.feedback_title, o.feedback_message].filter((x) => typeof x === 'string' && x).join(' / ');
  if (o.message === 'checkpoint_required' || o.checkpoint_url || o.challenge) return { kind: 'checkpoint', why: `checkpoint required${o.checkpoint_url ? ` (${o.checkpoint_url})` : ''}` };
  if (o.message === 'feedback_required' || o.spam === true) return { kind: 'action-block', why: `action blocked${msg ? `: ${msg}` : ''}` };
  if (o.__ar && o.error && RATE_WORDS.test(msg)) return { kind: 'rate', why: msg };
  if ((o.status === 'fail' || status === 429 || status === 400) && RATE_WORDS.test(msg)) return { kind: 'rate', why: msg };
  if (o.require_login === true || o.message === 'login_required') return { kind: 'login', why: 'login required' };
  if (o.__ar && o.error) return { kind: 'error', why: `${msg || 'error'} (code ${o.error})` };
  return null;
}

// Retry-After: seconds or an HTTP date.
function retryAfterMs(h) {
  const v = h['retry-after'];
  if (!v) return 0;
  if (/^\d+$/.test(v.trim())) return Number(v) * 1000;
  const t = Date.parse(v);
  return Number.isFinite(t) ? Math.max(0, t - Date.now()) : 0;
}

const where = (u) => { try { const x = new URL(u); return clip(x.host + x.pathname, 100); } catch { return clip(u, 100); } };

// ---- the command ------------------------------------------------------------------------------------------------

async function fetchCmd(s, args, f) {
  ledger.trackSession?.(s);
  const agent = s.agent || '';
  if (f.ledger) {
    if (!ledger.ledgerText) throw new Error('the ledger module (src/ledger.js) is not available');
    if (args[0] === 'clear') {
      if (!args[1]) throw new Error('usage: surf fetch --ledger clear <domain>');
      const d = ledger.domainOf(args[1]);
      return ledger.clearCooldown(d) ? `cleared the cooldown on ${d}` : `no cooldown on ${d}`;
    }
    return f.json ? ledger.ledgerSummary() : ledger.ledgerText();
  }
  let method = (val(f, 'method') || 'GET').toUpperCase(), url;
  if (args.length >= 2 && METHODS.test(String(args[0]).toUpperCase())) { method = String(args[0]).toUpperCase(); url = args[1]; }
  else url = args[0];
  if (!url || args.length > 2) throw new Error('usage: surf fetch <url> [--method POST] [--json] [--header "Name: value"] [--body text | --body-file path] [--timeout ms] [--raw] [--force]');
  if (!METHODS.test(method)) throw new Error(`--method must be GET, POST, PUT, PATCH, DELETE, HEAD or OPTIONS, got "${method}"`);
  const expectJson = !!f.json;
  const timeout = f.timeout !== undefined ? Number(val(f, 'timeout')) : 30000;
  if (!Number.isFinite(timeout) || timeout <= 0) throw new Error(`--timeout must be a number of milliseconds, got "${f.timeout}"`);
  const headers = parseHeaders(f);
  const hasType = () => Object.keys(headers).some((k) => k.toLowerCase() === 'content-type');

  let body = null, bodyB64 = null;
  const bodyArg = val(f, 'body'), bodyFile = val(f, 'body-file');
  if (bodyArg !== undefined && bodyFile !== undefined) throw new Error('give --body or --body-file, not both');
  if (bodyFile !== undefined) {
    const abs = path.resolve(bodyFile);
    if (!fs.existsSync(abs)) throw new Error(`--body-file not found: ${abs}. Give an absolute path; relative paths resolve from the daemon's folder.`);
    const buf = fs.readFileSync(abs);
    bodyB64 = buf.toString('base64');
    if (!hasType()) headers['content-type'] = TYPES[path.extname(abs).toLowerCase()] || (looksJson(buf.toString('utf8')) ? 'application/json' : 'application/octet-stream');
  } else if (bodyArg !== undefined) {
    body = bodyArg;
    if (!hasType()) headers['content-type'] = looksJson(body) ? 'application/json' : /^[^=&\s]+=[^&]*(&[^=&\s]+=[^&]*)*$/.test(body) ? 'application/x-www-form-urlencoded' : 'text/plain;charset=UTF-8';
  }
  if ((body !== null || bodyB64 !== null) && /^(GET|HEAD)$/.test(method)) throw new Error(`a ${method} request cannot have a body. Add --method POST.`);

  const page = s.current && !s.current.isClosed() ? s.current : await s.page();
  const base = page.url();
  let abs;
  try { abs = new URL(url, /^https?:/.test(base) ? base : undefined).href; }
  catch {
    if (/^\//.test(url)) throw new Error(`"${url}" is relative, but this tab is on ${base}. Run "surf open https://site/" first, so the call runs on that site.`);
    abs = (/^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(url) ? 'http://' : 'https://') + url;
  }
  const host = new URL(abs).hostname;
  const domain = ledger.domainOf ? ledger.domainOf(host) : host;
  const mutate = MUTATE.test(method);

  if (!f.force && ledger.checkDomain) {
    const c = ledger.checkDomain(domain, { kind: mutate ? 'mutate' : 'read', agent });
    if (!c.ok) {
      const e = new Error(`${c.reason}. ${method} ${where(abs)} not sent. Work on another site meanwhile; --force sends it anyway.`);
      e.retryInMs = c.retryInMs;
      throw e;
    }
  }

  const wantB64 = !!(f.out && f.out !== true);
  let r;
  try {
    r = await page.evaluate(inPage, { url: abs, method, headers, body, bodyB64, timeout, expectJson, wantB64 });
  } catch (e) {
    throw new Error(`${method} ${where(abs)} could not run in the tab: ${one(e)}. The tab may have navigated; run the command again.`);
  }
  if (mutate && ledger.recordAction) ledger.recordAction(domain, { kind: 'mutate', agent });
  if (r.error) {
    const cross = !r.same && /Failed to fetch|NetworkError|TypeError/.test(r.error);
    throw new Error(`${method} ${where(abs)} failed: ${r.error}.${cross ? ` The tab is on ${where(r.page)}, a different origin, so the site's CORS rules apply. Run "surf open ${new URL(abs).origin}/" first so the call is same-origin.` : ''}`);
  }

  const type = r.headers['content-type'] || '';
  const auto = r.auto.length ? `  auto: ${r.auto.join(', ')}` : '';
  const head = `${r.status} ${r.statusText || ''}`.trim() + `  ${method} ${clip(r.url || abs, 140)}  ${r.ms}ms  ${type.split(';')[0] || 'no content-type'}  ${bytes(r.size)}${r.redirected ? '  (redirected)' : ''}${auto}`;
  const wall = (kind, why, cooldownMs) => {
    const w = ledger.recordWall?.(domain, { agent, kind, cooldownMs: cooldownMs || undefined, reason: `${r.status} ${method} ${where(abs)}: ${why}` });
    const left = w ? Math.max(0, w.until - Date.now()) : 0;
    return w ? ` surf set a shared cooldown on ${domain} for ${ledger.fmtMs(left)}: other agents on this profile are refused until then. Do not retry in a loop; work on something else.` : '';
  };

  // 429 is always a wall, whatever was expected.
  if (r.status === 429) {
    throw new Error(`HTTP 429 Too Many Requests on ${where(abs)}: rate limited.${wall('http 429', 'too many requests', retryAfterMs(r.headers))}`);
  }

  if (wantB64) {
    const out = path.resolve(String(f.out));
    fs.mkdirSync(path.dirname(out), { recursive: true });
    fs.writeFileSync(out, Buffer.from(r.b64, 'base64'));
    return `${head}\nsaved ${bytes(r.size)} to ${out}`;
  }
  const text = r.text ?? '';
  const hk = htmlKind(text, type, r.status, r.url);
  if (hk && (hk.kind === 'wall' || hk.kind === 'rate')) {
    const label = hk.kind === 'wall' ? 'a bot check or challenge page' : 'a rate limit page';
    throw new Error(`got HTML (${label}${hk.title ? `: "${clip(hk.title, 60)}"` : ''}) status ${r.status} on ${where(r.url || abs)}.${wall(hk.kind === 'wall' ? 'challenge page' : 'rate limit page', hk.title || label)}`);
  }
  const jsonish = expectJson || /json|javascript/i.test(type) || /^\s*for\s*\(\s*;\s*;\s*\)\s*;/.test(text);
  if (jsonish && !hk) {
    const clean = stripGuard(text);
    let data, parsed = false;
    try { data = clean.trim() ? JSON.parse(clean) : null; parsed = true; } catch {}
    if (parsed) {
      const jw = jsonWall(data, r.status);
      if (jw && ['rate', 'checkpoint', 'action-block'].includes(jw.kind)) {
        throw new Error(`${r.status} on ${where(abs)}: ${jw.why}.${wall(jw.kind, jw.why, retryAfterMs(r.headers))}`);
      }
      if (jw && jw.kind === 'login') throw new Error(`${r.status} on ${where(abs)}: the site says login required. Sign in first: surf handoff "sign in"`);
      if (jw && expectJson && r.status >= 400) throw new Error(`${r.status} on ${where(abs)}: ${jw.why}`);
      if (f.raw) return clean;
      if (expectJson) {
        if (r.status >= 400) throw new Error(`HTTP ${r.status} ${r.statusText || ''} on ${where(abs)}: ${clip(JSON.stringify(data), 600)}`);
        return data;
      }
      const pretty = JSON.stringify(data, null, 1);
      const max = f.max ? Number(f.max) : BODY_MAX;
      return `${head}\n${pretty.length > max ? `${pretty.slice(0, max)}\n… (${pretty.length - max} more characters. Use --max N, --raw or --out file)` : pretty}`;
    }
    if (expectJson) throw new Error(`expected JSON from ${where(abs)} but could not parse it (status ${r.status}, ${type || 'no content-type'}): ${clip(text.replace(/\s+/g, ' '), 160)}`);
  }
  if (expectJson && hk) {
    const why = hk.kind === 'login' ? 'a login page: sign in first, or the session expired'
      : r.redirected ? `the call was redirected to ${where(r.url)}` : 'login page or rate limit?';
    throw new Error(`got HTML (${why}${hk.title ? `, title "${clip(hk.title, 60)}"` : ''}) status ${r.status} on ${where(r.url || abs)}, expected JSON. Check the URL and that this tab is signed in.`);
  }
  if (f.raw) return text;
  if (method === 'HEAD' || !text.length) return head;
  const max = f.max ? Number(f.max) : BODY_MAX;
  return `${head}\n${text.length > max ? `${text.slice(0, max)}\n… (${text.length - max} more characters. Use --max N, --raw or --out file)` : text}`;
}

export const commands = { fetch: fetchCmd };
