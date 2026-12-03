// FedCM: Chrome's own "Sign in with <provider>" account chooser (navigator.credentials.get({identity})).
// Google One Tap and many "Continue with Google" buttons use it. Headless Chrome draws no dialog, so
// without this the page waits for an answer nobody can give. Chrome reports each dialog over CDP
// (FedCm domain). We print it with its account list after open and after actions, and
// `surf fedcm <n>|dismiss|continue` answers it. Picking an account is the user's call, so nothing
// is ever chosen automatically.
const STATE = new WeakMap(); // page -> { cdp, dialog, told, flowAt, missed }
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// Per page, from browser.js when a page appears. One CDP session and one FedCm.enable.
export async function hook(context, page) {
  if (STATE.has(page)) return;
  const st = { cdp: null, dialog: null, told: false, flowAt: 0 };
  STATE.set(page, st);
  // Every FedCM request starts with the browser fetching the provider's /.well-known/web-identity.
  // From then a dialog may be a moment away (claude.ai: about 1.5s), so reports wait for it.
  page.on('request', (r) => { if (r.url().includes('/.well-known/web-identity')) st.flowAt = Date.now(); });
  // A new document drops the old dialog; Chrome does not always send dialogClosed for it.
  page.on('framenavigated', (f) => { if (f === page.mainFrame()) { st.dialog = null; st.missed = null; } });
  const cdp = st.cdp = await context.newCDPSession(page);
  if (process.env.SURF_DEBUG) for (const ev of ['FedCm.dialogShown', 'FedCm.dialogClosed']) cdp.on(ev, (e) => console.log(new Date().toISOString(), ev, page.url().slice(0, 60), JSON.stringify(e).slice(0, 200)));
  cdp.on('FedCm.dialogShown', (e) => { st.dialog = e; st.told = false; st.flowAt = 0; });
  // One dialog per tab at most. Chrome has closed id 1 after showing id 2, so any close clears it.
  cdp.on('FedCm.dialogClosed', () => {
    // Auto sign-in closes on its own within a second; still tell the agent once that it happened.
    if (st.dialog?.dialogType === 'AutoReauthn' && !st.told) st.missed = st.dialog;
    st.dialog = null;
  });
  // disableRejectionDelay: a dismissed call rejects at once instead of after Chrome's random delay.
  await cdp.send('FedCm.enable', { disableRejectionDelay: true });
}

// A FedCM request started in the last 4s and no dialog yet: wait for it, up to the rest of those 4s.
// A flow that never shows a dialog (no accounts, provider error) costs that wait once.
const WAIT = 4000;
async function settle(pages) {
  const sts = pages.map((p) => STATE.get(p)).filter(Boolean);
  while (!sts.some((st) => st.dialog || st.missed)) {
    const live = sts.filter((st) => st.flowAt && Date.now() - st.flowAt < WAIT);
    for (const st of sts) if (!live.includes(st)) st.flowAt = 0;
    if (!live.length) return;
    await sleep(25);
  }
}

const who = (a) => `${a.name || a.givenName || a.email}${a.email && a.email !== a.name ? ` <${a.email}>` : ''}`;
const ACTIONS = {
  AccountChooser: (d) => (d.accounts?.length ? 'hint: sign in with "surf fedcm 1" (account number), or "surf fedcm dismiss". Ask the user which account if unsure.' : 'hint: "surf fedcm dismiss" to close it.'),
  ConfirmIdpLogin: (d) => `hint: not signed in to ${d.accounts?.[0]?.idpConfigUrl ? new URL(d.accounts[0].idpConfigUrl).host : 'the provider'}. "surf fedcm continue" opens its sign-in popup, "surf fedcm dismiss" closes it.`,
  Error: () => 'hint: "surf fedcm dismiss" to close it.',
};

// One block per dialog: what it asks, the numbered accounts, how to answer.
export function describe(d) {
  const t = d.dialogType;
  const title = (d.title || 'Sign in').replace(/[.?]$/, '');
  const accts = (d.accounts || []).map((a, i) => `[${i + 1}] ${who(a)}`).join(' ');
  let head;
  if (t === 'AutoReauthn') head = `fedcm: Chrome signed in automatically${d.accounts?.[0] ? ` as ${who(d.accounts[0])}` : ''}`;
  else if (t === 'Error') head = `fedcm: sign-in failed: ${title}${d.subtitle ? ` (${d.subtitle})` : ''}`;
  else head = `fedcm: ${title}?${d.subtitle ? ` ${d.subtitle}.` : ''}${accts ? ` accounts: ${accts}` : ''}`;
  const hint = (ACTIONS[t] || (() => ''))(d);
  return hint ? `${head}\n${hint}` : head;
}

const open = (pages) => [...new Set(pages)].filter((p) => p && !p.isClosed() && STATE.get(p)?.dialog);

// Dialogs nobody has been told about yet, for the end of open, snap and actions. Each is told once.
export async function lines(pages) {
  await settle(pages);
  const out = [];
  for (const p of pages) {
    const st = STATE.get(p);
    if (st?.missed) { out.push(describe(st.missed)); st.missed = null; }
  }
  for (const p of open(pages)) {
    const st = STATE.get(p);
    if (st.told) continue;
    st.told = true;
    out.push(describe(st.dialog));
  }
  return [...new Set(out)];
}

// The page whose dialog is open, the given one first.
export async function find(pages) {
  await settle(pages);
  return open(pages)[0] || null;
}

export const dialogOf = (page) => STATE.get(page)?.dialog || null;

// Answer the open dialog on page: a 1-based account number, "dismiss", or "continue".
// Resolves once Chrome reports the dialog closed (or after 5s).
export async function answer(page, arg) {
  const st = STATE.get(page), d = st?.dialog;
  if (!d) throw new Error('no FedCM dialog is open');
  const { dialogId } = d, n = Number(arg);
  let call;
  if (/^(dismiss|cancel|close|no)$/i.test(arg)) call = ['FedCm.dismissDialog', { dialogId, triggerCooldown: false }];
  else if (/^(continue|login|signin)$/i.test(arg)) {
    if (d.dialogType === 'ConfirmIdpLogin') call = ['FedCm.clickDialogButton', { dialogId, dialogButton: 'ConfirmIdpLoginContinue' }];
    else if (d.dialogType === 'Error') call = ['FedCm.clickDialogButton', { dialogId, dialogButton: 'ErrorGotIt' }];
    else if (d.accounts?.length === 1) call = ['FedCm.selectAccount', { dialogId, accountIndex: 0 }];
    else throw new Error(`this dialog has ${d.accounts?.length || 0} accounts: pick one with "surf fedcm <n>"`);
  } else if (Number.isInteger(n) && n >= 1) {
    if (!d.accounts?.length || d.dialogType !== 'AccountChooser') throw new Error(`this FedCM dialog (${d.dialogType}) has no account to pick. Use "surf fedcm continue" or "surf fedcm dismiss".`);
    if (n > d.accounts.length) throw new Error(`no account ${n}: the dialog lists ${d.accounts.length}`);
    call = ['FedCm.selectAccount', { dialogId, accountIndex: n - 1 }];
  } else throw new Error('usage: surf fedcm [n|dismiss|continue]');
  await st.cdp.send(...call);
  if (call[0] !== 'FedCm.dismissDialog') st.dialog = null; // selectAccount closes it without a dialogClosed event in some versions
  for (let t = Date.now(); st.dialog && st.dialog.dialogId === dialogId && Date.now() - t < 5000;) await sleep(20);
  if (st.dialog?.dialogId === dialogId) st.dialog = null;
  if (/^FedCm\.selectAccount/.test(call[0])) return `chose account ${call[1].accountIndex + 1}: ${who(d.accounts[call[1].accountIndex])}`;
  return call[0] === 'FedCm.dismissDialog' ? 'dismissed' : 'continued';
}

// The open dialog on page as plain data, for chat-native sign-in (src/commands/login.js). Read-only: it neither
// waits nor marks the dialog as told, so "surf fedcm" still shows it. null when no dialog is open.
//   -> { type, title, accounts: [{ n, label, email }], line }   line: one chat line with the numbered accounts
export function accountsOf(page) {
  const d = STATE.get(page)?.dialog;
  if (!d) return null;
  const accounts = (d.accounts || []).map((a, i) => ({ n: i + 1, label: who(a), email: a.email || '' }));
  return { type: d.dialogType, title: d.title || '', accounts, line: accounts.map((a) => `[${a.n}] ${a.label}`).join(' ') };
}
