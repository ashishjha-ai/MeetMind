// MeetMind toolbar button: open the floating glass overlay ON TOP of the page.
// If the page cannot take an overlay (chrome:// pages, Web Store, strict CSP),
// fall back to the classic side panel. Nothing here starts recording/capture:
// that only happens from buttons the user clicks inside the panel.

async function openSidePanel(tab: chrome.tabs.Tab) {
  try {
    if (tab.windowId !== undefined) await chrome.sidePanel.open({ windowId: tab.windowId });
  } catch (e) { console.error('MeetMind: could not open side panel', e); }
}

chrome.runtime.onInstalled.addListener(() => {
  // The action click is handled below, so the panel must not auto-open.
  chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(console.error);
});

chrome.action.onClicked.addListener(async (tab) => {
  const url = tab.url ?? '';
  if (tab.id !== undefined && /^https?:\/\//i.test(url)) {
    try {
      // Injects (or toggles) the floating overlay. activeTab grant from this click
      // is what allows tab capture / screenshots from inside the panel afterwards.
      await chrome.scripting.executeScript({ target: { tabId: tab.id }, files: ['overlay.js'] });
      return;
    } catch (e) {
      console.warn('MeetMind: overlay blocked on this page, using side panel', e);
    }
  }
  await openSidePanel(tab);
});

// Overlay asks for the side panel (its own button, or the page blocked the iframe).
chrome.runtime.onMessage.addListener((msg, sender) => {
  if (msg?.type === 'mm-open-sidepanel' && sender.tab) void openSidePanel(sender.tab);
});
