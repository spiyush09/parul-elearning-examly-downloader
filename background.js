const capturedFrameByTab = new Map();
const docMetaByTab = new Map();
const inFlightTabs = new Set();

function getBadgeColor(docType) {
  return docType === "PPT" || docType === "PPTX" ? "#d24726" : "#1a73e8";
}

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

async function downloadDocForTab(tabId) {
  if (!tabId || inFlightTabs.has(tabId)) return false;
  inFlightTabs.add(tabId);

  try {
    const frameIds = await getCandidateFrameIds(tabId);
    for (const frameId of frameIds) {
      const res = await sendToFrame(tabId, frameId, { type: "REQUEST_DOC" });
      const payload = res?.payload;
      if (!payload) continue;

      const docType = payload.docType || docMetaByTab.get(tabId)?.docType || "PDF";
      const restoreColor = getBadgeColor(docType);

      if (payload.downloadedDirectly) {
        flashBadge(tabId, "OK", "#188038", docType, restoreColor);
        return true;
      }

      const downloadTarget = payload.dataUrl || payload.directUrl;
      if (downloadTarget) {
        const ok = await downloadDataUrl(
          downloadTarget,
          payload.filename || "document.pdf"
        );
        if (ok) {
          flashBadge(tabId, "OK", "#188038", docType, restoreColor);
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

  if (msg?.type === "DOC_CAPTURED_NOTIFY" && tabId != null) {
    const docType = msg.docType || "PDF";
    const badgeColor = getBadgeColor(docType);
    capturedFrameByTab.set(tabId, sender.frameId ?? 0);
    docMetaByTab.set(tabId, { docType, filename: msg.filename || "" });
    setBadge(tabId, docType, badgeColor);
    if (msg.filename) {
      chrome.action
        .setTitle({ tabId, title: `Download: ${msg.filename}` })
        .catch(() => {});
    }
    sendToFrame(tabId, 0, {
      type: "SHOW_DOC_POPUP",
      filename: msg.filename || "document.pdf",
      size: msg.size || 0,
      docType
    });
    return false;
  }

  if (msg?.type === "TRIGGER_DOC_DOWNLOAD" && tabId != null) {
    downloadDocForTab(tabId).then((ok) => sendResponse({ ok }));
    return true;
  }

  return false;
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading") {
    capturedFrameByTab.delete(tabId);
    docMetaByTab.delete(tabId);
    setBadge(tabId, "");
    chrome.action.setTitle({ tabId, title: "Download captured PDF/PPT" }).catch(() => {});
  }
});

chrome.tabs.onRemoved.addListener((tabId) => {
  capturedFrameByTab.delete(tabId);
  docMetaByTab.delete(tabId);
});

chrome.action.onClicked.addListener(async (tab) => {
  if (!tab?.id || !tab.url || !/^https?:/i.test(tab.url)) {
    if (tab?.id) flashBadge(tab.id, "--", "#5f6368");
    return;
  }

  await downloadDocForTab(tab.id);
});
