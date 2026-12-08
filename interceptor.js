(() => {
  if (window.__pdfInterceptorInstalled) return;
  window.__pdfInterceptorInstalled = true;

  const origFetch = window.fetch;
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  const origXhrSend = XMLHttpRequest.prototype.send;
  const origCreateObjectURL = URL.createObjectURL;

  const MIME_PDF = "application/pdf";
  const MIME_PPT = "application/vnd.ms-powerpoint";
  const MIME_PPTX =
    "application/vnd.openxmlformats-officedocument.presentationml.presentation";
  const NON_DOC_EXT_RE =
    /\.(mp4|webm|ogg|mp3|wav|m4a|png|jpe?g|gif|webp|svg|ico|css|js|mjs|json|html?|txt|xml|woff2?|ttf|eot|wasm)(\?|#|$)/i;
  const VIEWER_SELECTOR =
    "pdf-viewer, ng2-pdf-viewer, ngx-extended-pdf-viewer, .pdfViewer, .react-pdf__Document, [data-page-number], embed, object, iframe";

  let captured = null;
  let activeSourceUrl = "";
  let hasActiveDoc = false;
  let docCameFromEmbedded = false;
  let navResetPerfTime = 0;
  let clearCheckTimer = null;

  const candidates = new Map();
  const knownDocBlobs = new Map();
  const trackedEmbeddedNodes = new Set();
  const trackedViewerNodes = new Set();

  function toUint8(bufferOrView) {
    if (!bufferOrView) return null;
    return bufferOrView instanceof Uint8Array
      ? bufferOrView
      : new Uint8Array(bufferOrView);
  }

  function hasMagicHead(bufferOrView) {
    const view = toUint8(bufferOrView);
    if (!view || view.byteLength < 5) return false;

    const pdfLimit = Math.min(view.byteLength - 4, 64);
    for (let i = 0; i < pdfLimit; i++) {
      if (
        view[i] === 0x25 &&
        view[i + 1] === 0x50 &&
        view[i + 2] === 0x44 &&
        view[i + 3] === 0x46 &&
        view[i + 4] === 0x2d
      ) {
        return "PDF";
      }
    }

    if (
      view[0] === 0x50 &&
      view[1] === 0x4b &&
      view[2] === 0x03 &&
      view[3] === 0x04
    ) {
      return "ZIP";
    }

    if (
      view.byteLength >= 8 &&
      view[0] === 0xd0 &&
      view[1] === 0xcf &&
      view[2] === 0x11 &&
      view[3] === 0xe0 &&
      view[4] === 0xa1 &&
      view[5] === 0xb1 &&
      view[6] === 0x1a &&
      view[7] === 0xe1
    ) {
      return "OLE2";
    }

    return false;
  }

  function containsSequence(view, pattern) {
    if (!view || view.byteLength < pattern.length) return false;
    let pos = 0;
    const first = pattern[0];
    while ((pos = view.indexOf(first, pos)) !== -1) {
      if (pos + pattern.length > view.byteLength) return false;
      let match = true;
      for (let j = 1; j < pattern.length; j++) {
        if (view[pos + j] !== pattern[j]) {
          match = false;
          break;
        }
      }
      if (match) return true;
      pos += 1;
    }
    return false;
  }

  function containsAscii(view, str) {
    const pattern = [];
    for (let i = 0; i < str.length; i++) pattern.push(str.charCodeAt(i));
    return containsSequence(view, pattern);
  }

  function containsUtf16Le(view, str) {
    const pattern = [];
    for (let i = 0; i < str.length; i++) {
      pattern.push(str.charCodeAt(i) & 0xff, (str.charCodeAt(i) >> 8) & 0xff);
    }
    return containsSequence(view, pattern);
  }

  function inferDocInfoFromMetadata(contentType, contentDisposition, url) {
    const ct = (contentType || "").toLowerCase();
    const cd = (contentDisposition || "").toLowerCase();
    const u = (url || "").toLowerCase().split("#")[0].split("?")[0];

    if (ct.includes("presentationml") || cd.includes(".pptx") || u.endsWith(".pptx")) {
      return { kind: "PPTX", ext: ".pptx", mime: MIME_PPTX };
    }
    if (
      ct.includes("ms-powerpoint") ||
      ct.includes("powerpoint") ||
      cd.includes(".ppt") ||
      u.endsWith(".ppt")
    ) {
      return { kind: "PPT", ext: ".ppt", mime: MIME_PPT };
    }
    if (ct.includes("pdf") || cd.includes(".pdf") || u.endsWith(".pdf")) {
      return { kind: "PDF", ext: ".pdf", mime: MIME_PDF };
    }
    return null;
  }

  function detectDocumentType(bufferOrView, contentType, contentDisposition, url) {
    const view = toUint8(bufferOrView);
    const magic = hasMagicHead(view);
    if (!magic) return null;

    if (magic === "PDF") {
      return { kind: "PDF", ext: ".pdf", mime: MIME_PDF };
    }

    const metaHint = inferDocInfoFromMetadata(contentType, contentDisposition, url);

    if (magic === "ZIP") {
      if (metaHint?.kind === "PPTX" || containsAscii(view, "ppt/")) {
        return { kind: "PPTX", ext: ".pptx", mime: MIME_PPTX };
      }
      return null;
    }

    if (magic === "OLE2") {
      if (
        metaHint?.kind === "PPT" ||
        containsUtf16Le(view, "PowerPoint") ||
        containsAscii(view, "PowerPoint")
      ) {
        return { kind: "PPT", ext: ".ppt", mime: MIME_PPT };
      }
      return null;
    }

    return null;
  }

  function parseContentDisposition(headerValue) {
    if (!headerValue) return "";
    const utf8Match = headerValue.match(/filename\*\s*=\s*(?:UTF-8''|utf-8'')([^;\r\n]+)/i);
    if (utf8Match?.[1]) {
      try {
        return decodeURIComponent(utf8Match[1].trim().replace(/^["']|["']$/g, ""));
      } catch (_) {}
    }
    const plainMatch = headerValue.match(/filename\s*=\s*"([^"]+)"|filename\s*=\s*([^;\r\n]+)/i);
    const raw = plainMatch?.[1] || plainMatch?.[2] || "";
    return raw.trim().replace(/^["']|["']$/g, "");
  }

  function extractNameFromUrl(rawUrl) {
    if (!rawUrl || rawUrl.startsWith("blob:") || rawUrl.startsWith("data:")) return "";
    const clean = rawUrl.split("#")[0].split("?")[0];
    const segment = clean.split("/").filter(Boolean).pop() || "";
    try {
      return decodeURIComponent(segment);
    } catch (_) {
      return segment;
    }
  }

  function sanitizeFilename(rawName, fallbackTitle, expectedExt) {
    const ext = expectedExt || ".pdf";
    let base = (rawName || "").trim();
    if (!base) base = (fallbackTitle || "").trim();
    if (!base) base = "document";

    base = base
      .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_")
      .replace(/\s+/g, " ")
      .replace(/^[.\s]+|[.\s]+$/g, "");

    if (!base || base === "." || base === "..") base = "document";

    const knownExtMatch = base.match(/\.(pdf|pptx|ppt)$/i);
    const stem = knownExtMatch ? base.slice(0, -knownExtMatch[0].length) : base;
    const clippedStem = stem.slice(0, 180).replace(/[.\s]+$/g, "") || "document";
    return `${clippedStem}${ext}`;
  }

  function pickFilename(contentDisposition, url, expectedExt) {
    const fromHeader = parseContentDisposition(contentDisposition);
    const fromUrl = extractNameFromUrl(url);
    const titleFallback =
      document.title && !/^https?:\/\//i.test(document.title) ? document.title : "document";
    return sanitizeFilename(fromHeader || fromUrl, titleFallback, expectedExt);
  }

  function rememberDocBlob(blobUrl, entry) {
    if (!blobUrl || !blobUrl.startsWith("blob:") || !entry) return;
    knownDocBlobs.delete(blobUrl);
    knownDocBlobs.set(blobUrl, entry);
    if (knownDocBlobs.size > 10) {
      const oldestKey = knownDocBlobs.keys().next().value;
      if (oldestKey) knownDocBlobs.delete(oldestKey);
    }
  }

  function collectInlineViewerNodes() {
    const found = [];
    try {
      for (const el of document.querySelectorAll(VIEWER_SELECTOR)) {
        if (el.id === "__pdf_session_dl_host") continue;
        if (el.tagName === "IFRAME" || el.tagName === "EMBED" || el.tagName === "OBJECT") {
          const src = el.getAttribute("src") || el.getAttribute("data") || "";
          const elType = (el.getAttribute("type") || "").toLowerCase();
          if (
            inspectEmbeddedSrc(src, el) ||
            src.startsWith("blob:") ||
            elType.includes("pdf") ||
            /\.(pdf|pptx?)(\?|#|$)/i.test(src)
          ) {
            found.push(el);
          }
        } else {
          found.push(el);
        }
      }

      for (const canvas of document.querySelectorAll("canvas")) {
        if (canvas.width >= 180 && canvas.height >= 180) {
          found.push(canvas);
          continue;
        }
        const rect = canvas.getBoundingClientRect();
        if (rect.width >= 180 && rect.height >= 180) {
          found.push(canvas);
        }
      }
    } catch (_) {}
    return found;
  }

  function captureViewerSnapshot() {
    if (window !== window.top || !hasActiveDoc) return;
    for (const node of collectInlineViewerNodes()) {
      trackedViewerNodes.add(node);
    }
  }

  function notifyCaptured(filename, size, docType) {
    hasActiveDoc = true;
    captureViewerSnapshot();
    window.postMessage(
      {
        type: "DOC_CAPTURED_NOTIFY",
        filename,
        size: size || 0,
        docType: docType || "PDF"
      },
      "*"
    );
  }

  function clearCapturedDoc() {
    navResetPerfTime = performance.now();
    if (clearCheckTimer) {
      clearTimeout(clearCheckTimer);
      clearCheckTimer = null;
    }
    const hadState =
      hasActiveDoc ||
      Boolean(captured) ||
      Boolean(activeSourceUrl) ||
      candidates.size > 0 ||
      trackedEmbeddedNodes.size > 0 ||
      trackedViewerNodes.size > 0;

    hasActiveDoc = false;
    docCameFromEmbedded = false;
    captured = null;
    activeSourceUrl = "";
    candidates.clear();
    trackedEmbeddedNodes.clear();
    trackedViewerNodes.clear();

    if (hadState) {
      window.postMessage({ type: "DOC_CLEARED_NOTIFY" }, "*");
    }
  }

  function storeCapturedDoc(buffer, filename, url, docInfo, fromEmbedded = false) {
    if (!buffer || buffer.byteLength < 5 || !docInfo) return;
    const ownedCopy = buffer.slice(0);
    const cleanName = sanitizeFilename(
      filename,
      document.title || "document",
      docInfo.ext
    );
    if (!fromEmbedded) docCameFromEmbedded = false;
    activeSourceUrl = url || activeSourceUrl;
    captured = {
      buffer: ownedCopy,
      filename: cleanName,
      url: url || "",
      mime: docInfo.mime,
      kind: docInfo.kind,
      size: ownedCopy.byteLength,
      capturedAt: Date.now()
    };
    if (url && url.startsWith("blob:")) {
      rememberDocBlob(url, captured);
    }
    notifyCaptured(captured.filename, captured.size, captured.kind);
  }

  function recordCandidate(
    url,
    headers,
    contentType,
    contentDisposition,
    fallbackHint,
    fromEmbedded = false
  ) {
    if (!url || typeof url !== "string" || url.startsWith("data:")) return;

    const cleanHeaders = {};
    if (headers && typeof headers === "object") {
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() !== "range" && v != null) {
          cleanHeaders[k] = String(v);
        }
      }
    }

    // Re-insert so the most recently seen URL is always last (highest priority).
    candidates.delete(url);
    candidates.set(url, {
      headers: cleanHeaders,
      contentType: contentType || "",
      contentDisposition: contentDisposition || "",
      fallbackHint: fallbackHint || null
    });

    const isSwitch = activeSourceUrl !== url || !hasActiveDoc;
    if (isSwitch) {
      activeSourceUrl = url;
      docCameFromEmbedded = Boolean(fromEmbedded);
      if (captured?.url !== url) {
        captured = null;
      }
      const hint =
        inferDocInfoFromMetadata(contentType, contentDisposition, url) ||
        fallbackHint ||
        { kind: "PDF", ext: ".pdf", mime: MIME_PDF };
      notifyCaptured(pickFilename(contentDisposition, url, hint.ext), 0, hint.kind);
    }
  }

  function headersToObject(headersInit) {
    const out = {};
    if (!headersInit) return out;
    try {
      if (headersInit instanceof Headers) {
        headersInit.forEach((v, k) => {
          out[k] = v;
        });
      } else if (Array.isArray(headersInit)) {
        for (const [k, v] of headersInit) out[k] = v;
      } else if (typeof headersInit === "object") {
        Object.assign(out, headersInit);
      }
    } catch (_) {}
    return out;
  }

  function isExcludedContentType(ct) {
    return (
      ct.startsWith("application/json") ||
      ct.startsWith("text/") ||
      ct.startsWith("image/") ||
      ct.startsWith("font/") ||
      ct.startsWith("audio/") ||
      ct.startsWith("video/") ||
      ct.includes("javascript") ||
      ct.includes("xml") ||
      ct.includes("svg")
    );
  }

  function shouldInspectBodyMetadata(url, contentType, contentDisposition) {
    const ct = (contentType || "").toLowerCase();
    const cd = (contentDisposition || "").toLowerCase();
    const u = (url || "").toLowerCase();

    if (isExcludedContentType(ct)) return false;

    const hasExplicitDocCt =
      ct.includes("pdf") ||
      ct.includes("powerpoint") ||
      ct.includes("presentationml");

    if (!hasExplicitDocCt && NON_DOC_EXT_RE.test(u)) {
      return false;
    }

    return (
      hasExplicitDocCt ||
      ct.includes("octet-stream") ||
      ct.includes("zip") ||
      !ct ||
      /\.(pdf|pptx?)(\b|["';]|$)/i.test(cd) ||
      /\.(pdf|pptx?)(\?|#|$)/i.test(u) ||
      u.includes("exams-media-content")
    );
  }

  function looksLikePartialDocMetadata(url, contentType, contentDisposition) {
    const ct = (contentType || "").toLowerCase();
    const cd = (contentDisposition || "").toLowerCase();
    const u = (url || "").toLowerCase();

    if (isExcludedContentType(ct)) return false;

    const hasExplicitDocCt =
      ct.includes("pdf") ||
      ct.includes("powerpoint") ||
      ct.includes("presentationml");

    if (!hasExplicitDocCt && NON_DOC_EXT_RE.test(u)) {
      return false;
    }

    return (
      hasExplicitDocCt ||
      /\.(pdf|pptx?)(\b|["';]|$)/i.test(cd) ||
      /\.(pdf|pptx?)(\?|#|$)/i.test(u) ||
      (u.includes("exams-media-content") && (!ct || ct.includes("octet-stream")))
    );
  }

  function parseXhrHeaders(xhr) {
    const out = {};
    try {
      const raw = xhr.getAllResponseHeaders() || "";
      for (const line of raw.split(/\r?\n/)) {
        const idx = line.indexOf(":");
        if (idx > 0) {
          const key = line.slice(0, idx).trim().toLowerCase();
          const val = line.slice(idx + 1).trim();
          out[key] = val;
        }
      }
    } catch (_) {}
    return out;
  }

  window.fetch = async function (...args) {
    const reqUrl =
      typeof args[0] === "string"
        ? args[0]
        : args[0] instanceof URL
          ? args[0].href
          : args[0]?.url || "";
    const reqHeaders = headersToObject(
      args[1]?.headers || (args[0] instanceof Request ? args[0].headers : null)
    );

    const response = await origFetch.apply(this, args);
    try {
      const ct = response.headers.get("content-type") || "";
      const cd = response.headers.get("content-disposition") || "";
      const effectiveUrl = response.url || reqUrl;
      const contentRange = response.headers.get("content-range") || "";
      const isPartial = response.status === 206 || Boolean(contentRange);

      if (isPartial) {
        if (/^bytes\s+0-/i.test(contentRange)) {
          if (shouldInspectBodyMetadata(effectiveUrl, ct, cd)) {
            const clone = response.clone();
            clone
              .arrayBuffer()
              .then((buf) => {
                const magic = hasMagicHead(buf);
                if (magic === "PDF") {
                  recordCandidate(effectiveUrl, reqHeaders, ct, cd, {
                    kind: "PDF",
                    ext: ".pdf",
                    mime: MIME_PDF
                  });
                } else if (magic === "ZIP" || magic === "OLE2") {
                  const docInfo = detectDocumentType(buf, ct, cd, effectiveUrl);
                  if (docInfo) {
                    recordCandidate(effectiveUrl, reqHeaders, ct, cd, docInfo);
                  }
                }
              })
              .catch(() => {});
          }
        } else if (looksLikePartialDocMetadata(effectiveUrl, ct, cd)) {
          recordCandidate(effectiveUrl, reqHeaders, ct, cd);
        }
        return response;
      }

      if (response.ok && shouldInspectBodyMetadata(effectiveUrl, ct, cd)) {
        const clone = response.clone();
        clone
          .arrayBuffer()
          .then((buf) => {
            const docInfo = detectDocumentType(buf, ct, cd, effectiveUrl);
            if (docInfo) {
              storeCapturedDoc(
                buf,
                pickFilename(cd, effectiveUrl, docInfo.ext),
                effectiveUrl,
                docInfo
              );
            }
          })
          .catch(() => {});
      }
    } catch (_) {}
    return response;
  };

  XMLHttpRequest.prototype.open = function (method, url, ...rest) {
    this.__pdfMeta = {
      method: method || "GET",
      url: typeof url === "string" ? url : String(url || ""),
      headers: {}
    };
    return origXhrOpen.call(this, method, url, ...rest);
  };

  XMLHttpRequest.prototype.setRequestHeader = function (name, value) {
    if (this.__pdfMeta && typeof name === "string" && name.toLowerCase() !== "range") {
      this.__pdfMeta.headers[name] = String(value);
    }
    return origXhrSetHeader.call(this, name, value);
  };

  XMLHttpRequest.prototype.send = function (...args) {
    if (!this.__pdfLoadHooked) {
      this.__pdfLoadHooked = true;
      this.addEventListener("load", () => {
        try {
          const url = this.responseURL || this.__pdfMeta?.url || "";
          const hdrs = parseXhrHeaders(this);
          const ct = hdrs["content-type"] || "";
          const cd = hdrs["content-disposition"] || "";
          const contentRange = hdrs["content-range"] || "";
          const isPartial = this.status === 206 || Boolean(contentRange);

          if (isPartial) {
            if (
              /^bytes\s+0-/i.test(contentRange) &&
              this.responseType === "arraybuffer" &&
              this.response instanceof ArrayBuffer
            ) {
              const magic = hasMagicHead(this.response);
              if (magic === "PDF") {
                recordCandidate(url, this.__pdfMeta?.headers, ct, cd, {
                  kind: "PDF",
                  ext: ".pdf",
                  mime: MIME_PDF
                });
              } else if (magic === "ZIP" || magic === "OLE2") {
                const docInfo = detectDocumentType(this.response, ct, cd, url);
                if (docInfo) {
                  recordCandidate(url, this.__pdfMeta?.headers, ct, cd, docInfo);
                }
              }
            } else if (looksLikePartialDocMetadata(url, ct, cd)) {
              recordCandidate(url, this.__pdfMeta?.headers, ct, cd);
            }
            return;
          }

          if (this.status !== 200 && this.status !== 0) return;

          if (this.responseType === "arraybuffer" && this.response instanceof ArrayBuffer) {
            const docInfo = detectDocumentType(this.response, ct, cd, url);
            if (docInfo) {
              storeCapturedDoc(
                this.response,
                pickFilename(cd, url, docInfo.ext),
                url,
                docInfo
              );
            }
          } else if (this.responseType === "blob" && this.response instanceof Blob) {
            const blob = this.response;
            if (!shouldInspectBodyMetadata(url, blob.type || ct, cd)) return;
            blob
              .slice(0, 64)
              .arrayBuffer()
              .then((head) => (hasMagicHead(head) ? blob.arrayBuffer() : null))
              .then((buf) => {
                if (!buf) return;
                const docInfo = detectDocumentType(buf, blob.type || ct, cd, url);
                if (docInfo) {
                  storeCapturedDoc(
                    buf,
                    pickFilename(cd, url, docInfo.ext),
                    url,
                    docInfo
                  );
                }
              })
              .catch(() => {});
          } else if (
            (this.responseType === "" || this.responseType === "text") &&
            !isExcludedContentType(ct.toLowerCase()) &&
            typeof this.responseText === "string" &&
            this.responseText.slice(0, 64).includes("%PDF-")
          ) {
            recordCandidate(url, this.__pdfMeta?.headers, ct, cd);
          }
        } catch (_) {}
      });
    }
    return origXhrSend.apply(this, args);
  };

  URL.createObjectURL = function (obj) {
    const blobUrl = origCreateObjectURL.call(this, obj);
    try {
      if (obj instanceof Blob && obj.size >= 5) {
        if (shouldInspectBodyMetadata("", obj.type, "")) {
          obj
            .slice(0, 64)
            .arrayBuffer()
            .then((head) => (hasMagicHead(head) ? obj.arrayBuffer() : null))
            .then((buf) => {
              if (!buf) return;
              const docInfo = detectDocumentType(buf, obj.type, "", "");
              if (docInfo) {
                storeCapturedDoc(
                  buf,
                  pickFilename("", "", docInfo.ext),
                  blobUrl,
                  docInfo
                );
              }
            })
            .catch(() => {});
        }
      }
    } catch (_) {}
    return blobUrl;
  };

  function inspectEmbeddedSrc(rawSrc, el = null) {
    if (!rawSrc || typeof rawSrc !== "string" || rawSrc.startsWith("data:")) return null;

    if (el) {
      const elType = (el.getAttribute?.("type") || "").toLowerCase();
      if (elType && isExcludedContentType(elType)) {
        return null;
      }
    }

    if (rawSrc.startsWith("blob:")) {
      const entry = knownDocBlobs.get(rawSrc);
      return entry ? { url: rawSrc, blobEntry: entry } : null;
    }

    try {
      const parsed = new URL(rawSrc, location.href);
      const host = parsed.hostname.toLowerCase();

      if (host.includes("view.officeapps.live.com")) {
        const inner = parsed.searchParams.get("src") || parsed.searchParams.get("url");
        if (inner) {
          const hint = inferDocInfoFromMetadata("", "", inner) || {
            kind: "PPTX",
            ext: ".pptx",
            mime: MIME_PPTX
          };
          return { url: inner, hint };
        }
      }

      if (
        host.includes("docs.google.com") &&
        (parsed.pathname.includes("viewer") || parsed.pathname.includes("gview"))
      ) {
        const inner = parsed.searchParams.get("src") || parsed.searchParams.get("url");
        if (inner) {
          const hint = inferDocInfoFromMetadata("", "", inner);
          if (hint || inner.includes("exams-media-content")) {
            return { url: inner, hint };
          }
        }
      }

      const hint = inferDocInfoFromMetadata("", "", parsed.href);
      if (hint) {
        return { url: parsed.href, hint };
      }

      if (
        parsed.href.includes("exams-media-content") &&
        !NON_DOC_EXT_RE.test(parsed.href)
      ) {
        return { url: parsed.href, hint: null };
      }
    } catch (_) {}
    return null;
  }

  function scanElementForDoc(node) {
    if (!node || node.nodeType !== 1) return;
    const elements = [];
    if (node.matches?.("iframe[src], embed[src], object[data]")) {
      elements.push(node);
    }
    if (node.querySelectorAll) {
      for (const child of node.querySelectorAll("iframe[src], embed[src], object[data]")) {
        elements.push(child);
      }
    }
    for (const el of elements) {
      const rawSrc = el.getAttribute("src") || el.getAttribute("data") || "";
      const found = inspectEmbeddedSrc(rawSrc, el);
      if (!found?.url) continue;

      trackedEmbeddedNodes.add(el);
      if (found.blobEntry) {
        docCameFromEmbedded = true;
        storeCapturedDoc(
          found.blobEntry.buffer,
          found.blobEntry.filename,
          found.url,
          {
            kind: found.blobEntry.kind,
            ext: found.blobEntry.kind === "PPTX" ? ".pptx" : found.blobEntry.kind === "PPT" ? ".ppt" : ".pdf",
            mime: found.blobEntry.mime
          },
          true
        );
      } else {
        recordCandidate(found.url, {}, "", "", found.hint, true);
      }
    }
  }

  function nodeContainsIframe(node) {
    if (!node || node.nodeType !== 1) return false;
    if (node.tagName === "IFRAME") return true;
    return Boolean(node.querySelector?.("iframe"));
  }

  function scheduleClearCheck(delayMs = 150) {
    if (clearCheckTimer) clearTimeout(clearCheckTimer);
    clearCheckTimer = setTimeout(() => {
      clearCheckTimer = null;
      if (window !== window.top) return;

      for (const el of Array.from(trackedEmbeddedNodes)) {
        const rawSrc = el.isConnected ? el.getAttribute("src") || el.getAttribute("data") || "" : "";
        if (!el.isConnected || !inspectEmbeddedSrc(rawSrc, el)) {
          trackedEmbeddedNodes.delete(el);
        }
      }

      if (docCameFromEmbedded) {
        if (trackedEmbeddedNodes.size === 0) {
          scanElementForDoc(document.documentElement);
          if (trackedEmbeddedNodes.size === 0) {
            clearCapturedDoc();
          }
        }
        return;
      }

      if (hasActiveDoc && trackedViewerNodes.size > 0) {
        const anyTrackedAlive = Array.from(trackedViewerNodes).some((n) => n.isConnected);
        if (!anyTrackedAlive && collectInlineViewerNodes().length === 0) {
          clearCapturedDoc();
        }
      }
    }, delayMs);
  }

  function installDomObserver() {
    const root = document.documentElement || document;
    const observer = new MutationObserver((mutations) => {
      let sawRemoval = false;
      let sawIframeRemoval = false;
      let sawEmbeddedMutation = false;

      for (const m of mutations) {
        if (m.type === "attributes") {
          scanElementForDoc(m.target);
          if (trackedEmbeddedNodes.has(m.target)) {
            sawEmbeddedMutation = true;
          }
        } else if (m.type === "childList") {
          for (const added of m.addedNodes) {
            scanElementForDoc(added);
          }
          if (hasActiveDoc && window === window.top) {
            captureViewerSnapshot();
          }
          if (m.removedNodes.length > 0) {
            sawRemoval = true;
            for (const removed of m.removedNodes) {
              if (nodeContainsIframe(removed)) {
                sawIframeRemoval = true;
                break;
              }
            }
          }
        }
      }

      if (window === window.top) {
        if (sawIframeRemoval) {
          window.postMessage({ type: "VERIFY_ACTIVE_DOC" }, "*");
        }
        if ((sawRemoval || sawEmbeddedMutation) && (hasActiveDoc || trackedEmbeddedNodes.size > 0)) {
          scheduleClearCheck(150);
        }
      }
    });

    observer.observe(root, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ["src", "data"]
    });
  }

  function installSpaRouteHooks() {
    if (window !== window.top) return;

    let lastHref = location.href;

    const inspectRouteChange = (isReplace) => {
      const nextHref = location.href;
      if (nextHref === lastHref) return;

      let prevUrl;
      let nextUrl;
      try {
        prevUrl = new URL(lastHref);
        nextUrl = new URL(nextHref);
      } catch (_) {
        lastHref = nextHref;
        clearCapturedDoc();
        return;
      }

      const pathChanged =
        prevUrl.origin !== nextUrl.origin || prevUrl.pathname !== nextUrl.pathname;
      const searchChanged = prevUrl.search !== nextUrl.search;
      const hashRouteChanged =
        prevUrl.hash !== nextUrl.hash &&
        (prevUrl.hash.startsWith("#/") ||
          prevUrl.hash.startsWith("#!/") ||
          nextUrl.hash.startsWith("#/") ||
          nextUrl.hash.startsWith("#!/"));

      lastHref = nextHref;

      if (pathChanged || hashRouteChanged || (!isReplace && searchChanged)) {
        clearCapturedDoc();
      } else if (isReplace && searchChanged && hasActiveDoc) {
        scheduleClearCheck(150);
      }
    };

    const origPushState = history.pushState;
    const origReplaceState = history.replaceState;

    history.pushState = function (...args) {
      const ret = origPushState.apply(this, args);
      inspectRouteChange(false);
      return ret;
    };

    history.replaceState = function (...args) {
      const ret = origReplaceState.apply(this, args);
      inspectRouteChange(true);
      return ret;
    };

    window.addEventListener("popstate", () => inspectRouteChange(false));
    window.addEventListener("hashchange", () => inspectRouteChange(false));
  }

  function collectFallbackUrls() {
    const ordered = [];
    const seen = new Set();
    const push = (url, meta = {}) => {
      if (!url || typeof url !== "string" || url.startsWith("data:") || seen.has(url)) return;
      seen.add(url);
      ordered.push({ url, meta });
    };

    // Most recently seen candidate first.
    const entries = Array.from(candidates.entries());
    for (let i = entries.length - 1; i >= 0; i--) {
      push(entries[i][0], entries[i][1]);
    }

    try {
      const domNodes = document.querySelectorAll("iframe[src], embed[src], object[data]");
      for (const el of domNodes) {
        const rawSrc = el.getAttribute("src") || el.getAttribute("data") || "";
        const found = inspectEmbeddedSrc(rawSrc, el);
        if (found?.url) push(found.url, { fallbackHint: found.hint });
      }
    } catch (_) {}

    try {
      const resources = performance.getEntriesByType("resource") || [];
      for (let i = resources.length - 1; i >= 0; i--) {
        const entry = resources[i];
        if (!entry || entry.startTime < navResetPerfTime) continue;
        const name = entry.name || "";
        if (/\.(pdf|pptx?)(\?|#|$)/i.test(name)) {
          push(name);
        } else if (
          /exams-media-content/i.test(name) &&
          !NON_DOC_EXT_RE.test(name) &&
          (entry.initiatorType === "iframe" ||
            entry.initiatorType === "embed" ||
            entry.initiatorType === "object" ||
            entry.initiatorType === "fetch" ||
            entry.initiatorType === "xmlhttprequest")
        ) {
          push(name);
        }
      }
    } catch (_) {}

    if (
      /\.(pdf|pptx?)(\?|#|$)/i.test(location.href) ||
      document.contentType === MIME_PDF
    ) {
      push(location.href);
    }

    return ordered;
  }

  async function tryFetchUrl(url, headers) {
    const attempts = [
      { credentials: "include", headers },
      { credentials: "omit" }
    ];
    for (const init of attempts) {
      try {
        const res = await origFetch(url, init);
        if (!res.ok || res.status === 206) continue;
        const ct = res.headers.get("content-type") || "";
        const cd = res.headers.get("content-disposition") || "";
        const buf = await res.arrayBuffer();
        const docInfo = detectDocumentType(buf, ct, cd, res.url || url);
        if (docInfo) {
          return { buf, ct, cd, finalUrl: res.url || url, docInfo };
        }
      } catch (_) {}
    }
    return null;
  }

  async function resolveDocPayload() {
    if (captured?.buffer && captured.buffer.byteLength >= 5) {
      return {
        buffer: captured.buffer.slice(0),
        filename: captured.filename,
        mime: captured.mime,
        docType: captured.kind
      };
    }

    // If a specific activeSourceUrl was detected (e.g. a newly switched PPT iframe),
    // try fetching it first; if CORS blocks page fetch, return directUrl rather than
    // falling back to an older PDF from earlier in the SPA session.
    if (activeSourceUrl) {
      const meta = candidates.get(activeSourceUrl) || {};
      const fetched = await tryFetchUrl(activeSourceUrl, meta.headers);
      if (fetched) {
        const name = pickFilename(fetched.cd, fetched.finalUrl, fetched.docInfo.ext);
        storeCapturedDoc(fetched.buf, name, fetched.finalUrl, fetched.docInfo);
        return {
          buffer: fetched.buf.slice(0),
          filename: name,
          mime: fetched.docInfo.mime,
          docType: fetched.docInfo.kind
        };
      }
      if (/^https?:/i.test(activeSourceUrl)) {
        const hint =
          inferDocInfoFromMetadata(
            meta.contentType,
            meta.contentDisposition,
            activeSourceUrl
          ) ||
          meta.fallbackHint ||
          { kind: "PPTX", ext: ".pptx", mime: MIME_PPTX };
        return {
          directUrl: activeSourceUrl,
          filename: pickFilename(meta.contentDisposition, activeSourceUrl, hint.ext),
          mime: hint.mime,
          docType: hint.kind
        };
      }
    }

    const fallbackList = collectFallbackUrls();

    // Fallback 1: Fetch candidate/resource/embedded viewer URLs from active page session.
    for (const { url, meta } of fallbackList) {
      const fetched = await tryFetchUrl(url, meta?.headers);
      if (fetched) {
        const name = pickFilename(fetched.cd, fetched.finalUrl, fetched.docInfo.ext);
        storeCapturedDoc(fetched.buf, name, fetched.finalUrl, fetched.docInfo);
        return {
          buffer: fetched.buf.slice(0),
          filename: name,
          mime: fetched.docInfo.mime,
          docType: fetched.docInfo.kind
        };
      }
    }

    // Fallback 2: PDF.js viewer instance (when pdf.worker.js fetched bytes directly).
    try {
      const app = window.PDFViewerApplication;
      if (app?.pdfDocument?.getData) {
        const data = await app.pdfDocument.getData();
        if (data && data.byteLength >= 5 && hasMagicHead(data) === "PDF") {
          const owned = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
          const name = pickFilename(
            app.contentDispositionFilename ? `filename="${app.contentDispositionFilename}"` : "",
            app.url || "",
            ".pdf"
          );
          const docInfo = { kind: "PDF", ext: ".pdf", mime: MIME_PDF };
          storeCapturedDoc(owned, name, app.url || "", docInfo);
          return {
            buffer: owned.slice(0),
            filename: name,
            mime: MIME_PDF,
            docType: "PDF"
          };
        }
      }
    } catch (_) {}

    // Fallback 3: Cross-origin embedded viewer URL (e.g. Office Online src=) blocked by CORS in page fetch,
    // pass directUrl to background.js so chrome.downloads.download can download it.
    for (const { url, meta } of fallbackList) {
      if (!/^https?:/i.test(url)) continue;
      const hint =
        inferDocInfoFromMetadata(meta?.contentType, meta?.contentDisposition, url) ||
        meta?.fallbackHint;
      if (!hint) continue;
      return {
        directUrl: url,
        filename: pickFilename(meta?.contentDisposition, url, hint.ext),
        mime: hint.mime,
        docType: hint.kind
      };
    }

    return null;
  }

  installDomObserver();
  installSpaRouteHooks();

  window.addEventListener("load", () => {
    scanElementForDoc(document.documentElement);

    if (window === window.top) {
      if (document.contentType === MIME_PDF) {
        recordCandidate(
          location.href,
          {},
          MIME_PDF,
          "",
          { kind: "PDF", ext: ".pdf", mime: MIME_PDF }
        );
        return;
      }
      const selfEmbedded = inspectEmbeddedSrc(location.href);
      if (selfEmbedded?.url) {
        recordCandidate(selfEmbedded.url, {}, "", "", selfEmbedded.hint);
        return;
      }
    }

    if (captured || activeSourceUrl) return;
    try {
      const app = window.PDFViewerApplication;
      if (app?.pdfDocument) {
        const name = pickFilename(
          app.contentDispositionFilename ? `filename="${app.contentDispositionFilename}"` : "",
          app.url || "",
          ".pdf"
        );
        notifyCaptured(name, 0, "PDF");
      }
    } catch (_) {}
  });

  window.addEventListener("message", async (event) => {
    if (event.source !== window) return;

    if (event.data?.type === "PING_DOC_STATE") {
      window.postMessage(
        {
          type: "DOC_PING_RESULT",
          requestId: event.data.requestId,
          hasDoc: hasActiveDoc || Boolean(captured) || Boolean(activeSourceUrl)
        },
        "*"
      );
      return;
    }

    if (event.data?.type !== "GET_CAPTURED_PDF" && event.data?.type !== "GET_CAPTURED_DOC") {
      return;
    }

    const requestId = event.data.requestId;
    const payload = await resolveDocPayload().catch(() => null);
    window.postMessage(
      {
        type: "CAPTURED_DOC_RESULT",
        requestId,
        payload
      },
      "*"
    );
  });
})();
