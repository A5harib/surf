// Run a read in an isolated world of the page: same DOM, but none of the page's own JavaScript.
//
// Why: a Cloudflare challenge page watches its own world. Measured 2026-11-12 on
// scrapingcourse.com/cloudflare-challenge with a fresh profile each run: the challenge passes untouched in
// about 4 s, and fails every time (5 of 5) once document.querySelectorAll('[name=cf-turnstile-response]')
// runs in the page's world. The same query from an isolated world passes. surf's wall check asked exactly
// that question after every open, so surf itself was failing the checks it then reported.
//
// Anything that looks for CAPTCHA or bot-check markers goes through here. It needs no Runtime.enable.
const S = new WeakMap(); // page -> { cdp, ctx }

async function world(page, st) {
  st.cdp ||= await page.context().newCDPSession(page);
  const { frameTree } = await st.cdp.send('Page.getFrameTree');
  const w = await st.cdp.send('Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'surf' });
  return (st.ctx = w.executionContextId);
}

// expression: source text. Resolves to its value, or throws if the page is gone or mid-navigation.
export async function isoEval(page, expression) {
  let st = S.get(page);
  if (!st) S.set(page, (st = {}));
  for (let i = 0; ; i++) {
    try {
      const contextId = st.ctx ?? await world(page, st);
      const r = await st.cdp.send('Runtime.evaluate', { contextId, expression, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    } catch (e) {
      st.ctx = null; // a navigation drops the world: make a new one and try once more
      if (i || !/context|world|frame/i.test(String(e.message))) throw e;
    }
  }
}
