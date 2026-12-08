const capturedFrameByTab = new Map();
const inFlightTabs = new Set();

function setBadge(tabId, text, color) {
  chrome.action.setBadgeText({ tabId, text }).catch(() => {});
  if (color) {
    chrome.action.setBadgeBackgroundColor({ tabId, color }).catch(() => {});
  }
}

function flashBadge(tabId, text, color, restoreText = "", restoreColor = "#1a73e8") {
  setBadge(tabId, text, color);
  setTimeout(() => {
    setBadge(tabId, restoreText, restoreColor);
  }, 2500);
}

function sendToFrame(tabId, frameId, message) {
  return new Promise((resolve) => {
    chrome.tabs.sendMessage(tabId, message, { frameId }, (res) => {
      if (chrome.runtime.lastError) {
        resolve(null);
        return;
      }
      resolve(res || null);
    });
  });
}

function downloadDataUrl(url, filename) {
  return new Promise((resolve) => {
    chrome.downloads.download({ url, filename, saveAs: true }, (downloadId) => {
      if (chrome.runtime.lastError || !downloadId) {
        resolve(false);
        return;
      }
      resolve(true);
    });
  });
}

async function getCandidateFrameIds(tabId) {
  const ordered = [];
  const seen = new Set();
  const push = (id) => {
    if (typeof id === "number" && !seen.has(id)) {
      seen.add(id);
      ordered.push(id);
    }
  };

  if (capturedFrameByTab.has(tabId)) {
    push(capturedFrameByTab.get(tabId));
  }

  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    for (const frame of frames || []) {
      if (!frame.url || /^(https?|blob|about):/i.test(frame.url)) {
        push(frame.frameId);
      }
    }
  } catch (_) {}

  push(0);
  return ordered;
}

async function downloadPdfForTab(tabId) {
  if (!tabId || inFlightTabs.has(tabId)) return false;
  inFlightTabs.add(tabId);

  try {
    const frameIds = await getCandidateFrameIds(tabId);
    for (const frameId of frameIds) {
      const res = await sendToFrame(tabId, frameId, { type: "REQUEST_PDF" });
      const payload = res?.payload;
      if (!payload) continue;

      if (payload.downloadedDirectly) {
        flashBadge(tabId, "OK", "#188038", "PDF", "#1a73e8");
        return true;
      }

      if (payload.dataUrl) {
        const ok = await downloadDataUrl(
          payload.dataUrl,
          payload.filename || "document.pdf"
        );
        if (ok) {
          flashBadge(tabId, "OK", "#188038", "PDF", "#1a73e8");
          return true;
        }
      }
    }

    flashBadge(tabId, "0", "#d93025");
    return false;
  } finally {
    inFlightTabs.delete(tabId);
  }
}

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  const tabId = sender.tab?.id;

  if (msg?.type === "PDF_CAPTURED_NOTIFY" && tabId != null) {
    capturedFrameByTab.set(tabId, sender.frameId ?? 0);
    setBadge(tabId, "PDF", "#1a73e8");
    if (msg.filename) {
      chrome.action
        .setTitle({ tabId, title: `Download: ${msg.filename}` })
        .catch(() => {});
    }
    sendToFrame(tabId, 0, {
      type: "SHOW_PDF_POPUP",
      filename: msg.filename || "document.pdf",
      size: msg.size || 0
    });
    return false;
  }

  if (msg?.type === "TRIGGER_PDF_DOWNLOAD" && tabId != null) {
    downloadPdfForTab(tabId).then((ok) => sendResponse({ ok }));
    return true;
  }

  return false;
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    capturedFrameByTab.delete(tabId);
    setBadge(tabId, "");
    chrome.action.setTitle({ tabId, title: "Download captured PDF" }).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  capturedFrameByTab.delete(tabId);
});

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id || !tab.url || !/^https?:/i.test(tab.url)) {
    if (tab?.id) flashBadge(tab.id, "--", "#5f6368");
    return;
  }

  await downloadPdfForTab(tab.id);
});
