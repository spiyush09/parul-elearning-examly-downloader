(() => {
  if (window.__pdfInterceptorInstalled) return;
  window.__pdfInterceptorInstalled = true;

  const origFetch = window.fetch;
  const origXhrOpen = XMLHttpRequest.prototype.open;
  const origXhrSetHeader = XMLHttpRequest.prototype.setRequestHeader;
  const origXhrSend = XMLHttpRequest.prototype.send;
  const origCreateObjectURL = URL.createObjectURL;

  let captured = null;
  const candidates = new Map();

  function isPdfMagic(bufferOrView) {
    if (!bufferOrView) return false;
    const view =
      bufferOrView instanceof Uint8Array
        ? bufferOrView
        : new Uint8Array(bufferOrView);
    if (view.byteLength < 5) return false;
    const limit = Math.min(view.byteLength - 4, 64);
    for (let i = 0; i < limit; i++) {
      if (
        view[i] === 0x25 &&
        view[i + 1] === 0x50 &&
        view[i + 2] === 0x44 &&
        view[i + 3] === 0x46 &&
        view[i + 4] === 0x2d
      ) {
        return true;
      }
    }
    return false;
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

  function sanitizePdfFilename(rawName, fallbackTitle) {
    let base = (rawName || "").trim();
    if (!base) base = (fallbackTitle || "").trim();
    if (!base) base = "document";

    base = base
      .replace(/[<>:"/\\|?*\x00-\x1f\x7f]/g, "_")
      .replace(/\s+/g, " ")
      .replace(/^[.\s]+|[.\s]+$/g, "");

    if (!base || base === "." || base === "..") base = "document";

    const hasPdfExt = /\.pdf$/i.test(base);
    const stem = hasPdfExt ? base.slice(0, -4) : base;
    const clippedStem = stem.slice(0, 180).replace(/[.\s]+$/g, "") || "document";
    return `${clippedStem}.pdf`;
  }

  function pickFilename(contentDisposition, url) {
    const fromHeader = parseContentDisposition(contentDisposition);
    const fromUrl = extractNameFromUrl(url);
    const titleFallback =
      document.title && !/^https?:\/\//i.test(document.title) ? document.title : "document";
    return sanitizePdfFilename(fromHeader || fromUrl, titleFallback);
  }

  function storeCapturedPdf(buffer, filename, url) {
    if (!buffer || buffer.byteLength < 5) return;
    const ownedCopy = buffer.slice(0);
    captured = {
      buffer: ownedCopy,
      filename: sanitizePdfFilename(filename, document.title || "document"),
      url: url || "",
      size: ownedCopy.byteLength,
      capturedAt: Date.now()
    };
    window.postMessage(
      {
        type: "PDF_CAPTURED_NOTIFY",
        filename: captured.filename,
        size: captured.size
      },
      "*"
    );
  }

  function recordCandidate(url, headers) {
    if (!url || typeof url !== "string" || url.startsWith("data:")) return;
    const isNew = !candidates.has(url);
    const cleanHeaders = {};
    if (headers && typeof headers === "object") {
      for (const [k, v] of Object.entries(headers)) {
        if (k.toLowerCase() !== "range" && v != null) {
          cleanHeaders[k] = String(v);
        }
      }
    }
    candidates.set(url, cleanHeaders);
    if (isNew && !captured) {
      window.postMessage(
        {
          type: "PDF_CAPTURED_NOTIFY",
          filename: pickFilename("", url),
          size: 0
        },
        "*"
      );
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

  function looksLikePdfMetadata(url, contentType, contentDisposition) {
    const ct = (contentType || "").toLowerCase();
    const cd = (contentDisposition || "").toLowerCase();
    const u = (url || "").toLowerCase();

    if (
      ct.startsWith("application/json") ||
      ct.startsWith("text/") ||
      ct.startsWith("image/") ||
      ct.startsWith("font/") ||
      ct.startsWith("audio/") ||
      ct.startsWith("video/") ||
      ct.includes("javascript")
    ) {
      return false;
    }

    return (
      ct.includes("pdf") ||
      ct.includes("octet-stream") ||
      !ct ||
      cd.includes(".pdf") ||
      u.includes(".pdf") ||
      u.includes("exams-media-content")
    );
  }

  function parseXhrHeaders(xhr) {
    const out = {};
    try {
      const raw = xhr.getAllResponseHeaders() || "";
      for (const line of raw.split(/\r?\n/)) {
        const idx = line.indexOf(":");
        if (idx > 0) {
          out[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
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
      const isPartial =
        response.status === 206 || Boolean(response.headers.get("content-range"));

      if (isPartial) {
        if (looksLikePdfMetadata(reqUrl, ct, cd)) {
          recordCandidate(response.url || reqUrl, reqHeaders);
        }
        return response;
      }

      if (response.ok && looksLikePdfMetadata(response.url || reqUrl, ct, cd)) {
        const clone = response.clone();
        clone
          .arrayBuffer()
          .then((buf) => {
            if (isPdfMagic(buf)) {
              storeCapturedPdf(
                buf,
                pickFilename(cd, response.url || reqUrl),
                response.url || reqUrl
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
          const isPartial = this.status === 206 || Boolean(hdrs["content-range"]);

          if (isPartial) {
            if (looksLikePdfMetadata(url, ct, cd)) {
              recordCandidate(url, this.__pdfMeta?.headers);
            }
            return;
          }

          if (this.status !== 200 && this.status !== 0) return;

          if (this.responseType === "arraybuffer" && this.response instanceof ArrayBuffer) {
            if (isPdfMagic(this.response)) {
              storeCapturedPdf(this.response, pickFilename(cd, url), url);
            }
          } else if (this.responseType === "blob" && this.response instanceof Blob) {
            const blob = this.response;
            if (!looksLikePdfMetadata(url, blob.type || ct, cd)) return;
            blob
              .slice(0, 64)
              .arrayBuffer()
              .then((head) => (isPdfMagic(head) ? blob.arrayBuffer() : null))
              .then((buf) => {
                if (buf) storeCapturedPdf(buf, pickFilename(cd, url), url);
              })
              .catch(() => {});
          } else if (
            (this.responseType === "" || this.responseType === "text") &&
            typeof this.responseText === "string" &&
            this.responseText.slice(0, 64).includes("%PDF-")
          ) {
            recordCandidate(url, this.__pdfMeta?.headers);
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
        const looksPdf = obj.type === "application/pdf" || !obj.type;
        if (looksPdf) {
          obj
            .slice(0, 64)
            .arrayBuffer()
            .then((head) => (isPdfMagic(head) ? obj.arrayBuffer() : null))
            .then((buf) => {
              if (buf) {
                storeCapturedPdf(buf, pickFilename("", ""), blobUrl);
              }
            })
            .catch(() => {});
        }
      }
    } catch (_) {}
    return blobUrl;
  };

  function collectFallbackUrls() {
    const ordered = [];
    const seen = new Set();
    const push = (url, headers = {}) => {
      if (!url || typeof url !== "string" || url.startsWith("data:") || seen.has(url)) return;
      seen.add(url);
      ordered.push({ url, headers });
    };

    for (const [url, headers] of candidates.entries()) {
      push(url, headers);
    }

    try {
      const domNodes = document.querySelectorAll("iframe[src], embed[src], object[data]");
      for (const el of domNodes) {
        const src = el.getAttribute("src") || el.getAttribute("data") || "";
        if (/\.pdf(\?|#|$)|exams-media-content|^blob:/i.test(src)) {
          try {
            push(new URL(src, location.href).href);
          } catch (_) {
            push(src);
          }
        }
      }
    } catch (_) {}

    try {
      const resources = performance.getEntriesByType("resource") || [];
      for (let i = resources.length - 1; i >= 0; i--) {
        const name = resources[i]?.name || "";
        if (/\.pdf(\?|#|$)|exams-media-content/i.test(name)) {
          push(name);
        }
      }
    } catch (_) {}

    if (/\.pdf(\?|#|$)/i.test(location.href) || document.contentType === "application/pdf") {
      push(location.href);
    }

    return ordered;
  }

  async function resolvePdfPayload() {
    if (captured?.buffer && captured.buffer.byteLength >= 5) {
      return {
        buffer: captured.buffer.slice(0),
        filename: captured.filename
      };
    }

    try {
      const app = window.PDFViewerApplication;
      if (app?.pdfDocument?.getData) {
        const data = await app.pdfDocument.getData();
        if (data && data.byteLength >= 5 && isPdfMagic(data)) {
          const owned = data.buffer.slice(data.byteOffset, data.byteOffset + data.byteLength);
          const name = pickFilename(
            app.contentDispositionFilename ? `filename="${app.contentDispositionFilename}"` : "",
            app.url || ""
          );
          storeCapturedPdf(owned, name, app.url || "");
          return { buffer: owned.slice(0), filename: name };
        }
      }
    } catch (_) {}

    for (const { url, headers } of collectFallbackUrls()) {
      try {
        const res = await origFetch(url, {
          credentials: "include",
          headers
        });
        if (!res.ok || res.status === 206) continue;
        const buf = await res.arrayBuffer();
        if (isPdfMagic(buf)) {
          const name = pickFilename(res.headers.get("content-disposition"), res.url || url);
          storeCapturedPdf(buf, name, res.url || url);
          return { buffer: buf.slice(0), filename: name };
        }
      } catch (_) {}
    }

    return null;
  }

  window.addEventListener("load", () => {
    if (captured) return;
    try {
      const app = window.PDFViewerApplication;
      if (app?.pdfDocument) {
        const name = pickFilename(
          app.contentDispositionFilename ? `filename="${app.contentDispositionFilename}"` : "",
          app.url || ""
        );
        window.postMessage({ type: "PDF_CAPTURED_NOTIFY", filename: name, size: 0 }, "*");
      }
    } catch (_) {}
  });

  window.addEventListener("message", async (event) => {
    if (event.source !== window || event.data?.type !== "GET_CAPTURED_PDF") return;
    const requestId = event.data.requestId;
    const payload = await resolvePdfPayload().catch(() => null);
    window.postMessage(
      {
        type: "CAPTURED_PDF_RESULT",
        requestId,
        payload
      },
      "*"
    );
  });
})();
