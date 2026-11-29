# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Working rules

- Do not run git or GitHub commands (no add, commit, push, branch or PR). The maintainer handles version control by hand.

## Commands

```bash
npm install
npm start            # electron .  (npm run dev is identical)
npm run build:linux  # AppImage into dist/
npm run build:win    # NSIS installer into dist/
npm run build:dir    # unpacked build only
```

There is no test, lint, typecheck or format script, and `tests/`, `scripts/`, `.github/`, `docs/` and `installer/` do not exist in this checkout, even though README.md and CHANGELOG.md describe them. `SCHOLIUM_USER_DATA_DIR=/some/tmp/dir npm start` runs the app against a throwaway data folder instead of the real library. `SCHOLIUM_EXTRACT_DEADLINE_MS` raises the 3 s per-file metadata extraction deadline.

## Architecture

Electron app: CommonJS in the main process, plain ES modules in the renderer. There is no bundler and no TypeScript build; `src/types/*.d.ts` only exist for a `tsc --checkJs` setup that is not in the repo.

**Process boundary.** `src/main.js` registers every IPC handler through `handle()`, which rejects any sender that is not the top-level frame of `src/renderer/index.html` (`trustedSender`). Renderer-supplied book paths are honoured only inside `<userData>/books` or when the database recorded them (`resolveBookFilePath` → `db.isKnownBookPath`). Argument validation lives in `src/core/ipc-security.js`: `SETTING_DEFAULTS` drives `reset-settings`, and `RENDERER_BOOK_FIELDS` limits what `db-update-book` may change. `src/preload.js` exposes `window.electron`; renderer code goes through `src/renderer/ipc.js`, whose `METHODS` list must stay in sync with preload (backgrounds use the nested `backgroundsApi`).

**Database.** `src/db/database.js` keeps an in-memory sql.js database and persists it with `export()` → `scholium.db.tmp` → rename. Writes are debounced (300 ms), imports switch to bulk mode with 15 s checkpoints, and `transaction()` wraps multi-step writes. `applySchema()` runs on every open and after every restore, so it must stay idempotent; the v3 block is gated by the `schemaVersion` setting and a `.bak` copy is written before migrating. Only the main process touches the database.

**Import.** `src/import/pipeline.js` journals each file in the `imports` table (queued → hashing → parsing → generating_cover → copying → ready / duplicate / failed). Identity is the SHA-256 of the content: the managed copy is `books/<sha256><ext>` and the cover is `covers/<sha256>.jpg`. `books.format` comes from the file extension (`utils/metadata.getFormat`: epub, mobi, azw3, fb2, pdf, comic, text). Non-PDF metadata and covers come from the worker pool (`src/worker/extraction.js` → `src/core/runner.js` → `src/core/runner-worker.js` → `src/core/extractors/index.js`). PDFs are parsed and their covers rendered with pdf.js in the main process (`src/utils/pdf.js`). On startup `main.js` reconciles the journal, prunes old rows, backfills hashes and covers, and re-extracts `book_metadata` rows still marked pending.

**Renderer.** `src/renderer/app.js` owns navigation, `openBook()` and progress saving; shared mutable state is `appState` in `state.js`. Readers in `src/renderer/reader/` are picked by `books.format`, and `text.js` further dispatches on the file extension, asking main for MOBI and FB2 text. Third-party libraries are vendored in `src/renderer/vendor/` (versions in `VERSIONS.json`) and loaded as classic scripts by `index.html`, whose CSP forbids remote and inline scripts; the npm copies of epubjs, jszip, mammoth and dompurify are not used at runtime. Book and user HTML must pass through `sanitizeBookHtml` / `escapeHTML` (`safe-html.js`) before reaching `innerHTML`. Annotations store a JSON anchor (flat text offsets plus a section fingerprint, `annotations-anchor.mjs`) and, for EPUB, a CFI.

**Backgrounds.** Media is copied into `<userData>/backgrounds` (`src/backgrounds/store.js`) and reaches the renderer only through the `scholium-bg://` protocol (`src/backgrounds/protocol.js`). Limits, memory tiers and `bg.*` setting validation are pure helpers in `src/core/backgrounds.js`.

**Backup.** Export (`src/backup/export.js`, archiver) and import (`src/backup/import.js`, yauzl, staged under `imports-tmp/`, replace or merge) share the archive rules in `src/core/backup.js`. Factory reset is `src/backup/reset.js`.

**Runtime data** (`<userData>`): `scholium.db`, `books/`, `covers/`, `backgrounds/`, `imports-tmp/`, and `logs/scholium.log`, where `src/core/logger.js` mirrors main-process console output (5 MB × 3 rotation).
