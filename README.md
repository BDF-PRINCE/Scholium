# Scholium

Scholium is an offline-first desktop ebook library and reader for Windows and Linux,
built with Electron.

## Features

- **Formats:** EPUB, PDF, MOBI/AZW3 (DRM-free; shown as text, without images), FB2, DOCX, TXT,
  Markdown, HTML, and comic archives (CBZ/CBT).
- **Library:** content-addressed storage with SHA-256 duplicate detection, covers, shelves,
  favourites, reading status and full-text-ish search.
- **Reading:** per-format readers, six bundled reading fonts (Serif, Sans-serif,
  Monospace, Comic, Palatino, Print) that look the same on every platform, per-format
  size, resume position, furthest-read progress, reading-time tracking and statistics.
- **Annotations:** highlights, notes and quotes with stable DOM anchors and EPUB CFI support.
- **Backgrounds:** optional image/video backgrounds for the shell and reader, with battery,
  visibility and reduced-motion awareness.
- **Backup:** streamed ZIP export and validated restore (replace everything or merge),
  plus a factory reset that can export a backup first.
- **Offline:** all runtime dependencies, fonts included, are vendored; the app makes no
  network requests.

## Requirements

- Node.js 20.15+
- npm 10+

---
### Homepage:

<img width="1910" height="1022" alt="image" src="https://github.com/user-attachments/assets/f4aab127-9f75-4220-966e-88c8961efccd" />

### Custom Backgrounds:

<img width="1910" height="1022" alt="image" src="https://github.com/user-attachments/assets/320ef30e-a379-4308-9ed7-1a693176f63b" />

### Settings Page

<img width="1910" height="1022" alt="image" src="https://github.com/user-attachments/assets/97c8a979-6d77-40de-988b-cdf016d784eb" />

### Stats

<img width="1910" height="1022" alt="image" src="https://github.com/user-attachments/assets/a823d190-f3fb-491e-b767-6f8616563803" />

---
### The app comes in as many as 13 themes including:
1.	Light	
2.  Dark	
3.	Sepia	
4.	Dracula
5.	Catppuccin
6.	Nord	
7.	Gruvbox	
8.	Everforest
9.	Solarized
10.	Tokyo Night
11.	Rose Pine
12.	One Dark
13.	Monokai

## Installation and commencing

```bash
npm install        # install dependencies
npm start          # run the app (electron .)
npm run dev        # same as start

```
## Build the installers
```
npm run build:linux   # For Linux
npm run build:win     # For Windows
```
User data is stored in Electron's `userData` directory:

```text
<userData>/
├── scholium.db        # SQLite database (sql.js export)
├── books/<sha256><ext>   # managed, content-addressed library
├── covers/<sha256>.jpg
└── backgrounds/<sha256>.<ext>
```

### Reader fonts

The picker offers Serif, Sans-serif, Monospace, Comic, Palatino and Print. Each choice is
a stable key resolved to a stack that starts with a locally bundled font (Literata, Inter,
JetBrains Mono, Comic Neue, TeX Gyre Pagella, Caveat), so a book looks the same on Windows
and Linux without relying on system fonts. Licenses ship in `assets/fonts/licenses` and are
listed in `THIRD-PARTY-NOTICES.md`. Font controls only appear for text-based formats: PDF
pages are canvas bitmaps and comics are page images, so they are never re-typeset.

## Project layout

```text
src/
├── main.js                 Electron main process, IPC handlers, window hardening
├── preload.js              contextBridge API (window.electron)
├── db/database.js          sql.js schema, migrations, persistence, queries
├── import/pipeline.js      journaled import state machine
├── backup/                 streamed export, validated import, factory reset
├── worker/extraction.js    worker-pool facade
├── core/                   extractors, zip/tar/xml hardening, worker pool, book edits
├── utils/                  storage, metadata, pdf, images, epub/mobi readers
├── backgrounds/            media store + scholium-bg:// protocol
└── renderer/               HTML/CSS/ES modules (no inline scripts)

assets/
├── css/styles.css          the app stylesheet
├── fonts/                  bundled reading and interface fonts and their licenses
└── icon.png                window, Linux and Windows build icon
```

## Architecture

- **Main process** owns files, the database, the import pipeline, worker threads, the
  custom `scholium-bg://` protocol and all privileged operations.
- **Preload** exposes a single, explicitly enumerated `window.electron` API through
  `contextBridge`. `nodeIntegration` is off and `contextIsolation`/`sandbox` are on.
- **Renderer** is plain ES modules. It talks to the main process only through the IPC
  client in `src/renderer/ipc.js`. All book/user HTML is sanitized with DOMPurify before
  it reaches the DOM.
- **Workers** (`core/runner.js`) execute metadata extraction and cover encoding with hard
  deadlines so the main loop stays responsive. PDFs are parsed with pdf.js in the main
  process.

### Import pipeline

```text
queued → hashing → parsing → generating_cover → copying → ready
                     ↘ failed (bounded retries) / duplicate / cancelled
```

Every transition is journaled in the `imports` table and reconciled on startup, so an
interrupted import never leaves a half-registered book.

Every import is hashed and then copied into `books/<sha256><ext>` regardless of file
size. The source file is never modified, and because the library copy is verified by
hash, moving or deleting the original afterwards cannot break the book.

## Security model

Book files are treated as untrusted input. In short:

- No remote scripts. CSP is `default-src 'self'` with no `unsafe-eval`; libraries are vendored.
- All book HTML passes through DOMPurify with a strict profile.
- IPC handlers validate argument types, and file/shell handlers enforce path and URL allowlists
  (external links open only for the app's GitHub and Ko-fi pages, the dictionary and the
  translator).
- Known limit: the renderer is loaded from `file://`, and Electron lets such a page read other
  local files with `fetch()`, so the IPC path checks bound what the main process hands out,
  not what a compromised renderer could read. The CSP and the sanitizers are what keep book
  content from running script.
- SQL uses bound parameters; dynamic column names are allowlisted.
- ZIP and XML parsers enforce entry/byte/ratio limits.
- The window denies popups, navigation, permissions and remote content.

## Tests

This repository has no automated test suite, lint or CI configuration: there is no `tests/`
folder, no `npm test` script and no `.github/` workflow. `SCHOLIUM_USER_DATA_DIR=/tmp/somewhere
npm start` runs the app against a throwaway data folder for manual testing.

## License

MIT — see [LICENSE](LICENSE).
