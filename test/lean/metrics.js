// Process-tree memory and CPU telemetry for isolated surf/Chrome benchmarks.
// Strictly filters to processes belonging to a specific SURF_HOME / profile path and daemon PID.
import { execFileSync } from 'node:child_process';

const WIN = process.platform === 'win32';

function classifyChrome(cmd = '') {
  if (!cmd) return 'chrome-other';
  const m = /--type=([^\s"]+)/.exec(cmd);
  if (!m) return 'browser';
  const t = m[1];
  if (t === 'utility') {
    const sub = /--utility-sub-type=([^\s"]+)/.exec(cmd);
    if (sub) {
      if (/NetworkService/i.test(sub[1])) return 'utility-network';
      if (/StorageService/i.test(sub[1])) return 'utility-storage';
      if (/AudioService/i.test(sub[1])) return 'utility-audio';
      return `utility-${sub[1].split('.').pop()}`;
    }
    return 'utility';
  }
  return t;
}

/**
 * Snapshot all processes belonging to this isolated profile dir (Chrome tree) and optional daemon PID.
 * Returns { ts, procs: [{ pid, ppid, name, role, pwsBytes, wsBytes, privBytes, cpuMs }], summary }
 */
export function sampleProcs({ profileDir = '', matchCmd = '', rootPids = [], daemonPid = 0 } = {}) {
  const ts = performance.now();
  const needle = (matchCmd || profileDir || '').toLowerCase();
  const seeds = new Set(rootPids.filter((x) => Number.isInteger(x) && x > 0));
  if (daemonPid > 0) seeds.add(daemonPid);

  if (WIN) {
    const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$procs = Get-CimInstance Win32_Process | Where-Object { $_.Name -in @('chrome.exe','node.exe') }
$gp = @{}
foreach ($p in (Get-Process -Name chrome,node)) {
  $gp[$p.Id] = @{ ws = [int64]$p.WorkingSet64; priv = [int64]$p.PrivateMemorySize64; cpu = [double]$p.TotalProcessorTime.TotalMilliseconds }
}
$perf = @{}
foreach ($r in (Get-CimInstance Win32_PerfRawData_PerfProc_Process | Where-Object { $_.Name -like 'chrome*' -or $_.Name -like 'node*' })) {
  $perf[[int]$r.IDProcess] = [int64]$r.WorkingSetPrivate
}
$out = foreach ($w in $procs) {
  $id = [int]$w.ProcessId
  $g = $gp[$id]
  if (-not $g) { continue }
  $pws = if ($perf.ContainsKey($id)) { $perf[$id] } else { $g.ws }
  [pscustomobject]@{
    pid = $id
    ppid = [int]$w.ParentProcessId
    name = $w.Name
    cmd = if ($w.CommandLine) { $w.CommandLine } else { '' }
    pws = $pws
    ws = $g.ws
    priv = $g.priv
    cpu = [math]::Round($g.cpu, 3)
  }
}
$out | ConvertTo-Json -Compress -Depth 3
`;
    let raw = '';
    try {
      raw = execFileSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
        encoding: 'utf8',
        maxBuffer: 16 * 1024 * 1024,
        windowsHide: true,
        timeout: 20000,
      }).trim();
    } catch {
      return emptySample(ts);
    }
    if (!raw) return emptySample(ts);
    let rows = [];
    try {
      const parsed = JSON.parse(raw);
      rows = Array.isArray(parsed) ? parsed : [parsed];
    } catch {
      return emptySample(ts);
    }

    // Include any Chrome process matching needle, any seed PID, and all descendants of matched Chrome PIDs
    // (catches crashpad-handler and utility children that may not repeat --user-data-dir).
    const matched = new Set(seeds);
    if (needle) {
      for (const r of rows) {
        if (r.name.toLowerCase() === 'chrome.exe' && r.cmd.toLowerCase().includes(needle)) {
          matched.add(r.pid);
        }
      }
    }
    let grew = true;
    while (grew) {
      grew = false;
      for (const r of rows) {
        if (!matched.has(r.pid) && r.name.toLowerCase() === 'chrome.exe' && matched.has(r.ppid)) {
          matched.add(r.pid);
          grew = true;
        }
      }
    }

    const procs = [];
    for (const r of rows) {
      if (!matched.has(r.pid)) continue;
      const isDaemon = r.pid === daemonPid;
      const isChrome = r.name.toLowerCase() === 'chrome.exe';
      if (!isDaemon && !isChrome) continue;
      procs.push({
        pid: r.pid,
        ppid: r.ppid,
        name: r.name,
        role: isDaemon ? 'daemon' : classifyChrome(r.cmd),
        pwsBytes: Number(r.pws) || 0,
        wsBytes: Number(r.ws) || 0,
        privBytes: Number(r.priv) || 0,
        cpuMs: Number(r.cpu) || 0,
      });
    }
    return buildSample(ts, procs);
  }

  // POSIX fallback (Linux/macOS)
  let raw = '';
  try {
    raw = execFileSync('ps', ['-eo', 'pid=,ppid=,rss=,cputime=,comm=,args='], { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return emptySample(ts);
  }
  const rows = [];
  for (const line of raw.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+([0-9:.-]+)\s+(\S+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const rssBytes = Number(m[3]) * 1024;
    rows.push({
      pid: Number(m[1]),
      ppid: Number(m[2]),
      name: m[5],
      cmd: m[6],
      pws: rssBytes,
      ws: rssBytes,
      priv: rssBytes,
      cpu: parsePosixTime(m[4]),
    });
  }
  const matched = new Set(seeds);
  if (needle) {
    for (const r of rows) if (r.cmd.toLowerCase().includes(needle)) matched.add(r.pid);
  }
  let grew = true;
  while (grew) {
    grew = false;
    for (const r of rows) {
      if (!matched.has(r.pid) && matched.has(r.ppid)) { matched.add(r.pid); grew = true; }
    }
  }
  const procs = rows.filter((r) => matched.has(r.pid)).map((r) => ({
    pid: r.pid,
    ppid: r.ppid,
    name: r.name,
    role: r.pid === daemonPid ? 'daemon' : classifyChrome(r.cmd),
    pwsBytes: r.pws,
    wsBytes: r.ws,
    privBytes: r.priv,
    cpuMs: r.cpu,
  }));
  return buildSample(ts, procs);
}

function parsePosixTime(s) {
  let days = 0;
  if (s.includes('-')) { const [d, rest] = s.split('-'); days = Number(d); s = rest; }
  const parts = s.split(':').map(Number);
  const sec = parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : parts[0] * 60 + parts[1];
  return (days * 86400 + sec) * 1000;
}

function emptySample(ts) {
  return buildSample(ts, []);
}

const toMB = (b) => Math.round((b / (1024 * 1024)) * 100) / 100;

function buildSample(ts, procs) {
  const chrome = procs.filter((p) => p.role !== 'daemon');
  const daemon = procs.filter((p) => p.role === 'daemon');
  const sum = (arr, k) => arr.reduce((a, x) => a + (x[k] || 0), 0);
  const byRole = {};
  for (const p of procs) {
    const e = (byRole[p.role] ||= { count: 0, pwsMB: 0, wsMB: 0, privMB: 0, cpuMs: 0 });
    e.count++;
    e.pwsMB = Math.round((e.pwsMB + p.pwsBytes / 1048576) * 100) / 100;
    e.wsMB = Math.round((e.wsMB + p.wsBytes / 1048576) * 100) / 100;
    e.privMB = Math.round((e.privMB + p.privBytes / 1048576) * 100) / 100;
    e.cpuMs = Math.round((e.cpuMs + p.cpuMs) * 10) / 10;
  }
  return {
    ts,
    procs,
    summary: {
      chromeCount: chrome.length,
      chromePwsMB: toMB(sum(chrome, 'pwsBytes')),
      chromeWsMB: toMB(sum(chrome, 'wsBytes')),
      chromePrivMB: toMB(sum(chrome, 'privBytes')),
      chromeCpuMs: Math.round(sum(chrome, 'cpuMs') * 10) / 10,
      daemonPwsMB: toMB(sum(daemon, 'pwsBytes')),
      daemonWsMB: toMB(sum(daemon, 'wsBytes')),
      daemonPrivMB: toMB(sum(daemon, 'privBytes')),
      daemonCpuMs: Math.round(sum(daemon, 'cpuMs') * 10) / 10,
      totalCount: procs.length,
      totalPwsMB: toMB(sum(procs, 'pwsBytes')),
      totalWsMB: toMB(sum(procs, 'wsBytes')),
      totalPrivMB: toMB(sum(procs, 'privBytes')),
      totalCpuMs: Math.round(sum(procs, 'cpuMs') * 10) / 10,
      byRole,
    },
  };
}

/**
 * Compute exact CPU time delta between two process snapshots (handles newly spawned processes).
 */
export function cpuDelta(before, after, wallMs) {
  const prev = new Map(before.procs.map((p) => [p.pid, p]));
  let chromeCpuMs = 0;
  let daemonCpuMs = 0;
  for (const p of after.procs) {
    const old = prev.get(p.pid);
    const d = old ? Math.max(0, p.cpuMs - old.cpuMs) : p.cpuMs;
    if (p.role === 'daemon') daemonCpuMs += d;
    else chromeCpuMs += d;
  }
  const totalCpuMs = chromeCpuMs + daemonCpuMs;
  const wall = Math.max(1, wallMs);
  return {
    wallMs: Math.round(wall),
    chromeCpuMs: Math.round(chromeCpuMs * 10) / 10,
    daemonCpuMs: Math.round(daemonCpuMs * 10) / 10,
    totalCpuMs: Math.round(totalCpuMs * 10) / 10,
    chromeCpuPct: Math.round((chromeCpuMs / wall) * 1000) / 10,
    daemonCpuPct: Math.round((daemonCpuMs / wall) * 1000) / 10,
    totalCpuPct: Math.round((totalCpuMs / wall) * 1000) / 10,
  };
}
