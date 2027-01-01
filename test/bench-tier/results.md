# Surf three-tier engine and 1Password benchmark results

Measured on Windows 10 x64, Intel Core i7-10810U, Node v22.19.0, Chrome 159.0.8154.113, against local fixtures in isolated temporary `SURF_HOME` directories.

## Before vs after

| Metric | Before, Chrome only | After, Tier 1 HTTP + lazy browser | Change |
|---|---:|---:|---:|
| Cold start, CLI to first page | 3,497.9 ms Rust / 3,877.3 ms Node | 1,398.1 ms | 2.5x to 2.8x faster |
| Warm read, `tiny.html` | 240.6 ms | 120.1 ms | 2.0x faster |
| Warm read, `form.html` | 229.7 ms | 114.8 ms | 2.0x faster |
| Warm read, `heavy.html` | 329.3 ms | 134.8 ms | 2.4x faster |
| 3-page read suite total | 799.6 ms | 369.7 ms | 2.2x faster |
| Chrome RAM, Private Working Set | 120.87 MB, 4 processes | 0.00 MB, 0 processes | 100% eliminated on HTTP reads |
| Total RAM, Private Working Set | 178.07 MB | 23.81 MB | 7.5x smaller |
| Total RAM, Working Set | 388.44 MB | 60.92 MB | 6.4x smaller |
| Chrome CSV import, 3 logins via Setup UI | n/a | 61.2 ms | New |
| 1Password vault lookup via CLI | n/a | 139.9 ms | New |

## Re-run commands

- Spec checks: `node test/spec/run.js`
- Tier engine, 1Password, homescreen, and benchmarks: `node test/bench-tier/run.js`
- Encrypted session sync tests: `node test/sync/run.js`
