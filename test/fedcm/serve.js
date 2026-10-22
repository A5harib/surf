// A tiny FedCM identity provider and a relying party page, for test/fedcm/run.js.
// Chrome treats http://localhost as secure, so FedCM works without TLS. The IdP is
// http://localhost:<port>, the site is http://127.0.0.1:<port>: two origins, two sites.
import http from 'node:http';

export const ACCOUNTS = [
  { id: '1234', name: 'Ana Lima', given_name: 'Ana', email: 'ana@idp.test', approved_clients: [] },
  { id: '5678', name: 'Ben Okafor', given_name: 'Ben', email: 'ben@idp.test', approved_clients: [] },
];

const RP = (cfg) => `<!doctype html><meta charset=utf-8><title>FedCM site</title>
<h1>FedCM site</h1>
<button id=go>Continue with TestIdP</button>
<p id=status>idle</p>
<script>
async function signIn() {
  const s = document.getElementById('status');
  s.textContent = 'asking';
  try {
    const c = await navigator.credentials.get({ identity: { providers: [{ configURL: ${JSON.stringify(cfg)}, clientId: 'rp1', nonce: 'n1' }] } });
    s.textContent = 'token ' + c.token;
  } catch (e) { s.textContent = 'rejected ' + e.name; }
}
document.getElementById('go').onclick = signIn;
if (location.search.includes('auto')) signIn();
</script>`;

export function startServer() {
  let port;
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    const idp = `http://localhost:${port}`;
    const json = (o, extra = {}) => { res.writeHead(200, { 'content-type': 'application/json', ...extra }); res.end(JSON.stringify(o)); };
    switch (u.pathname) {
      case '/.well-known/web-identity': return json({ provider_urls: [`${idp}/config.json`] });
      case '/config.json': return json({
        accounts_endpoint: '/accounts', client_metadata_endpoint: '/client_metadata',
        id_assertion_endpoint: '/assertion', login_url: '/login',
        branding: { background_color: '#1a73e8', color: '#ffffff', name: 'TestIdP' },
      });
      case '/accounts': return json({ accounts: ACCOUNTS });
      case '/client_metadata': return json({ privacy_policy_url: `${idp}/privacy`, terms_of_service_url: `${idp}/tos` });
      case '/assertion': {
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          const id = new URLSearchParams(body).get('account_id');
          json({ token: `tok-${id}` }, { 'access-control-allow-origin': req.headers.origin || '*', 'access-control-allow-credentials': 'true' });
        });
        return;
      }
      case '/login':
        res.writeHead(200, { 'content-type': 'text/html', 'set-login': 'logged-in' });
        return res.end('<title>TestIdP login</title><p>signed in</p><script>IdentityProvider.close?.()</script>');
      case '/rp':
        res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
        return res.end(RP(`${idp}/config.json`));
      default:
        res.writeHead(200, { 'content-type': 'text/html' });
        return res.end('<title>plain</title><p>plain page</p>');
    }
  });
  return new Promise((resolve) => server.listen(0, () => { // all interfaces: localhost may resolve to ::1
    port = server.address().port;
    resolve({ port, rp: `http://127.0.0.1:${port}/rp`, close: () => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }) });
  }));
}
