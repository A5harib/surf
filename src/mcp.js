#!/usr/bin/env node
// MCP server for surf over stdio: JSON-RPC 2.0, one message per line.
// Hand-rolled on purpose, no SDK dependency. It talks to the same daemon as the
// CLI (through client.js), so the browser and its logins are shared.
// stdout carries protocol messages only. Everything else goes to stderr.
import fs from 'node:fs';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { resolve, readState, ensureDaemon, send, splitBatch } from './client.js';

const SUPPORTED = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'];
let VERSION = '0.1.0';
try { VERSION = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version; } catch {}

const log = (...a) => process.stderr.write(`[surf-mcp] ${a.join(' ')}\n`);

const str = (description) => ({ type: 'string', description });
const bool = (description) => ({ type: 'boolean', description });

export const TOOLS = [
  {
    name: 'surf_open',
    description: 'Open a URL in the shared, logged-in Chrome. Pass snap to get the page back as text.',
    inputSchema: { type: 'object', properties: { url: str('URL or host, e.g. x.com'), snap: bool('Return a snapshot of the page') }, required: ['url'] },
  },
  {
    name: 'surf_snap',
    description: 'Read the page as text. Interactive elements get refs like @e3 that surf_act and surf_run accept as targets, until the next snap. selector narrows to one part, diff shows only what changed since the last snap.',
    inputSchema: { type: 'object', properties: { selector: str('CSS or text= selector to limit the snapshot'), diff: bool('Only what changed since the last snap'), max: { type: 'number', description: 'Max elements' } } },
  },
  {
    name: 'surf_act',
    description: 'Act on the page. target is a ref (@e3) or selector. fill/type/select use text, press uses key (Enter, Tab, Control+a), scroll uses target as down|up|top|bottom|@ref and text as pixels. snap returns the new page.',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['click', 'fill', 'type', 'press', 'select', 'check', 'uncheck', 'hover', 'scroll'] },
        target: str('Ref like @e3, or a selector'),
        text: str('Text, option label, or scroll amount'),
        key: str('Key for press'),
        enter: bool('Press Enter after fill or type'),
        snap: bool('Return a snapshot after the action'),
      },
      required: ['action'],
    },
  },
  {
    name: 'surf_screenshot',
    description: 'Screenshot the page or one element. Returns the image and its file path.',
    inputSchema: { type: 'object', properties: { full: bool('Full page'), target: str('Ref or selector for one element') } },
  },
  {
    name: 'surf_eval',
    description: 'Run JavaScript in the page and return the result. An expression or a body with return.',
    inputSchema: { type: 'object', properties: { js: str('JavaScript to run') }, required: ['js'] },
  },
  {
    name: 'surf_run',
    description: 'Run several surf commands in one call, split by ;; or newlines, e.g. "open x.com ;; click @e3 ;; snap". Also covers tabs, tab, wait, text, html, back, forward, reload, url, title, upload, show (visible window to sign in), hide, status, stop.',
    inputSchema: { type: 'object', properties: { commands: str('Commands separated by ;; or newlines') }, required: ['commands'] },
  },
];

function need(args, ...keys) {
  for (const k of keys) {
    if (args[k] === undefined || args[k] === null || args[k] === '') throw new Error(`missing "${k}"`);
  }
}

function actCommand(a) {
  need(a, 'action');
  const flags = {};
  if (a.snap) flags.snap = true;
  if (a.enter) flags.enter = true;
  switch (a.action) {
    case 'click': case 'check': case 'uncheck': case 'hover':
      need(a, 'target');
      return { cmd: a.action, args: [a.target], flags };
    case 'fill':
      need(a, 'target');
      if (a.text === undefined) throw new Error('missing "text"');
      return { cmd: 'fill', args: [a.target, a.text], flags };
    case 'select':
      need(a, 'target', 'text');
      return { cmd: 'select', args: [a.target, a.text], flags };
    case 'type':
      need(a, 'text');
      if (a.target) { flags.into = true; return { cmd: 'type', args: [a.target, a.text], flags }; }
      return { cmd: 'type', args: [a.text], flags };
    case 'press':
      need(a, 'key');
      return { cmd: 'press', args: [a.key], flags };
    case 'scroll':
      return { cmd: 'scroll', args: [a.target || 'down', ...(a.text ? [a.text] : [])], flags };
    default:
      throw new Error(`unknown action "${a.action}"`);
  }
}

// Turns a tool call into daemon commands, plus an optional post-processor.
function plan(name, a) {
  switch (name) {
    case 'surf_open': {
      need(a, 'url');
      return { cmds: [{ cmd: 'open', args: [a.url], flags: a.snap ? { snap: true } : {} }] };
    }
    case 'surf_snap': {
      const flags = {};
      if (a.diff) flags.diff = true;
      if (a.max) flags.max = String(a.max);
      return { cmds: [{ cmd: 'snap', args: a.selector ? [a.selector] : [], flags }] };
    }
    case 'surf_act':
      return { cmds: [actCommand(a)] };
    case 'surf_screenshot': {
      const flags = {};
      if (a.full) flags.full = true;
      if (a.target) flags.el = a.target;
      return { cmds: [{ cmd: 'screenshot', args: [], flags }], image: true };
    }
    case 'surf_eval':
      need(a, 'js');
      return { cmds: [{ cmd: 'eval', args: [a.js], flags: {} }] };
    case 'surf_run': {
      need(a, 'commands');
      const cmds = splitBatch(a.commands);
      if (!cmds.length) throw new Error('no commands');
      return { cmds };
    }
    default:
      return null;
  }
}

const text = (t) => ({ type: 'text', text: t });
const asText = (out) => (typeof out === 'string' ? out : JSON.stringify(out, null, 2) ?? '');

async function callTool(name, args) {
  const p = plan(name, args || {});
  if (!p) return null;
  const paths = resolve(process.env.SURF_SESSION);
  // "stop" on a daemon that is not running should not start one just to stop it.
  if (p.cmds.length === 1 && p.cmds[0].cmd === 'stop' && !readState(paths)) return { content: [text('not running')] };
  const st = await ensureDaemon(paths);
  const results = await send(st, p.cmds);
  const content = [];
  let isError = false;
  for (const r of results) {
    if (!r.ok) { isError = true; content.push(text(`error: ${r.error}`)); continue; }
    if (p.image && typeof r.out === 'string') {
      try {
        content.push({ type: 'image', data: fs.readFileSync(r.out).toString('base64'), mimeType: /\.jpe?g$/i.test(r.out) ? 'image/jpeg' : 'image/png' });
        content.push(text(r.out));
        continue;
      } catch (e) { /* fall through and return the path as text */ }
    }
    const t = asText(r.out);
    if (t !== '') content.push(text(t));
  }
  if (!content.length) content.push(text('ok'));
  return isError ? { content, isError } : { content };
}

class RpcError extends Error {
  constructor(code, message) { super(message); this.code = code; }
}

async function handle(msg) {
  const { method, params } = msg;
  switch (method) {
    case 'initialize': {
      const want = params?.protocolVersion;
      return {
        protocolVersion: SUPPORTED.includes(want) ? want : SUPPORTED[0],
        capabilities: { tools: {} },
        serverInfo: { name: 'surf', version: VERSION },
      };
    }
    case 'ping': return {};
    case 'tools/list': return { tools: TOOLS };
    case 'tools/call': {
      const name = params?.name;
      if (!TOOLS.some((t) => t.name === name)) throw new RpcError(-32602, `unknown tool "${name}"`);
      try {
        return await callTool(name, params.arguments);
      } catch (e) {
        return { content: [text(`error: ${(e?.message || String(e)).split('\n')[0]}`)], isError: true };
      }
    }
    default:
      throw new RpcError(-32601, `method not found: ${method}`);
  }
}

const out = (obj) => process.stdout.write(JSON.stringify(obj) + '\n');

async function onMessage(msg) {
  if (!msg || typeof msg !== 'object' || typeof msg.method !== 'string') {
    if (msg && msg.id !== undefined && msg.method === undefined) return; // a response to us, we send no requests
    out({ jsonrpc: '2.0', id: msg?.id ?? null, error: { code: -32600, message: 'invalid request' } });
    return;
  }
  const isNotification = msg.id === undefined || msg.id === null;
  if (isNotification) {
    if (msg.method !== 'notifications/initialized' && !msg.method.startsWith('notifications/')) log(`ignored notification ${msg.method}`);
    return;
  }
  try {
    out({ jsonrpc: '2.0', id: msg.id, result: await handle(msg) });
  } catch (e) {
    const code = e instanceof RpcError ? e.code : -32603;
    out({ jsonrpc: '2.0', id: msg.id, error: { code, message: e?.message || String(e) } });
  }
}

export function serve() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch {
      out({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'parse error' } });
      return;
    }
    if (Array.isArray(msg)) msg.forEach((m) => onMessage(m));
    else onMessage(msg);
  });
  rl.on('close', () => log('stdin closed'));
  log(`ready, home ${resolve(process.env.SURF_SESSION).home}`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === fs.realpathSync(process.argv[1])) serve();
