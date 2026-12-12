# Scholium for Android

A native Android port of the Scholium desktop app, written in Kotlin with Jetpack Compose. It runs on Android 8.0 (API 26) and newer.

It uses the same database schema and backup format as the desktop app. A backup exported on one opens on the other, in either direction.

## Build

You need:

- JDK 17 or newer (the build was checked with JDK 25).
- The Android SDK with platform 36 and its build tools.
- A `local.properties` file that points at the SDK, e.g. `sdk.dir=/home/you/Android/Sdk`.

```bash
./gradlew assembleDebug      # app/build/outputs/apk/debug/app-debug.apk
./gradlew installDebug       # installs on a connected device or emulator
./gradlew assembleRelease    # minified; signed with the debug key
```

The release build is signed with the debug key so that it installs. Set up a real keystore in `app/build.gradle.kts` before you publish it anywhere.

## Layout

| Path | Desktop source it ports |
| --- | --- |
| `core/Text.kt` | `src/core` text cleaning, sort keys, ISBN, filename titles |
| `data/Db.kt` | `src/db/database.js`: the same schema and v3 migration, on Android SQLite |
| `importer/` | `src/import/pipeline.js`, the extractors, MOBI/TAR/comic readers, covers |
| `backup/Backup.kt` | `src/backup/*`: export, staged import (replace or merge), factory reset |
| `reader/` | `src/renderer/reader/*`, `annotations*.js`, `selection.js` |
| `ui/` | the renderer pages: library, shelves, notes, stats, settings |

EPUB and the text formats (TXT, Markdown, HTML, DOCX, FB2, MOBI/AZW3, HWP) render in a WebView. It loads `app/src/main/assets/reader/`:

- `reader.html`, `reader.css` and `reader.js` are the reading page. `reader.js` is a port of the desktop reader code.
- `epub.min.js`, `jszip.min.js`, `mammoth.browser.min.js` and `purify.min.js` are copies of `src/renderer/vendor/`. See `VERSIONS.json` there, and `PATCHES.md` for the local changes they carry.
- `fonts/` is a copy of `assets/fonts/`.
- `safe-html.js` is generated from the desktop sanitizer, so book HTML is cleaned by the same rules. After changing `src/renderer/safe-html.js`, regenerate it from the repository root:

```bash
sed -e 's/^export function/function/' -e 's/^export const/const/' src/renderer/safe-html.js > android/app/src/main/assets/reader/safe-html.js
```

The WebView only loads these files and the open book; every other request gets a 404. Book scripts never run, because epub.js runs with `allowScriptedContent: false` and every other format passes through DOMPurify. PDFs are drawn with Android's `PdfRenderer` and comics with `BitmapFactory`.

## Data

Everything lives in the app's private storage, in the same layout as the desktop's `<userData>`: `scholium.db`, `books/`, `covers/`, `backgrounds/` and `imports-tmp/`. Android's own cloud backup is off; use Settings → Export backup instead.

## How it differs from the desktop

- **Selecting text:** long-press opens Scholium's menu (Highlight or Unhighlight, Note, Quote, Copy, Define, Translate, Search, Share) in place of the right-click menu. Share opens the Android share sheet.
- **EPUB chapters:** turn with the ‹ › buttons, or by swiping past the end or start of a chapter. The desktop uses arrow keys and the scroll wheel.
- **PDF and comics:** PDFs get zoom buttons. For comics, tap the left or right third of the page to turn it.
- **Opening books from other apps:** books can be imported with the + button, or opened or shared from other apps ("Open with", "Share").
- **Navigation:** a bottom bar holds Highlights, Shelves, Home, Continue and Notes; the drawer holds everything else.
- **Home:** searchable, with a Continue Reading card and a few library counts.
- **Picking several books:** long-press a book and choose Select, then tap others; the bar on top removes them together.
- **Backgrounds** are turned off on Android for now. Backups still carry a desktop backup's background files, so a backup that passes through the phone loses nothing.

The launcher icon and the in-app logo are vector drawables (`res/drawable/logo.xml`, `ic_launcher_foreground.xml`) made from the Scholium icon SVG, so they stay sharp at every size.

EPUB sections are sandboxed without scripts, and Chrome runs no event listener inside such a frame, so the WebView itself tells `reader.js` about touches (`Reader.touchStart`/`touchEnd`, for swipe-to-turn) and selection changes (`Reader.probe`, for Unhighlight). The selection menu closes only after its action has read the selection.
