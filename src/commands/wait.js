// Waiting and dialogs: wait, dialog.
import * as snap from '../snapshot.js';
import * as fast from '../fastact.js';
import { REF, sleep, sec, oneLine, clip, dialogState, pst, target, settled, snapOf, hintFor, popupLines } from './shared.js';

export const commands = {
  // wait 500 | wait <target> | --text "Done" | --url "**/x" | --load [state] | --gone <target> | --idle | --fn "<js expression>"
  //   | --change [--fresh]: until the page really changes (url, new document, DOM) and settles, then says what changed
  // The tab we were waiting on may be an OAuth popup that closes: retry once on wherever the session landed.
  async wait(s, args, f) {
    let out;
    try { out = await waitOnce(s, args, f); } catch (e) {
      if (!/has been closed|Target closed|Target page/i.test(e.message)) throw e;
      await sleep(80);
      out = await waitOnce(s, args, f);
    }
    // A box that arrived while we waited (Indeed draws its reCAPTCHA after "Preparing review") is seen here.
    const page = s.current && !s.current.isClosed() ? s.current : null;
    const hint = page && typeof out === 'string' ? await hintFor(page, s, undefined, true).catch(() => '') : '';
    return hint ? `${out}\n${hint}` : out;
  },

  // dialog accept|dismiss [text]: answer for the next confirm or prompt. Default is accept.
  async dialog(s, [action, ...text], f) {
    const say = () => `next confirm/prompt: ${dialogState.policy.action}${dialogState.policy.text !== undefined ? ` "${dialogState.policy.text}"` : ''}${dialogState.policy.keep ? ' (every time)' : ''}`;
    if (!action) return dialogState.policy ? say() : 'next confirm/prompt: accept (default)';
    if (action === 'reset') { dialogState.policy = null; return 'dialogs: accept (default)'; }
    if (action !== 'accept' && action !== 'dismiss') throw new Error('usage: surf dialog accept|dismiss [prompt text] [--keep]');
    dialogState.policy = { action, text: text.length ? text.join(' ') : undefined, keep: !!f.keep };
    return say();
  },
};

async function waitOnce(s, [what], f) {
    const page = await s.page();
    const st = pst(page);
    const to = f.timeout ? Number(f.timeout) : 15000;
    // The Node client only knows some flags take a value; accept "--gone x" and "--gone=x" alike.
    const gone = f.gone === true ? what : f.gone;
    const load = f.load === true && /^(load|domcontentloaded|networkidle)$/.test(what || '') ? what : f.load;
    const lost = (e, desc) => { throw /Timeout/.test(e.message) ? new Error(`timed out after ${sec(to)} waiting for ${desc}`) : new Error(oneLine(e)); };
    if (f.change) {
      // Counted from the last action on this page when it was recent, so a change that already landed is reported at
      // once instead of waited for. --fresh starts from now.
      const out = await fast.waitChange(page, st, { timeout: to, fresh: !!f.fresh });
      const extra = popupLines(s);
      return f.snap || f.diff ? [out, ...extra, await snapOf(page, f)].join('\n') : [out, ...extra].join('\n');
    }
    if (gone) {
      if (REF.test(gone)) {
        const h = await snap.resolveRef(page, gone).catch(() => null); // already gone counts
        if (h) await page.waitForFunction((e) => !e.isConnected || !e.checkVisibility(), h, { timeout: to }).catch((e) => lost(e, `${gone} to disappear`));
      } else await page.locator(gone).first().waitFor({ state: 'hidden', timeout: to }).catch((e) => lost(e, `"${gone}" to disappear`));
    } else if (f.fn) { // a JS expression, polled every 25ms until truthy (returns at once if it already is)
      const expr = f.fn === true ? what : f.fn;
      if (!expr || expr === true) throw new Error('missing expression. Example: surf wait --fn "document.querySelectorAll(\'li\').length > 10"');
      try {
        await page.waitForFunction(expr, null, { timeout: to, polling: 25 });
      } catch (e) {
        if (!/EvalError|Content Security Policy|unsafe-eval/i.test(e?.message || '')) lost(e, `--fn ${clip(expr, 60)} to be truthy`);
        // Strict CSP sites (Facebook, Threads, GitHub) forbid new Function() inside waitForFunction.
        // Fall back to polling via CDP Runtime.evaluate, which bypasses page CSP.
        const cdp = (await fast.hook(page)).c;
        const src = expr.replace(/;\s*$/, '');
        const end = Date.now() + to;
        let ok = false;
        while (Date.now() < end) {
          if (page.isClosed()) throw new Error('Target closed');
          const r = await cdp.send('Runtime.evaluate', { expression: `Boolean((${src}))`, returnByValue: true, awaitPromise: true }).catch(() => null);
          if (r?.exceptionDetails) throw new Error(oneLine(r.exceptionDetails.exception?.description || r.exceptionDetails.text));
          if (r?.result?.value) { ok = true; break; }
          await sleep(50);
        }
        if (!ok) throw new Error(`timed out after ${sec(to)} waiting for --fn ${clip(expr, 60)} to be truthy`);
      }
    } else if (f.idle || load === 'networkidle') await idle(st, to);
    else if (f.text) await page.getByText(f.text).first().waitFor({ timeout: to }).catch((e) => lost(e, `text "${f.text}"`));
    else if (f.url) await page.waitForURL(f.url, { timeout: to }).catch((e) => lost(e, `url ${f.url}`));
    else if (load) await page.waitForLoadState(load === true ? 'load' : load, { timeout: to }).catch((e) => lost(e, `load state ${load}`));
    else if (what && /^\d+$/.test(what)) await Promise.all([sleep(Number(what)), settled(s)]); // a pending settle runs inside the wait
    else if (what && REF.test(what)) {
      const h = await target(s, what, { timeout: to });
      await h.waitForElementState('visible', { timeout: to }).catch((e) => lost(e, `${what} to show`));
    } else if (what) await page.locator(what).first().waitFor({ state: 'visible', timeout: to }).catch((e) => lost(e, `"${what}" to show`));
    else await page.waitForLoadState('load', { timeout: to }).catch((e) => lost(e, 'page load'));
    const extra = popupLines(s);
    return f.snap || f.diff ? [...extra, await snapOf(page, f)].join('\n') : ['ok', ...extra].join('\n');
  }

async function idle(st, to) {
  const end = Date.now() + to;
  let since = Date.now();
  while (Date.now() < end) {
    if (st.pending.size || st.navPending) since = Date.now();
    else if (Date.now() - since >= 400) return;
    await sleep(25);
  }
  const n = st.pending.size;
  const hosts = [...new Set([...st.pending].map((r) => { try { return new URL(r.url()).host; } catch { return ''; } }).filter(Boolean))].slice(0, 3);
  throw new Error(`network not quiet after ${sec(to)}: ${n} request${n === 1 ? '' : 's'} still pending${hosts.length ? ` (${hosts.join(', ')})` : ''}. Busy pages with ads, polling or streams never go quiet, and the page may still be usable. Try "surf snap", or wait for something specific: surf wait --text "..." or surf wait <selector>.`);
}

export { waitOnce, idle };
