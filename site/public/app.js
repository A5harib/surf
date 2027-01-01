// The dashboard: computers, their profiles, tabs and agents, open takeovers, pairing, push, the takeover log.
const $ = (id) => document.getElementById(id);
let me = null, vapid = null, timer = null;

function b64ToBytes(s) {
  const p = '='.repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + p).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

const liveLink = (deviceId, profile, takeover) => '/live.html?device=' + encodeURIComponent(deviceId) + '&profile=' + encodeURIComponent(profile) + (takeover ? '&takeover=' + encodeURIComponent(takeover) : '');

function renderNeeds(takeovers) {
  const open = takeovers.filter((t) => t.status === 'open');
  setHtml($('needs'), open.length ? '<h2>Needs you</h2>' + open.map((t) => `
    <div class="card need">
      <div class="msg">${esc(t.msg)}</div>
      <div class="meta">${esc(t.device)} · ${esc(t.profile)}${t.agent ? ' · agent ' + esc(t.agent) : ''} · ${ago(t.startedAt)}</div>
      ${t.tabUrl ? `<div class="meta">${esc(hostOf(t.tabUrl))}</div>` : ''}
      <div class="actions"><a class="btn primary" href="${liveLink(t.deviceId, t.profile, t.id)}">Take over</a></div>
    </div>`).join('') : '');
}

// A new computer opens this page as /#pair=CODE. Linking is one press, never automatic: a link someone sends you
// must not be able to add their computer to your account.
let linking = null; // { code, deviceId, name }
function renderLink(devices = []) {
  if (!linking) return;
  const d = linking.deviceId && devices.find((x) => x.id === linking.deviceId);
  const s = d?.status?.synced;
  const done = (ok, t) => `<li class="${ok ? 'done' : ''}">${ok ? '✓' : '·'} ${t}</li>`;
  setHtml($('link'), !linking.deviceId
    ? `<h2>Link this computer</h2><div class="card"><div class="row"><span class="grow">Code <b>${esc(linking.code)}</b>. Link it to ${esc(me?.email)}?</span><button class="btn primary" id="linkbtn">Link this computer</button></div><div class="note" id="linknote">Only do this if Surf on your own computer just opened this page and shows the same code.</div></div>`
    : `<h2>Setting up ${esc(linking.name)}</h2><div class="card"><ul class="steps">${done(true, 'Signed in')}${done(!!s, s ? `Sessions synced (${s.sites} signed-in site${s.sites === 1 ? '' : 's'})` : 'Syncing your sessions')}${done(!!s?.bitwarden, s?.bitwarden ? 'Passwords connected' : 'Passwords: sign in to Bitwarden in the Surf window on that computer')}</ul></div>`);
  const b = $('linkbtn');
  if (b) b.onclick = async () => {
    b.disabled = true;
    try {
      const r = await api('pair/claim', { code: linking.code });
      linking = { ...linking, deviceId: r.deviceId, name: r.name };
      history.replaceState(null, '', '/');
      renderLink(); load();
    } catch (e) { b.disabled = false; $('linknote').textContent = e.message; $('linknote').className = 'note bad'; }
  };
}

function renderProfile(d, p) {
  const tabs = (p.tabs || []).slice(0, 6);
  const agents = (p.agents || []).filter((a) => a.running || a.id);
  const last = (p.activity || []).slice(-3).reverse();
  const tag = p.takeovers?.length ? '<span class="tag amber">needs you</span>' : p.running ? `<span class="tag run">${esc(p.browser === 'up' ? 'browser open' : p.browser)}</span>` : '<span class="tag">stopped</span>';
  return `<div class="profile">
    <div class="row"><span class="grow pname">${esc(p.name)}</span>${tag}</div>
    ${tabs.length ? `<ul class="tabs">${tabs.map((t) => `<li><span class="t">${esc(t.title || '(untitled)')}</span><span class="h">${esc(hostOf(t.url))}</span></li>`).join('')}</ul>` : ''}
    ${agents.length ? `<div class="act">${agents.map((a) => `<b>${esc(a.id || 'agent')}</b> ${a.running ? 'running ' + esc(a.cmd) : 'idle'}`).join(' · ')}</div>` : ''}
    ${last.length ? `<div class="act">last: ${last.map((x) => `${esc(x.agent ? x.agent + ' ' : '')}${esc(x.cmd)}${x.ok ? '' : ' (failed)'} ${ago(x.at)}`).join(' · ')}</div>` : ''}
    <div class="actions">
      ${d.online ? `<a class="btn small" href="${liveLink(d.id, p.name)}">Open live</a>` : ''}
      ${d.online && p.running ? `<button class="btn small danger" data-stop="${esc(d.id)}" data-profile="${esc(p.name)}">Stop</button>` : ''}
    </div>
  </div>`;
}

let pairToggled = false;
// Devices whose "more profiles" list is open. The poll redraws the cards, so the open state lives here, not in the DOM.
const openMore = new Set();
// Only touch the DOM when the markup changed, so a redraw never eats a tap or resets an open list.
function setHtml(el, html) { if (el._html !== html) { el._html = html; el.innerHTML = html; } }
// A redraw between pointerdown and click swaps the element under the finger and the tap is lost. Hold redraws while pressed.
let pressing = false;
addEventListener('pointerdown', () => { pressing = true; }, true);
for (const ev of ['pointerup', 'pointercancel']) addEventListener(ev, () => setTimeout(() => { pressing = false; }, 300), true);

function renderDevices(devices) {
  const pairBox = $('pairdetails');
  if (pairBox && !pairToggled) pairBox.open = !devices.length || location.hash === '#pair';
  if (!devices.length) { setHtml($('devices'), '<div class="empty">No computers yet. Pair one below.</div>'); return; }
  setHtml($('devices'), devices.map((d) => {
    const ps = (d.status?.profiles || []).slice().sort((a, b) => (b.running - a.running) || ((b.lastUsed || 0) - (a.lastUsed || 0)) || a.name.localeCompare(b.name));
    const shown = ps.filter((p) => p.running || p.name === 'default');
    const rest = ps.length - shown.length;
    return `<div class="card">
      <div class="row"><span class="dot ${d.online ? 'on' : ''}"></span><span class="grow dname">${esc(d.name)}</span>
        <span class="meta">${d.online ? 'online' : 'offline, seen ' + ago(d.lastSeen)}</span>
        <button class="btn small danger" data-remove="${esc(d.id)}" data-name="${esc(d.name)}">Remove</button></div>
      ${d.online ? shown.map((p) => renderProfile(d, p)).join('') : ''}
      ${d.online && rest > 0 ? `<details class="more" data-more="${esc(d.id)}"${openMore.has(d.id) ? ' open' : ''}><summary>${rest} more profile${rest === 1 ? '' : 's'}, not running</summary>${ps.filter((p) => !shown.includes(p)).map((p) => renderProfile(d, p)).join('')}</details>` : ''}
      ${!d.online ? '<div class="note">Offline. It reconnects automatically when online, or run <code>surf remote start</code> on it (enable login startup with <code>surf remote autostart on</code>).</div>' : ''}
    </div>`;
  }).join(''));
}

function renderLog(rows) {
  if (!rows.length) return;
  $('log').innerHTML = rows.map((t) => {
    const when = new Date(t.startedAt).toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
    const end = t.status === 'open' ? 'open now' : `${esc(t.endReason || 'ended')}${t.endedAt ? ' · ' + Math.round((t.endedAt - t.startedAt) / 1000) + ' s' : ''}`;
    const viewers = t.viewers?.length ? ' · opened by ' + [...new Set(t.viewers.map((v) => v.email))].map(esc).join(', ') : '';
    return `<tr><td>${when}</td><td><b>${esc(t.msg)}</b><div class="meta">${esc(t.device)} · ${esc(t.profile)}${t.agent ? ' · ' + esc(t.agent) : ''} · ${esc(hostOf(t.tabUrl))}</div><div class="meta">${end}${viewers}</div></td></tr>`;
  }).join('');
}

let loadInFlight = false, loadFails = 0, pollTimer = null;
function schedulePoll(ms) {
  clearTimeout(pollTimer);
  pollTimer = setTimeout(() => { if (document.visibilityState === 'visible') load(); else schedulePoll(5000); }, ms);
}

async function load() {
  if (loadInFlight) return;
  loadInFlight = true;
  try {
    const [d, t] = await Promise.all([api('devices', undefined, { timeoutMs: 12000 }), api('takeovers', undefined, { timeoutMs: 12000 })]);
    loadFails = 0;
    if (pressing) return;
    renderNeeds(t.takeovers);
    renderDevices(d.devices);
    renderLink(d.devices);
    renderLog(t.takeovers);
  } catch (e) {
    if (e.status === 401) return showSignIn();
    loadFails = Math.min(loadFails + 1, 5);
    if (loadFails <= 1) toast(e.message);
  } finally {
    loadInFlight = false;
    schedulePoll(loadFails ? Math.min(30000, 5000 * 2 ** (loadFails - 1)) : 5000);
  }
}

async function pushState() {
  const btn = $('pushbtn'), st = $('pushstate');
  if (!('PushManager' in window) || !('serviceWorker' in navigator)) { st.textContent = 'This browser cannot get push notifications here.'; return; }
  const reg = await navigator.serviceWorker.ready;
  const sub = await reg.pushManager.getSubscription();
  btn.hidden = false;
  if (sub && Notification.permission === 'granted') { st.textContent = 'On for this device.'; btn.textContent = 'Send a test'; btn.onclick = testPush; return; }
  st.textContent = Notification.permission === 'denied' ? 'Blocked in this browser\'s settings.' : 'Off for this device.';
  btn.textContent = 'Turn on';
  btn.disabled = Notification.permission === 'denied';
  btn.onclick = enablePush;
}

async function enablePush() {
  try {
    if (!vapid) throw new Error('push is not set up on the site');
    if (await Notification.requestPermission() !== 'granted') return pushState();
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.getSubscription() || await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: b64ToBytes(vapid) });
    await api('push/subscribe', { subscription: sub.toJSON() });
    toast('Notifications are on.');
  } catch (e) { toast('Could not turn on notifications: ' + e.message); }
  pushState();
}

async function testPush() {
  try { const r = await api('push/test', {}); toast(r.sent ? 'Sent. It should arrive in a few seconds.' : 'No device took it. Turn notifications off and on again.'); } catch (e) { toast(e.message); }
}

function showSignIn() {
  clearTimeout(pollTimer);
  $('app').hidden = true;
  $('signin').hidden = false;
  $('google').href = '/v1/auth/google?next=' + encodeURIComponent(location.pathname + location.search + location.hash);
}

async function boot() {
  try { me = await api('me'); } catch (e) { if (e.status === 401) return showSignIn(); $('devices').textContent = e.message; }
  vapid = me?.vapid || null;
  $('signin').hidden = true;
  $('app').hidden = false;
  $('who').textContent = me?.email || '';
  $('logout').onclick = async () => { await api('auth/logout', {}).catch(() => {}); location.replace('/'); };
  $('pairform').onsubmit = async (e) => {
    e.preventDefault();
    const note = $('pairnote');
    note.className = 'note';
    note.textContent = 'Pairing.';
    try {
      const r = await api('pair/claim', { code: $('code').value });
      note.className = 'note ok';
      note.textContent = `Paired "${r.name}". It shows up above once it comes online.`;
      $('code').value = '';
      if (location.hash === '#pair') history.replaceState(null, '', '/');
      setTimeout(load, 2500);
    } catch (err) { note.className = 'note bad'; note.textContent = err.message; }
  };
  document.addEventListener('click', async (e) => {
    const rm = e.target.closest('[data-remove]');
    if (rm) {
      if (!confirm(`Remove "${rm.dataset.name}"? Its pairing key is revoked at once and it will need a new code to pair again.`)) return;
      rm.disabled = true;
      try { await api('devices/remove', { deviceId: rm.dataset.remove }); toast(`Removed "${rm.dataset.name}".`); await load(); }
      catch (err) { rm.disabled = false; toast(err.message); }
      return;
    }
    const b = e.target.closest('[data-stop]');
    if (!b) return;
    if (!confirm(`Stop the "${b.dataset.profile}" browser on this computer? Agents using it lose their current command.`)) return;
    b.disabled = true;
    try { toast('Stop: ' + await control(b.dataset.stop, b.dataset.profile, { t: 'stop' })); } catch (err) { toast(err.message); }
    setTimeout(load, 1200);
  });
  $('pairdetails')?.addEventListener('click', (e) => { if (e.target.closest('summary')) pairToggled = true; });
  // toggle does not bubble, so listen in the capture phase.
  document.addEventListener('toggle', (e) => {
    const id = e.target.dataset?.more;
    if (id === undefined) return;
    if (e.target.open) openMore.add(id); else openMore.delete(id);
  }, true);
  const code = /^#pair=([A-Za-z0-9-]{8,9})$/.exec(location.hash)?.[1];
  if (code) { linking = { code: code.toUpperCase() }; renderLink(); }
  if (location.hash === '#pair') { const pb = $('pairdetails'); if (pb) pb.open = true; $('pair').scrollIntoView(); $('code').focus(); }
  pushState().catch(() => {});
  await load();
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') { loadFails = 0; load(); } });
  addEventListener('online', () => { loadFails = 0; load(); });
}

boot();
