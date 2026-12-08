# Examly PDF & PPT Downloader

A lightweight Manifest V3 Chrome extension for downloading **PDF**, **PPT**, and **PPTX** course materials from **Examly** (such as [`https://paruluniversity844.examly.io/`](https://paruluniversity844.examly.io/)).

Examly serves media assets from `exams-media-content.examly.io` and renders them via PDF.js or embedded Office Online viewers (`view.officeapps.live.com`), where opening the raw file URL directly or using a plain download request often fails with `Forbidden`. This extension captures documents directly from your active page session and provides a one-click download button.

## Features

- **Supports PDF, PPT, and PPTX**: Automatically detects PDF (`%PDF-`), PPTX (`PK\x03\x04` / `presentationml`), and legacy PPT (`OLE2` / `ms-powerpoint`) files and preserves the correct `.pdf`, `.pptx`, or `.ppt` extension.
- **Bottom-Right Floating Popup**: Displays a compact in-page popup in the bottom-right corner whenever a document is detected, with filename, size, **Download** button, and **×** dismiss control.
- **SPA-Aware Auto-Switching**: Watches Angular SPA navigation and dynamically mounted `<iframe>` / `<embed>` / `<object>` viewers (including Microsoft Office Online `view.officeapps.live.com` embeds), automatically updating the popup and toolbar badge between `PDF`, `PPT`, and `PPTX` as you switch items.
- **Session-Safe Capture**: Intercepts `fetch`, `XMLHttpRequest` (Angular `HttpClient`), and `URL.createObjectURL` in the `MAIN` world, handles HTTP `206` range streams, reads `PDFViewerApplication.pdfDocument.getData()` when available, and falls back to `chrome.downloads.download` for cross-origin viewer URLs.

## Installation

1. Clone or download this repository:
   ```bash
   git clone https://github.com/spiyush09/examly-pdf-ppt-downloader.git
   ```
2. Open `chrome://extensions` in Google Chrome.
3. Enable **Developer mode** (top-right toggle).
4. Click **Load unpacked** and select the cloned folder.

## Usage

1. Open [`https://paruluniversity844.examly.io/`](https://paruluniversity844.examly.io/) (if the tab was already open before loading/reloading the extension, refresh the page once so the content scripts attach).
2. Open any **PDF** or **PPT/PPTX** lesson in your course.
3. A small **Download** popup appears in the **bottom-right corner** showing **`PDF`**, **`PPT`**, or **`PPTX`** (the extension toolbar badge also updates to match).
4. Click **Download** on the popup (or click the extension icon) to save the file.

## Project Structure

- `manifest.json` — Manifest V3 permissions (`downloads`, `webNavigation`) and `MAIN` / `ISOLATED` world content scripts across all frames.
- `interceptor.js` — `MAIN` world hook for `fetch`, `XMLHttpRequest`, `URL.createObjectURL`, `PDFViewerApplication`, and DOM `MutationObserver` viewer detection.
- `bridge.js` — `ISOLATED` world content script that renders the Shadow DOM bottom-right popup and relays payloads to the service worker.
- `background.js` — MV3 service worker that manages badges, queries frames via `chrome.webNavigation.getAllFrames`, and triggers `chrome.downloads.download`.

## Fallback Guidance

If a file is streamed or rendered in a way that blocks byte capture and direct download:

1. **Viewer Print / Save**: Open the viewer's print menu (or press `Ctrl+P`) and choose **Save as PDF**.
2. **DevTools Network**: Open **DevTools → Network**, filter by `exams-media-content`, `pdf`, or `ppt`, right-click the request → **Copy → Copy as fetch** to inspect request headers.
