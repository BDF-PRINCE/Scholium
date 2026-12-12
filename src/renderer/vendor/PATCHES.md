# Local patches to vendored files

The files here are the npm releases listed in `VERSIONS.json`, except for the patches below.
Re-apply them whenever a file is refreshed from npm. The Android copies in
`android/app/src/main/assets/reader/` must stay identical to these.

## epub.min.js (epubjs 0.3.93)

**What changed.** In the `Archive` class, `getBlob`, `getText` and `getBase64` each began with:

```js
var i=window.decodeURIComponent(t.substr(1)),
```

All three now read:

```js
var i=function(s){try{return window.decodeURIComponent(s)}catch(x){return s}}(t.substr(1)),
```

**Why.** A file name inside an EPUB with a bare `%`, such as `100%.png`, makes `decodeURIComponent`
throw a URIError. The error escapes `Resources.replacements()`, so `book.opened` never resolves and
`rendition.display()` never settles. The reader then stays blank and shows no error. With the patch,
a name that cannot be decoded is looked up in the zip as written, which is the name the file has.

**Re-applying.** Replace the exact string above. It occurs exactly 3 times in 0.3.93.
