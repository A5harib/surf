// Isolated world: hands what hook.js copied to the background worker.
window.addEventListener('message', (e) => {
  if (e.source !== window || !e.data || !e.data.__radar) return;
  chrome.runtime.sendMessage({ kind: 'payload', url: e.data.url, text: e.data.text, page: location.href }).catch(() => {});
});
