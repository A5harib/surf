// Local IPC transport helpers: Windows Named Pipes and Unix Domain Sockets.
// Used by the daemon to listen on a local socket alongside 127.0.0.1 TCP.
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import crypto from 'node:crypto';

const WIN = process.platform === 'win32';

// Deterministic per-home pipe / socket path.
// Windows: \\.\pipe\surf-<first 16 hex chars of sha256(resolved lowercase home)>
// Unix/macOS: <home>/daemon.sock
export function pipePathFor(home) {
  const resolved = path.resolve(home);
  if (WIN) {
    const hash = crypto.createHash('sha256').update(resolved.toLowerCase()).digest('hex').slice(0, 16);
    return `\\\\.\\pipe\\surf-${hash}`;
  }
  return path.join(resolved, 'daemon.sock');
}

// Probe whether a process is actively listening on a local socket/pipe.
export function pipeListening(sockPath, timeoutMs = 250) {
  return new Promise((resolve) => {
    const s = net.connect({ path: sockPath });
    let done = false;
    const finish = (v) => {
      if (done) return;
      done = true;
      s.destroy();
      resolve(v);
    };
    s.setTimeout(timeoutMs, () => finish(false));
    s.once('connect', () => finish(true));
    s.once('error', () => finish(false));
    s.once('close', () => finish(false));
  });
}

// Unlink a stale Unix socket file before listen() if no live daemon owns it.
// No-op on Windows (named pipes disappear when the last handle closes).
export async function cleanupStaleSocket(sockPath) {
  if (WIN || !sockPath) return true;
  if (!fs.existsSync(sockPath)) return true;
  if (await pipeListening(sockPath)) return false;
  try { fs.unlinkSync(sockPath); } catch {}
  return true;
}

// Best-effort removal of a Unix socket file during teardown.
export function removeSocket(sockPath) {
  if (WIN || !sockPath) return;
  try { fs.unlinkSync(sockPath); } catch {}
}

// True when an HTTP request arrived over a local Named Pipe or Unix Domain Socket.
// Node leaves socket.localAddress undefined/null for IPC sockets (TCP sets '127.0.0.1'/'::1').
export function isLocalIpc(req) {
  return Boolean(req?.socket?._surfIpc || req?.socket?.localAddress == null);
}
