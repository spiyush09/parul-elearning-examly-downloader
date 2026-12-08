const MAX_MESSAGE_BYTES = 35 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15000;
const PING_TIMEOUT_MS = 600;
const POPUP_HOST_ID = "__pdf_session_dl_host";

let popupState = null;
let popupGeneration = 0;

function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "";
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function getAccentColor(docType) {
  return docType === "PPT" || docType === "PPTX" ? "#d24726" : "#2563eb";
}

function removeDocPopup() {
  popupGeneration += 1;
  const existing = document.getElementById(POPUP_HOST_ID);
  if (existing) existing.remove();
  popupState = null;
}

function renderDocPopup(filename, size, docType, gen = ++popupGeneration) {
  if (gen !== popupGeneration) return;

  const parent = document.body || document.documentElement;
  if (!parent) {
    document.addEventListener(
      "DOMContentLoaded",
      () => renderDocPopup(filename, size, docType, gen),
      { once: true }
    );
    return;
  }

  let host = document.getElementById(POPUP_HOST_ID);
  if (!host) {
    host = document.createElement("div");
    host.id = POPUP_HOST_ID;
    host.style.cssText =
      "all: initial; position: fixed; right: 20px; bottom: 20px; z-index: 2147483647;";

    const shadow = host.attachShadow({ mode: "closed" });
    const style = document.createElement("style");
    style.textContent = `
      .card {
        display: flex;
        align-items: center;
        gap: 10px;
        max-width: 340px;
        padding: 10px 12px;
        border-radius: 12px;
        background: #1f2937;
        color: #f9fafb;
        font-family: system-ui, -apple-system, Segoe UI, Roboto, sans-serif;
        font-size: 13px;
        box-shadow: 0 10px 28px rgba(0, 0, 0, 0.28);
        border: 1px solid rgba(255, 255, 255, 0.12);
      }
      .badge {
        flex-shrink: 0;
        padding: 3px 6px;
        border-radius: 6px;
        background: #2563eb;
        color: #fff;
        font-size: 11px;
        font-weight: 700;
        letter-spacing: 0.4px;
      }
      .meta {
        min-width: 0;
        flex: 1;
      }
      .name {
        font-weight: 600;
        white-space: nowrap;
        overflow: hidden;
        text-overflow: ellipsis;
      }
      .sub {
        font-size: 11px;
        color: #9ca3af;
        margin-top: 1px;
      }
      .btn {
        flex-shrink: 0;
        border: 0;
        border-radius: 8px;
        padding: 7px 12px;
        background: #2563eb;
        color: #fff;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        transition: filter 0.15s ease;
      }
      .btn:hover:not(:disabled) {
        filter: brightness(0.9);
      }
      .btn:disabled {
        opacity: 0.7;
        cursor: wait;
      }
      .close {
        flex-shrink: 0;
        border: 0;
        background: transparent;
        color: #9ca3af;
        font-size: 16px;
        line-height: 1;
        padding: 2px 4px;
        cursor: pointer;
        border-radius: 4px;
      }
      .close:hover {
        color: #fff;
        background: rgba(255, 255, 255, 0.1);
      }
    `;

    const card = document.createElement("div");
    card.className = "card";

    const badgeEl = document.createElement("span");
    badgeEl.className = "badge";
    badgeEl.textContent = "PDF";

    const meta = document.createElement("div");
    meta.className = "meta";

    const nameEl = document.createElement("div");
    nameEl.className = "name";

    const subEl = document.createElement("div");
    subEl.className = "sub";

    meta.append(nameEl, subEl);

    const downloadBtn = document.createElement("button");
    downloadBtn.type = "button";
    downloadBtn.className = "btn";
    downloadBtn.textContent = "Download";

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "close";
    closeBtn.title = "Dismiss";
    closeBtn.textContent = "\u00d7";

    closeBtn.addEventListener("click", () => {
      removeDocPopup();
    });

    downloadBtn.addEventListener("click", () => {
      if (downloadBtn.disabled) return;
      downloadBtn.disabled = true;
      downloadBtn.textContent = "Saving...";
      chrome.runtime.sendMessage({ type: "TRIGGER_DOC_DOWNLOAD" }, (res) => {
        const err = chrome.runtime.lastError;
        downloadBtn.disabled = false;
        if (!err && res?.ok) {
          downloadBtn.textContent = "Saved";
          setTimeout(() => {
            if (downloadBtn.isConnected) downloadBtn.textContent = "Download";
          }, 1800);
        } else {
          downloadBtn.textContent = "Download";
        }
      });
    });

    card.append(badgeEl, meta, downloadBtn, closeBtn);
    shadow.append(style, card);
    parent.appendChild(host);
    popupState = { badgeEl, nameEl, subEl, downloadBtn };
  }

  if (popupState) {
    const typeLabel = docType || "PDF";
    const accent = getAccentColor(typeLabel);
    const label = filename || "document.pdf";
    const sizeText = formatBytes(size);
    popupState.badgeEl.textContent = typeLabel;
    popupState.badgeEl.style.background = accent;
    popupState.downloadBtn.style.background = accent;
    popupState.nameEl.textContent = label;
    popupState.nameEl.title = label;
    popupState.subEl.textContent = sizeText ? `Ready \u2022 ${sizeText}` : "Ready to download";
  }
}

function bufferToDataUrl(buffer, mime) {
  return new Promise((resolve, reject) => {
    const blob = new Blob([buffer], { type: mime || "application/pdf" });
    const reader = new FileReader();
    reader.onloadend = () => {
      if (typeof reader.result === "string") {
        resolve(reader.result);
      } else {
        reject(new Error("Failed to encode document as Data URL"));
      }
    };
    reader.onerror = () => reject(reader.error || new Error("FileReader error"));
    reader.readAsDataURL(blob);
  });
}

function triggerDirectBlobDownload(buffer, filename, mime) {
  const blob = new Blob([buffer], { type: mime || "application/pdf" });
  const blobUrl = URL.createObjectURL(blob);
  const link = document.createElement("a");
  link.href = blobUrl;
  link.download = filename || "document.pdf";
  link.style.display = "none";
  (document.body || document.documentElement).appendChild(link);
  link.click();
  setTimeout(() => {
    link.remove();
    URL.revokeObjectURL(blobUrl);
  }, 5000);
}

window.addEventListener("message", (event) => {
  if (event.source !== window) return;

  if (event.data?.type === "DOC_CAPTURED_NOTIFY") {
    chrome.runtime.sendMessage(
      {
        type: "DOC_CAPTURED_NOTIFY",
        filename: event.data.filename,
        size: event.data.size,
        docType: event.data.docType || "PDF"
      },
      () => {
        void chrome.runtime.lastError;
      }
    );
    return;
  }

  if (event.data?.type === "DOC_CLEARED_NOTIFY") {
    removeDocPopup();
    chrome.runtime.sendMessage({ type: "DOC_CLEARED_NOTIFY" }, () => {
      void chrome.runtime.lastError;
    });
    return;
  }

  if (event.data?.type === "VERIFY_ACTIVE_DOC") {
    chrome.runtime.sendMessage({ type: "VERIFY_ACTIVE_DOC" }, () => {
      void chrome.runtime.lastError;
    });
  }
});

window.addEventListener("pagehide", () => {
  removeDocPopup();
  chrome.runtime.sendMessage({ type: "DOC_CLEARED_NOTIFY" }, () => {
    void chrome.runtime.lastError;
  });
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === "SHOW_DOC_POPUP") {
    renderDocPopup(msg.filename, msg.size, msg.docType);
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === "HIDE_DOC_POPUP") {
    removeDocPopup();
    sendResponse({ ok: true });
    return false;
  }

  if (msg?.type === "PING_DOC") {
    const requestId = `ping_${Date.now()}_${Math.random()}`;
    let settled = false;

    const cleanup = () => {
      clearTimeout(timeout);
      window.removeEventListener("message", onPong);
    };

    const timeout = setTimeout(() => {
      if (settled) return;
      settled = true;
      cleanup();
      sendResponse({ hasDoc: false });
    }, PING_TIMEOUT_MS);

    function onPong(event) {
      if (event.source !== window || event.data?.type !== "DOC_PING_RESULT") return;
      if (event.data.requestId !== requestId || settled) return;
      settled = true;
      cleanup();
      sendResponse({ hasDoc: Boolean(event.data.hasDoc) });
    }

    window.addEventListener("message", onPong);
    window.postMessage({ type: "PING_DOC_STATE", requestId }, "*");
    return true;
  }

  if (msg?.type !== "REQUEST_DOC") return false;

  const requestId = `${Date.now()}_${Math.random()}`;
  let settled = false;

  const cleanup = () => {
    clearTimeout(timeout);
    window.removeEventListener("message", onMessage);
  };

  const timeout = setTimeout(() => {
    if (settled) return;
    settled = true;
    cleanup();
    sendResponse({ payload: null });
  }, REQUEST_TIMEOUT_MS);

  async function onMessage(event) {
    if (event.source !== window || event.data?.type !== "CAPTURED_DOC_RESULT") return;
    if (event.data.requestId !== requestId || settled) return;
    settled = true;
    cleanup();

    const raw = event.data.payload;
    if (!raw?.buffer && !raw?.directUrl) {
      sendResponse({ payload: null });
      return;
    }

    const filename = raw.filename || "document.pdf";
    const mime = raw.mime || "application/pdf";
    const docType = raw.docType || "PDF";

    if (raw.directUrl && !raw.buffer) {
      sendResponse({
        payload: { directUrl: raw.directUrl, filename, size: 0, docType }
      });
      return;
    }

    const size = raw.buffer.byteLength || 0;

    try {
      if (size > MAX_MESSAGE_BYTES) {
        triggerDirectBlobDownload(raw.buffer, filename, mime);
        sendResponse({ payload: { downloadedDirectly: true, filename, size, docType } });
        return;
      }
      const dataUrl = await bufferToDataUrl(raw.buffer, mime);
      sendResponse({ payload: { dataUrl, filename, size, docType } });
    } catch (_) {
      try {
        triggerDirectBlobDownload(raw.buffer, filename, mime);
        sendResponse({ payload: { downloadedDirectly: true, filename, size, docType } });
      } catch (_) {
        sendResponse({ payload: null });
      }
    }
  }

  window.addEventListener("message", onMessage);
  window.postMessage({ type: "GET_CAPTURED_DOC", requestId }, "*");
  return true;
});
