// Client hints for every target, not only the top page.
//
// Headless Chrome calls itself HeadlessChrome, so surf overrides the user agent. --user-agent fixes the string
// everywhere but leaves the high-entropy client hints empty (fullVersionList [], platformVersion "", no
// architecture or bitness), and the CDP override Playwright lets us send reaches the top page only. Measured
// 2026-11-12: a cross-origin iframe and its workers still saw the empty hints. That is exactly where Turnstile
// and reCAPTCHA run, and a real Chrome never reports empty values there.
//
// So: one small CDP client of our own on the browser socket. It auto-attaches to every page, iframe and worker
// before it runs (waitForDebuggerOnStart), sends the override, and lets it go. It never enables Runtime.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function start(wsUrl, ua, log = () => {}) {
  const ws = new WebSocket(wsUrl);
  await new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('hints: no socket')); });
  let id = 0;
  const send = (method, params = {}, sessionId) => { try { ws.send(JSON.stringify({ id: ++id, method, params, ...(sessionId ? { sessionId } : {}) })); } catch {} };
  const AUTO = { autoAttach: true, waitForDebuggerOnStart: true, flatten: true };
  const stats = { targets: 0 };
  ws.onmessage = (m) => {
    let d; try { d = JSON.parse(m.data); } catch { return; }
    if (d.method !== 'Target.attachedToTarget') return;
    const { sessionId, targetInfo: t } = d.params;
    stats.targets++;
    // Order matters and CDP keeps it per session: override, then children, then run.
    send('Emulation.setUserAgentOverride', ua, sessionId);
    if (t.type === 'page' || t.type === 'iframe') send('Target.setAutoAttach', AUTO, sessionId);
    send('Runtime.runIfWaitingForDebugger', {}, sessionId);
  };
  ws.onclose = () => log('hints: socket closed');
  send('Target.setAutoAttach', { ...AUTO, filter: [{ type: 'page' }, { type: 'iframe' }, { type: 'worker' }, { type: 'shared_worker' }, { type: 'service_worker' }] });
  await sleep(0);
  return { stats, close: () => { try { ws.close(); } catch {} } };
}
