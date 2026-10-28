// surf drives this from the daemon (src/extensions.js) by evaluating in this worker.
// keep: ids that stay on. Returns the ids it switched off.
self.solo = async (keep) => {
  const off = [];
  for (const e of await chrome.management.getAll()) {
    if (e.id === chrome.runtime.id || keep.includes(e.id) || !e.enabled || e.type === 'theme') continue;
    try { await chrome.management.setEnabled(e.id, false); off.push({ id: e.id, name: e.name }); } catch {}
  }
  return off;
};
self.restore = async (ids) => {
  const on = [];
  for (const id of ids) { try { await chrome.management.setEnabled(id, true); on.push(id); } catch {} }
  return on;
};
