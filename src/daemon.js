// Long-lived process that owns the browser. Clients POST commands, we run them
// one at a time against the shared Chrome. Keeping Chrome and the CDP connection
// warm is the whole speed story: each command is a few CDP round trips, not a launch.
import http from 'node:http';
import fs from 'node:fs';
import crypto from 'node:crypto';
import { HOME, STATE } from './paths.js';
import { Session } from './browser.js';
import { run } from './commands.js';

const token = crypto.randomBytes(16).toString('hex');
const session = new Session();
let queue = Promise.resolve();

async function execAll(cmds) {
  const results = [];
  for (const c of cmds) {
    const t0 = Date.now();
    try {
      const out = await run(session, { cmd: c.cmd, args: c.args || [], flags: c.flags || {} });
      results.push({ ok: true, out, ms: Date.now() - t0 });
    } catch (e) {
      results.push({ ok: false, error: (e?.message || String(e)).split('\n')[0], ms: Date.now() - t0 });
      if (!c.flags?.continue) break;
    }
    if (c.cmd === 'stop') { setTimeout(shutdown, 50); break; }
  }
  return results;
}

const server = http.createServer(async (req, res) => {
  if (req.headers['x-surf-token'] !== token) { res.writeHead(403); res.end(); return; }
  if (req.url === '/health') { res.end('ok'); return; }
  let body = '';
  for await (const chunk of req) body += chunk;
  let cmds;
  try { cmds = JSON.parse(body).cmds; } catch { res.writeHead(400); res.end(); return; }
  const job = queue.then(() => execAll(cmds));
  queue = job.catch(() => {});
  const results = await job;
  const out = JSON.stringify({ results });
  res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(out) });
  res.end(out);
});

async function shutdown() {
  try { await session.close(); } catch {}
  try { if (JSON.parse(fs.readFileSync(STATE, 'utf8')).pid === process.pid) fs.unlinkSync(STATE); } catch {}
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

fs.mkdirSync(HOME, { recursive: true });
server.listen(0, '127.0.0.1', () => {
  const { port } = server.address();
  fs.writeFileSync(STATE, JSON.stringify({ port, token, pid: process.pid, started: Date.now() }));
  console.log(`[${new Date().toISOString()}] surf daemon ${process.pid} on ${port}`);
});
