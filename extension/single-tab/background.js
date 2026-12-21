// Sends better pr links that open in a new tab to the better pr tab that is
// already open (switching pages in place, no reload), then closes the new
// tab. GitHub pull request links that open in a new tab go to better pr too:
// to the open better pr tab if there is one, otherwise the new tab loads the
// PR in better pr. Navigation inside an existing tab is left alone, and so are
// tabs opened from a better pr tab (middle-click, "View on GitHub"), so you
// can still open a second tab or GitHub on purpose. GitHub routing can be
// turned off in the extension's options.

const HOST = "proud-mud-03aa2ab0f.6.azurestaticapps.net";
const PATTERN = `https://${HOST}/*`;
const GITHUB_PR = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/;

// The better pr URL for a link, or null if the link isn't one we route.
function betterPrUrl(url) {
  if (new URL(url).hostname === HOST) return url;
  const m = url.match(GITHUB_PR);
  return m ? `https://${HOST}/${m[1]}/${m[2]}/pull/${m[3]}` : null;
}

// Tabs created recently that haven't loaded anything yet. In-memory is enough:
// onCreated wakes the service worker and the first navigation follows at once.
const freshTabs = new Map(); // tabId -> openerTabId

chrome.tabs.onCreated.addListener((tab) => {
  if (tab.id !== undefined) freshTabs.set(tab.id, tab.openerTabId);
});

chrome.tabs.onRemoved.addListener((tabId) => freshTabs.delete(tabId));

chrome.webNavigation.onBeforeNavigate.addListener(
  async ({ tabId, frameId, url: linkUrl }) => {
    if (frameId !== 0 || !freshTabs.has(tabId)) return;
    const openerTabId = freshTabs.get(tabId);
    freshTabs.delete(tabId);

    const url = betterPrUrl(linkUrl);
    if (!url) return;
    if (url !== linkUrl) {
      const { routeGitHub } = await chrome.storage.sync.get({
        routeGitHub: true,
      });
      if (!routeGitHub) return;
    }

    const existing = (await chrome.tabs.query({ url: PATTERN })).filter(
      (t) => t.id !== tabId
    );
    if (existing.some((t) => t.id === openerTabId)) return;
    if (existing.length === 0) {
      // No better pr tab yet: open the GitHub PR in better pr right here.
      if (url !== linkUrl) await chrome.tabs.update(tabId, { url });
      return;
    }

    const target = existing.reduce((a, b) =>
      (b.lastAccessed ?? 0) > (a.lastAccessed ?? 0) ? b : a
    );
    await chrome.tabs.update(target.id, { active: true });
    try {
      await chrome.scripting.executeScript({
        target: { tabId: target.id },
        world: "MAIN",
        func: navigateInPage,
        args: [url],
      });
    } catch {
      // Sleeping/discarded tabs can't run scripts; load the URL instead.
      await chrome.tabs.update(target.id, { url });
    }
    await chrome.windows.update(target.windowId, { focused: true });
    await chrome.tabs.remove(tabId);
  },
  {
    url: [
      { hostEquals: HOST },
      { hostEquals: "github.com", pathContains: "/pull/" },
    ],
  }
);

// Runs inside the better pr page. The app treats the URL as the source of
// truth and listens for popstate, so this switches pages without a reload.
// The state mirrors React Router's shape so back/forward keep working.
function navigateInPage(url) {
  const idx = (history.state?.idx ?? 0) + 1;
  const key = Math.random().toString(36).slice(2, 10);
  history.pushState({ usr: null, key, idx }, "", url);
  dispatchEvent(new PopStateEvent("popstate", { state: history.state }));
}

// A fresh tab that goes somewhere else first is no longer fresh.
chrome.webNavigation.onCommitted.addListener(({ tabId, frameId }) => {
  if (frameId === 0) freshTabs.delete(tabId);
});
