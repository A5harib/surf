// Page.captureScreenshot that cannot hang on a background tab.
//
// Headless Chrome only paints the front tab once any tab has been brought forward or screencast (the live
// handoff does both). A capture on another tab then waits for a frame that never comes. Measured 2026-11-12:
// after a handoff, `surf screenshot` on that tab hung past 200 s while url and snap answered at once.
// document.visibilityState stays "visible" there, so pages are not throttled; only the surface capture waits.
// A capture with fromSurface off still answers on such a tab (about 250 ms), and it does not change which tab
// is in front, so other agents' tabs are left alone. That is the fallback when the normal capture stalls.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function capture(cdp, params, stall = 700) {
  const first = cdp.send('Page.captureScreenshot', params);
  first.catch(() => {});
  const quick = await Promise.race([first, sleep(stall).then(() => null)]);
  if (quick) return quick;
  const second = cdp.send('Page.captureScreenshot', { ...params, fromSurface: false });
  second.catch(() => {});
  return Promise.any([first, second]);
}
