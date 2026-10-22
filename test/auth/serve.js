// Fixture server for the auth tests. Start it twice to get two origins (app and fake identity provider).
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), 'fixtures');

export function startServer() {
  const server = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    if (u.pathname === '/cookies') { res.writeHead(200, { 'content-type': 'text/plain' }); return res.end(req.headers.cookie || ''); }
    const rel = u.pathname === '/' ? '/plain.html' : u.pathname.endsWith('.html') ? u.pathname : u.pathname + '.html';
    const file = path.join(DIR, path.normalize(rel));
    if (!file.startsWith(DIR) || !fs.existsSync(file)) { res.writeHead(404); return res.end('not found'); }
    const headers = { 'content-type': 'text/html; charset=utf-8' };
    // Session cookies (no Max-Age): exactly the kind Chrome forgets when it restarts.
    if (rel === '/wall.html') headers['set-cookie'] = 'wallsess=w1; Path=/';
    if (rel === '/done.html') headers['set-cookie'] = 'solved=yes; Path=/';
    res.writeHead(200, headers);
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => {
    const { port } = server.address();
    resolve({ port, url: `http://127.0.0.1:${port}`, close: () => new Promise((r) => { server.close(r); server.closeAllConnections?.(); }) });
  }));
}
