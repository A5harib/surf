#!/usr/bin/env node
// Verifies that stripped lean headless Chrome preserves:
//   - Bookmarks (Default/Bookmarks intact & chrome://bookmarks)
//   - Saved passwords (Login Data SQLite DB intact & chrome://password-manager/passwords)
//   - Google Sync engine (chrome://sync-internals active, not disabled by flag)
//   - Extensions (surf ext new / call / open / rm)
//   - Tab lifecycle (auto-freeze + in-place hibernation + transparent restore)
//   - Stealth & 1280x800 viewport/screenshot
//
// Optionally accepts --copy-from <surf-profile-home> to verify on a disposable TEMP COPY of a real
// profile (never modifies source, never prints usernames/emails/passwords/cookies/tokens).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { startFixtureCluster } from './fixtures.js';
import { sampleProcs } from './metrics.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '..', '..');
const CLI = path.join(ROOT, 'bin', 'surf.js');

const argv = process.argv.slice(2);
const opt = (name, dflt = '') => {
  const i = argv.indexOf('--' + name);
  return i >= 0 && argv[i + 1] && !argv[i + 1].startsWith('--') ? argv[i + 1] : dflt;
};
const COPY_FROM = opt('copy-from', '');

const SKIP_COPY = new Set([
  'SingletonLock', 'SingletonCookie', 'SingletonSocket', 'lockfile', 'DevToolsActivePort',
  'Cache', 'Code Cache', 'GPUCache', 'GrShaderCache', 'ShaderCache', 'DawnCache',
  'DawnGraphiteCache', 'DawnWebGPUCache', 'Crashpad', 'component_crx_cache',
  'BrowserMetrics', 'optimization_guide_model_store', 'Safe Browsing',
]);

let pass = 0, failed = 0;
async function test(name, fn) {
  try {
    const note = await fn();
    pass++;
    console.log(`  ok   ${name}${note ? '  (' + note + ')' : ''}`);
  } catch (e) {
    failed++;
    console.log(`  FAIL ${name}\n       ${String(e?.message || e).split('\n')[0]}`);
  }
}
const assert = (cond, msg) => { if (!cond) throw new Error(msg); };

function surf(home, args) {
  return new Promise((resolve) => {
    execFile(process.execPath, [CLI, ...args, '--json'], {
      env: { ...process.env, SURF_HOME: home, SURF_DAEMON: path.join(ROOT, 'src', 'daemon.js'), SURF_SESSION: '', SURF_PROFILE: '', SURF_IDLE_MINUTES: '0' },
      maxBuffer: 1 << 24,
      timeout: 60000,
      windowsHide: true,
    }, (err, stdout, stderr) => {
      let r;
      try { r = JSON.parse(stdout); } catch { r = { ok: false, error: (stderr || stdout || err?.message || 'parse error').slice(0, 200) }; }
      resolve(r);
    });
  });
}

const must = (r, label = '') => {
  if (!r?.ok) throw new Error(`${label} failed: ${r?.error || 'unknown'}`);
  return String(r.out ?? '');
};

async function main() {
  const cluster = await startFixtureCluster(6);
  const tmpBase = path.join(os.tmpdir(), `surf-lean-verify-${process.pid}-${Date.now()}`);
  const H = path.join(tmpBase, 'synthetic');
  fs.mkdirSync(path.join(H, 'profile', 'Default'), { recursive: true });

  // Seed a deterministic Chrome Bookmarks file before launch.
  const seededBookmarks = {
    checksum: '',
    roots: {
      bookmark_bar: {
        children: [{
          date_added: '13350000000000000',
          guid: '00000000-0000-4000-a000-000000000001',
          id: '10',
          name: 'Surf Bench Bookmark',
          type: 'url',
          url: `${cluster.origins[0]}/tiny.html`,
        }],
        date_added: '13350000000000000',
        date_modified: '13350000000000000',
        guid: '0bc5d13f-2cba-5d74-951f-3f233fe6c908',
        id: '1',
        name: 'Bookmarks bar',
        type: 'folder',
      },
      other: { children: [], date_added: '13350000000000000', date_modified: '0', guid: '82b081ec-3dd3-529c-8475-ab6c344590dd', id: '2', name: 'Other bookmarks', type: 'folder' },
      synced: { children: [], date_added: '13350000000000000', date_modified: '0', guid: '4cf2e351-0e85-532b-bb37-df045d8f8d0f', id: '3', name: 'Mobile bookmarks', type: 'folder' },
    },
    version: 1,
  };
  fs.writeFileSync(path.join(H, 'profile', 'Default', 'Bookmarks'), JSON.stringify(seededBookmarks, null, 2));

  console.log('lean-chrome profile & compatibility verification\n');
  try {
    await test('stealth & exact 1280x800 viewport/screenshot', async () => {
      must(await surf(H, ['open', `${cluster.origins[0]}/tiny.html`]), 'open');
      const info = JSON.parse(must(await surf(H, ['eval', 'JSON.stringify({ wd: navigator.webdriver, ua: navigator.userAgent, brands: navigator.userAgentData ? navigator.userAgentData.brands.map(b=>b.brand) : [], w: innerWidth, h: innerHeight })']), 'eval'));
      assert(info.wd === false, `navigator.webdriver was ${info.wd}`);
      assert(!/Headless/i.test(info.ua), `UA leaked Headless: ${info.ua}`);
      assert(!info.brands.some((b) => /Headless/i.test(b)), `brands leaked Headless: ${info.brands}`);
      assert(info.w === 1280 && info.h === 800, `viewport was ${info.w}x${info.h}`);
      const shotPath = path.join(tmpBase, 'vp.png');
      must(await surf(H, ['screenshot', shotPath]), 'screenshot');
      const png = fs.readFileSync(shotPath);
      const pw = png.readUInt32BE(16), ph = png.readUInt32BE(20);
      assert(pw === 1280 && ph === 800, `PNG was ${pw}x${ph}`);
      return `wd=false, ${pw}x${ph} PNG`;
    });

    await test('bookmarks preserved and chrome://bookmarks loads', async () => {
      must(await surf(H, ['open', 'chrome://bookmarks/']), 'open bookmarks');
      const bmRaw = fs.readFileSync(path.join(H, 'profile', 'Default', 'Bookmarks'), 'utf8');
      assert(bmRaw.includes('Surf Bench Bookmark'), 'Bookmarks file lost seeded bookmark');
      return 'Default/Bookmarks intact';
    });

    await test('password manager DB initialized and chrome://password-manager loads', async () => {
      must(await surf(H, ['open', 'chrome://password-manager/passwords']), 'open pw manager');
      const loginDb = path.join(H, 'profile', 'Default', 'Login Data');
      assert(fs.existsSync(loginDb) && fs.statSync(loginDb).size > 0, 'Login Data DB missing or empty');
      return `Login Data ${(fs.statSync(loginDb).size / 1024).toFixed(0)} KB`;
    });

    await test('Google Sync engine active (not disabled by flag)', async () => {
      must(await surf(H, ['open', 'chrome://sync-internals/']), 'open sync-internals');
      const text = must(await surf(H, ['eval', 'document.body ? document.body.innerText.slice(0, 1200) : ""']), 'sync text');
      assert(text.includes('clients4.google.com/chrome-sync'), 'sync server URL missing');
      assert(!/Disabled by command[- ]line/i.test(text), 'sync was disabled by flag');
      assert(text.includes('Not signed in'), 'expected clean Not signed in state on fresh profile');
      return 'sync engine ready';
    });

    await test('extensions (surf ext new / call / open / rm) work under lean Chrome', async () => {
      must(await surf(H, ['ext', 'new', 'lean-probe']), 'ext new');
      const list = must(await surf(H, ['ext', 'list']), 'ext list');
      assert(list.includes('lean-probe') && list.includes('[loaded '), `extension not loaded: ${list}`);
      const pong = must(await surf(H, ['ext', 'call', 'lean-probe', 'surf.ping()']), 'ext call');
      assert(pong.trim() === 'pong', `expected pong, got ${pong}`);
      const opened = must(await surf(H, ['ext', 'open', 'lean-probe']), 'ext open');
      assert(opened.includes('chrome-extension://'), `popup did not open: ${opened}`);
      must(await surf(H, ['ext', 'rm', 'lean-probe']), 'ext rm');
      return 'MV3 service worker + popup verified';
    });

    await test('tab lifecycle: 2 hot tabs ping-pong without reload, older tabs hibernate & restore', async () => {
      must(await surf(H, ['open', `${cluster.origins[0]}/app.html`]), 'open origin 0');
      for (let i = 1; i < 5; i++) {
        must(await surf(H, ['tab', 'new', `${cluster.origins[i]}/app.html`]), `tab new ${i}`);
      }
      // Mark JS state on tab 4 and tab 5, then verify ping-ponging preserves JS state without reload.
      must(await surf(H, ['tab', '4']), 'focus tab 4');
      must(await surf(H, ['eval', 'window.__hotProbe = "tab4-alive"']), 'mark tab 4');
      must(await surf(H, ['tab', '5']), 'focus tab 5');
      must(await surf(H, ['eval', 'window.__hotProbe = "tab5-alive"']), 'mark tab 5');
      await new Promise((r) => setTimeout(r, 800));
      const tabsOut = must(await surf(H, ['tabs']), 'tabs');
      const lines = tabsOut.split('\n').filter(Boolean);
      assert(lines.length === 5, `expected 5 tabs, got ${lines.length}`);
      const hibCount = lines.filter((l) => l.includes('[hibernated]')).length;
      assert(hibCount === 3, `expected 3 older tabs hibernated (2 hot), got ${hibCount}:\n${tabsOut}`);
      assert(!lines[3].includes('[hibernated]') && !lines[4].includes('[hibernated]'), `expected tabs 4 & 5 hot:\n${tabsOut}`);
      const tSw0 = Date.now();
      must(await surf(H, ['tab', '4']), 'ping-pong to hot tab 4');
      const swMs = Date.now() - tSw0;
      const probe4 = must(await surf(H, ['eval', 'window.__hotProbe']), 'read tab 4 probe').trim();
      assert(probe4 === 'tab4-alive', `hot tab 4 reloaded instead of staying live: ${probe4}`);
      const cs = JSON.parse(fs.readFileSync(path.join(H, 'chrome.json'), 'utf8'));
      const d = JSON.parse(fs.readFileSync(path.join(H, 'daemon.json'), 'utf8'));
      const procSnap = sampleProcs({ profileDir: path.join(H, 'profile'), rootPids: [cs.pid], daemonPid: d.pid });
      assert(procSnap.summary.chromeCount <= 5, `expected <=5 chrome procs, got ${procSnap.summary.chromeCount}`);
      const sw = must(await surf(H, ['tab', '1']), 'switch to hibernated tab 1');
      assert(sw.includes('App Origin 1'), `tab 1 did not restore cleanly: ${sw}`);
      return `${procSnap.summary.chromeCount} procs, ${procSnap.summary.chromePwsMB} MB Chrome PWS, hot switch=${swMs}ms`;
    });

    await test('tab lifecycle: idle hot background tab auto-hibernates after SURF_IDLE_HIBERNATE_MS', async () => {
      const HI = path.join(tmpBase, 'idle-shrink');
      fs.mkdirSync(HI, { recursive: true });
      const surfIdle = (args) => new Promise((resolve) => {
        execFile(process.execPath, [CLI, ...args, '--json'], {
          env: { ...process.env, SURF_HOME: HI, SURF_DAEMON: path.join(ROOT, 'src', 'daemon.js'), SURF_SESSION: '', SURF_PROFILE: '', SURF_IDLE_MINUTES: '0', SURF_IDLE_HIBERNATE_MS: '1200' },
          maxBuffer: 1 << 24,
          timeout: 60000,
          windowsHide: true,
        }, (err, stdout, stderr) => {
          let r;
          try { r = JSON.parse(stdout); } catch { r = { ok: false, error: (stderr || stdout || err?.message || 'parse error').slice(0, 200) }; }
          resolve(r);
        });
      });
      try {
        must(await surfIdle(['open', `${cluster.origins[0]}/app.html`]), 'open 0');
        must(await surfIdle(['tab', 'new', `${cluster.origins[1]}/app.html`]), 'tab new 1');
        // Immediately after open: both tabs stay hot (0 hibernated)
        await new Promise((r) => setTimeout(r, 450));
        const before = must(await surfIdle(['tabs']), 'tabs before idle');
        assert(!before.includes('[hibernated]'), `tab 1 hibernated too early:\n${before}`);
        // After SURF_IDLE_HIBERNATE_MS elapses: tab 1 shrinks to hibernated
        await new Promise((r) => setTimeout(r, 1500));
        const after = must(await surfIdle(['tabs']), 'tabs after idle');
        assert(after.includes('[hibernated]'), `hot background tab did not auto-hibernate after idle timeout:\n${after}`);
        return 'hot during grace, auto-hibernated after 1.2s idle';
      } finally {
        await surfIdle(['stop']).catch(() => {});
      }
    });

    await surf(H, ['stop']);

    // Optional real-profile COPY test (read-only on source, deletes copy immediately, prints zero secrets).
    if (COPY_FROM) {
      const srcProfile = fs.existsSync(path.join(COPY_FROM, 'profile')) ? path.join(COPY_FROM, 'profile') : COPY_FROM;
      const HC = path.join(tmpBase, 'real-copy');
      fs.mkdirSync(HC, { recursive: true });
      await test('real profile COPY: boots lean Chrome, preserves Login Data, Sync state & extensions without touching source', async () => {
        fs.cpSync(srcProfile, path.join(HC, 'profile'), {
          recursive: true,
          filter: (p) => !SKIP_COPY.has(path.basename(p)),
        });
        must(await surf(HC, ['open', `${cluster.origins[0]}/tiny.html`]), 'open on copy');
        const cs = JSON.parse(fs.readFileSync(path.join(HC, 'chrome.json'), 'utf8'));
        const d = JSON.parse(fs.readFileSync(path.join(HC, 'daemon.json'), 'utf8'));
        const snap = sampleProcs({ profileDir: path.join(HC, 'profile'), rootPids: [cs.pid], daemonPid: d.pid });

        // Inspect sync state WITHOUT logging username/email/tokens/cookies.
        must(await surf(HC, ['open', 'chrome://sync-internals/']), 'sync-internals on copy');
        const syncSummary = JSON.parse(must(await surf(HC, ['eval', `(() => {
          const txt = (document.body && document.body.innerText) || '';
          const pick = (k) => { const m = new RegExp(k + '\\\\s+([^\\\\n]+)').exec(txt); return m ? m[1].trim() : 'unknown'; };
          return JSON.stringify({
            transport: pick('Transport State'),
            syncEnabled: pick('Sync Feature Enabled'),
            authError: pick('Auth Error'),
            disabledByFlag: /Disabled by command[- ]line/i.test(txt),
          });
        })()`]), 'sync summary'));

        const loginDb = path.join(HC, 'profile', 'Default', 'Login Data');
        const loginOk = fs.existsSync(loginDb) && fs.statSync(loginDb).size > 0;
        const extDir = path.join(HC, 'profile', 'Default', 'Extensions');
        const extDirs = fs.existsSync(extDir) ? fs.readdirSync(extDir).filter((x) => x !== 'Temp').length : 0;

        await surf(HC, ['stop']);
        assert(!syncSummary.disabledByFlag, 'Sync was disabled by command-line flag');
        assert(loginOk, 'Login Data missing in profile copy');
        assert(snap.summary.chromeCount <= 5, `expected <=5 chrome procs, got ${snap.summary.chromeCount}`);
        return `procs=${snap.summary.chromeCount}, chromePws=${snap.summary.chromePwsMB}MB, syncTransport=${syncSummary.transport}, syncFeature=${syncSummary.syncEnabled}, loginData=ok, extDirs=${extDirs}`;
      });
    }
  } finally {
    await surf(H, ['stop']).catch(() => {});
    await cluster.close();
    await new Promise((r) => setTimeout(r, 300));
    try { fs.rmSync(tmpBase, { recursive: true, force: true }); } catch {}
  }

  console.log(`\n${pass} passed, ${failed} failed`);
  if (failed) process.exitCode = 1;
}

main().catch((e) => { console.error(e); process.exitCode = 1; });
