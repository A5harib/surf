// Fixture server for test/net and test/state. Random port, no dependencies.
import http from 'node:http';

const PAGE = `<!doctype html><html><head><title>Net fixture</title></head><body>
<h1>Net fixture</h1>
<div id="out">loading</div>
<script>
fetch('/api/users').then(r => r.text()).then(t => { document.getElementById('out').textContent = t; })
  .catch(e => { document.getElementById('out').textContent = 'failed: ' + e.message; });
</script>
</body></html>`;

const STORE = `<!doctype html><html><head><title>Store fixture</title></head><body>
<h1>Store fixture</h1><div id="out"></div>
<script>document.getElementById('out').textContent = 'token=' + localStorage.getItem('token');</script>
</body></html>`;

export function startServer() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const json = (o, h = {}) => { res.writeHead(200, { 'content-type': 'application/json', ...h }); res.end(JSON.stringify(o)); };
      if (u.pathname === '/' || u.pathname === '/page.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(PAGE); }
      if (u.pathname === '/store.html') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end(STORE); }
      if (u.pathname === '/api/users') return json({ users: ['real'] });
      if (u.pathname === '/api/big') return json({ data: 'x'.repeat(10000) });
      if (u.pathname === '/api/login') return json({ ok: true }, { 'set-cookie': 'sess=s3cret; Path=/; HttpOnly' });
      if (u.pathname === '/api/echo') return json({ method: req.method, cookie: req.headers.cookie || '', test: req.headers['x-test'] || '', type: req.headers['content-type'] || '', body });
      if (u.pathname === '/api/redirect') { res.writeHead(302, { location: '/api/users' }); return res.end(); }
      res.writeHead(404, { 'content-type': 'text/plain' }); res.end('not found');
    });
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({ port, url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }) });
  }));
}
