// Checks an address handed to the live view in its link (?url=...). Only http and https get through, with
// https:// added when no scheme is given. Anything else (javascript:, file:, chrome:, data:, ...) is refused,
// and so is an address with a user name in it, since "https://bank.com@evil.example" reads like bank.com.
// Returns the full address, or null. Loaded by live.html and by test/remote/openurl.js.
function safeOpenUrl(input) {
  const s = String(input ?? '').trim();
  if (!s || s.length > 2000 || /[\s\u0000-\u001f\u007f]/.test(s)) return null;
  let full = s;
  if (!/^https?:\/\//i.test(s)) {
    if (/^[a-z][a-z0-9+.-]*:(?!\d)/i.test(s) || s.startsWith('//') || s.startsWith('\\')) return null; // another scheme
    full = 'https://' + s;
  }
  let u;
  try { u = new URL(full); } catch { return null; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
  if (u.username || u.password) return null;
  const host = u.hostname;
  if (!host || !(host.includes('.') || host === 'localhost' || host.startsWith('['))) return null;
  return u.href;
}
if (typeof module !== 'undefined') module.exports = { safeOpenUrl };
