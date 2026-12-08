# Parul eLearning & Examly Downloader

A personal Manifest V3 Chrome extension for downloading **PDF**, **PPT**, and **PPTX** course materials from **Parul University's eLearning** and **Examly** portals (such as [`https://paruluniversity844.examly.io/`](https://paruluniversity844.examly.io/)) where direct links fail with `403 Forbidden` or expire outside the active browser session.

## Features

- **Built for Parul University eLearning & Examly**: Captures documents directly from active browser sessions, PDF.js viewers, Microsoft Office Online (`view.officeapps.live.com`), and embedded `<iframe/embed/object>` viewers.
- **Supports PDF, PPT, and PPTX**: Automatically verifies PDF (`%PDF-`), PPTX (`PK\x03\x04` / `presentationml`), and legacy PPT (`OLE2` / `ms-powerpoint`) files and preserves the correct `.pdf`, `.pptx`, or `.ppt` extension.
- **Context-Aware Bottom-Right Popup**: Displays a compact in-page popup in the bottom-right corner only while a PDF, PPT, or PPTX is active on the current view, and automatically hides it and clears the badge when navigating to normal pages (such as tests, forms, or coding exercises).
- **SPA-Aware Auto-Switching**: Watches SPA navigation (`pushState` / `replaceState` / `popstate` / `hashchange`), child frame unloads, and dynamically mounted or removed `<iframe>` / `<embed>` / `<object>` / `<canvas>` viewers so stale documents from previous views never persist.
- **Session-Safe Download**: Handles HTTP `206` range streams, reads `PDFViewerApplication.pdfDocument.getData()` when available, and falls back to `chrome.downloads.download` for cross-origin viewer URLs.

## Installation

1. Clone or download this repository:
   ```bash
   git clone https://github.com/spiyush09/parul-elearning-examly-downloader.git
   ```
2. Open `chrome://extensions` in Google Chrome.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the cloned folder.

## Usage

1. Open Parul University's **eLearning** or **Examly** portal (if a tab was already open before loading/reloading the extension, refresh the page once so the content scripts attach).
2. Open any **PDF** or **PPT/PPTX** material.
3. A small **Download** popup appears in the **bottom-right corner** showing **`PDF`**, **`PPT`**, or **`PPTX`** (the extension toolbar badge also updates to match).
4. Click **Download** on the popup (or click the extension icon) to save the file. Navigating to a normal non-document page automatically hides the popup.

## Project Structure

- `manifest.json` — Manifest V3 permissions (`downloads`, `webNavigation`) and `MAIN` / `ISOLATED` world content scripts across all frames.
- `interceptor.js` — `MAIN` world hooks for `fetch`, `XMLHttpRequest`, `URL.createObjectURL`, `PDFViewerApplication`, SPA navigation, and DOM viewer observation.
- `bridge.js` — `ISOLATED` world content script that renders the Shadow DOM bottom-right popup and relays payloads to the service worker.
- `background.js` — MV3 service worker that manages tab/frame state, toolbar badges, `chrome.webNavigation` frame checks, and `chrome.downloads.download`.
