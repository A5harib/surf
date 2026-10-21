// End-to-end test of the MCP server. Needs network (example.com) and Chrome.
// Run: node test/mcp/run.js
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HOME = path.join(process.env.TEMP || os.tmpdir(), 'surf-mcp');
const STATE = path.join(HOME, 'daemon.json');

const child = spawn(process.execPath, [path.join(ROOT, 'src', 'mcp.js')], {
  env: { ...process.env, SURF_HOME: HOME, SURF_SESSION: '' },
  stdio: ['pipe', 'pipe', 'inherit'],
});

const pending = new Map();
const raw = [];
readline.createInterface({ input: child.stdout }).on('line', (line) => {
  const m = JSON.parse(line); // every stdout line must be valid JSON
  raw.push(m);
  if (m.id !== undefined && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); }
});

let nextId = 1;
const rpc = (method, params) => new Promise((resolve, reject) => {
  const id = nextId++;
  const t = setTimeout(() => reject(new Error(`timeout waiting for ${method}`)), 90000);
  pending.set(id, (m) => { clearTimeout(t); resolve(m); });
  child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
});
const notify = (method, params) => child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
const tool = async (name, args) => (await rpc('tools/call', { name, arguments: args })).result;
const textOf = (r) => r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');

let passed = 0;
async function step(name, fn) {
  const t0 = Date.now();
  try { await fn(); passed++; console.log(`ok   ${name} (${Date.now() - t0}ms)`); }
  catch (e) { console.log(`FAIL ${name}: ${e.message}`); throw e; }
}

function stopDaemon() {
  try {
    const st = JSON.parse(fs.readFileSync(STATE, 'utf8'));
    process.kill(st.pid);
  } catch {}
}

try {
  await step('initialize echoes a supported version', async () => {
    const r = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } });
    assert.equal(r.result.protocolVersion, '2025-06-18');
    assert.ok(r.result.capabilities.tools);
    assert.equal(r.result.serverInfo.name, 'surf');
    notify('notifications/initialized');
  });

  await step('initialize falls back to latest for an unknown version', async () => {
    const r = await rpc('initialize', { protocolVersion: '1999-01-01' });
    assert.equal(r.result.protocolVersion, '2025-11-25');
  });

  await step('ping', async () => {
    assert.deepEqual((await rpc('ping')).result, {});
  });

  await step('tools/list', async () => {
    const { tools } = (await rpc('tools/list')).result;
    const names = tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['surf_act', 'surf_eval', 'surf_open', 'surf_run', 'surf_screenshot', 'surf_snap']);
    for (const t of tools) assert.equal(t.inputSchema.type, 'object');
    console.log(`     tools/list is about ${Math.round(JSON.stringify(tools).length / 4)} tokens`);
  });

  await step('open example.com', async () => {
    const r = await tool('surf_open', { url: 'example.com' });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /example\.com/i);
  });

  await step('snap gives refs', async () => {
    const r = await tool('surf_snap', {});
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /@e1\b/);
  });

  await step('act click @e1 navigates', async () => {
    const r = await tool('surf_act', { action: 'click', target: '@e1' });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /navigated|ok/);
  });

  await step('screenshot returns an image block', async () => {
    const r = await tool('surf_screenshot', {});
    assert.ok(!r.isError, textOf(r));
    const img = r.content.find((c) => c.type === 'image');
    assert.ok(img, 'no image block');
    assert.equal(img.mimeType, 'image/png');
    assert.equal(Buffer.from(img.data, 'base64').subarray(1, 4).toString(), 'PNG');
    const file = r.content.find((c) => c.type === 'text').text;
    assert.ok(fs.existsSync(file), `path not found: ${file}`);
  });

  await step('eval', async () => {
    const r = await tool('surf_eval', { js: '1 + 2' });
    assert.ok(!r.isError, textOf(r));
    assert.equal(textOf(r).trim(), '3');
  });

  await step('run batch', async () => {
    const r = await tool('surf_run', { commands: 'open example.com ;; title ;; url' });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /Example Domain/);
  });

  await step('tool error sets isError with the daemon message', async () => {
    const r = await tool('surf_act', { action: 'click', target: '@e999' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /^error: /);
  });

  await step('bad arguments set isError', async () => {
    const r = await tool('surf_act', { action: 'fill', target: '@e1' });
    assert.equal(r.isError, true);
    assert.match(textOf(r), /missing "text"/);
  });

  await step('unknown tool is a JSON-RPC error', async () => {
    const r = await rpc('tools/call', { name: 'nope', arguments: {} });
    assert.equal(r.error.code, -32602);
  });

  await step('unknown method is a JSON-RPC error', async () => {
    const r = await rpc('resources/list');
    assert.equal(r.error.code, -32601);
  });

  await step('stop via surf_run', async () => {
    const r = await tool('surf_run', { commands: 'stop' });
    assert.ok(!r.isError, textOf(r));
    assert.match(textOf(r), /stopped/);
    for (let i = 0; i < 100 && fs.existsSync(STATE); i++) await new Promise((r) => setTimeout(r, 100));
    assert.ok(!fs.existsSync(STATE), 'daemon.json still present');
  });

  console.log(`\n${passed} passed`);
} catch (e) {
  console.log(`\n${passed} passed, then failed`);
  process.exitCode = 1;
} finally {
  stopDaemon();
  child.stdin.end();
  await new Promise((r) => setTimeout(r, 1500));
  try { fs.rmSync(HOME, { recursive: true, force: true }); } catch {}
}
