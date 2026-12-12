// Google sign-in through Clerk (the same Clerk development instance as a5-mcp, so Google Cloud needs no change).
// Clerk only proves who someone is: the site checks the verified email against SURF_ALLOWED_EMAILS, sets its own
// cookie, and ends the Clerk session at once.
import { createClerkClient, verifyToken } from '@clerk/backend';

export const googleReady = () => !!process.env.CLERK_PUBLISHABLE_KEY && !!process.env.CLERK_SECRET_KEY;

// The publishable key carries the instance's own domain, which also serves clerk-js.
export function clerkBrowser() {
  const key = process.env.CLERK_PUBLISHABLE_KEY || '';
  const host = Buffer.from(key.split('_')[2] || '', 'base64').toString().replace(/\$$/, '');
  return { key, host, src: `https://${host}/npm/@clerk/clerk-js@6/dist/clerk.browser.js` };
}

// -> the verified primary email of the Google account that signed in.
export async function verifiedEmail(token, origin) {
  const secretKey = process.env.CLERK_SECRET_KEY;
  const claims = await verifyToken(token, { secretKey, authorizedParties: [origin] });
  const clerk = createClerkClient({ secretKey });
  try {
    const user = await clerk.users.getUser(claims.sub);
    const e = user.emailAddresses.find((x) => x.id === user.primaryEmailAddressId);
    return e?.verification?.status === 'verified' ? e.emailAddress.toLowerCase() : null;
  } finally {
    if (claims.sid) await clerk.sessions.revokeSession(claims.sid).catch(() => {});
  }
}

// The page that runs Clerk in the browser: first visit goes to Google, the way back posts the token to
// /v1/auth/complete. next is a path on this site.
export function signInPage(next) {
  const c = clerkBrowser();
  const at = '/v1/auth/google?cb=1';
  const js = `
const at = ${JSON.stringify(at)}, back = new URLSearchParams(location.search).has("cb");
const say = (t, retry) => { document.getElementById("say").textContent = t; document.getElementById("retry").hidden = !retry; };
async function run() {
  const C = window.Clerk;
  await C.load();
  const out = () => Promise.race([C.signOut(() => {}), new Promise((r) => setTimeout(r, 4000))]).catch(() => {});
  if (!back) {
    if (C.session) await out();
    sessionStorage.setItem("surfnext", ${JSON.stringify(next).replace(/</g, '\\u003c')});
    return C.client.signIn.authenticateWithRedirect({ strategy: "oauth_google", redirectUrl: at, redirectUrlComplete: at, oidcPrompt: "select_account" });
  }
  if (!C.session) await C.handleRedirectCallback({ signInUrl: at, signUpUrl: at, continueSignUpUrl: at, signInFallbackRedirectUrl: at, signUpFallbackRedirectUrl: at }, async () => {});
  if (!C.session) return say("Google sign-in did not finish.", true);
  const token = await C.session.getToken();
  const res = await fetch("/v1/auth/complete", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ token }) });
  const body = await res.json().catch(() => ({}));
  await out();
  if (!res.ok) return say(body.error || "Sign-in failed.", true);
  const n = sessionStorage.getItem("surfnext") || "/";
  sessionStorage.removeItem("surfnext");
  location.replace(n.startsWith("/") && !n.startsWith("//") ? n : "/");
}
function start() { run().catch((e) => { console.error(e); say("Google sign-in failed: " + (e.errors?.[0]?.longMessage || e.message || "unknown error"), true); }); }
function blocked() { say("The sign-in script did not load. Check your connection or ad blocker.", true); }
`;
  const csp = [
    "default-src 'none'",
    `script-src 'self' 'unsafe-inline' https://${c.host} https://challenges.cloudflare.com`,
    `connect-src 'self' https://${c.host}`,
    `frame-src https://challenges.cloudflare.com`,
    "img-src 'self' data: https://img.clerk.com",
    "style-src 'self' 'unsafe-inline'",
    "worker-src 'self' blob:",
    "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'",
  ].join('; ');
  const body = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>surf | sign in</title><meta name="robots" content="noindex"><link rel="stylesheet" href="/app.css"><link rel="icon" href="/icon.svg"></head>
<body class="gate"><main><h1>surf</h1><p id="say" role="status">Talking to Google.</p>
<p id="retry" hidden><a class="btn" href="/v1/auth/google">Try again</a></p><div id="clerk-captcha"></div>
<noscript><p>Google sign-in needs JavaScript.</p></noscript></main>
<script>${js}</script>
<script async crossorigin="anonymous" data-clerk-publishable-key="${c.key}" src="${c.src}" onload="start()" onerror="blocked()"></script></body></html>`;
  return { body, csp };
}
