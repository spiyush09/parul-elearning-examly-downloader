# Examly PDF Downloader

A Manifest V3 Chrome extension for downloading PDFs viewed inside **Examly** (such as [`https://paruluniversity844.examly.io/`](https://paruluniversity844.examly.io/)) where direct PDF links fail with `Forbidden` outside the active page session.

## Features

- Captures PDF bytes directly from `fetch`, `XMLHttpRequest`, and `URL.createObjectURL` in the active page session.
- Handles HTTP `206` partial range streams and `PDFViewerApplication.pdfDocument.getData()`.
- Shows a floating **Download** popup in the bottom-right corner whenever a PDF is ready.

## Installation

1. Open `chrome://extensions` in Google Chrome.
2. Enable **Developer mode**.
3. Click **Load unpacked** and select this folder.
4. Refresh [`https://paruluniversity844.examly.io/`](https://paruluniversity844.examly.io/) and open any PDF to see the bottom-right **Download** popup.
