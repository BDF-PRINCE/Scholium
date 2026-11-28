'use strict';

/*
 * Background store: content-addressed media under <userData>/backgrounds.
 *
 * - imports copy the source (never move or modify it) to a temp file while
 *   hashing, then rename to <sha256>.<ext>
 * - sidecars (<sha256>.json), posters and thumbnails are written atomically
 * - a rejected or cancelled import leaves nothing behind
 * - no database access here: main owns the settings keys
 */

const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const os = require('os');

const core = require('../core/backgrounds');
const storage = require('../utils/storage');

const HASH_RE = /^[0-9a-f]{64}$/;
const SIDECAR_MAX_AGE_MS = 60 * 1000;
const MAX_POSTER_BYTES = 8 * 1024 * 1024;

class BackgroundsError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'BackgroundsError';
    this.code = code;
  }
}

function isHash(value) {
  return typeof value === 'string' && HASH_RE.test(value);
}

async function fsyncFile(filePath) {
  let handle;
  try {
    handle = await fsp.open(filePath, 'r+');
    await handle.sync();
  } catch (e) {
    // durability is best-effort; the rename still happens atomically
  } finally {
    if (handle) await handle.close().catch(() => {});
  }
}

function copyHashing(sourcePath, destinationPath, totalBytes, token, onProgress) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const reader = fs.createReadStream(sourcePath);
    const writer = fs.createWriteStream(destinationPath, { flags: 'wx' });
    let size = 0;
    let lastEmit = 0;
    let settled = false;

    const fail = (error) => {
      if (settled) return;
      settled = true;
      reader.destroy();
      writer.destroy();
      try {
        fs.unlinkSync(destinationPath);
      } catch (e) {
        /* already gone */
      }
      reject(error);
    };

    reader.on('data', (chunk) => {
      if (settled) return;
      if (token && token.cancelled) {
        fail(new BackgroundsError('cancelled', 'Import cancelled'));
        return;
      }
      hash.update(chunk);
      size += chunk.length;
      const now = Date.now();
      if (onProgress && (now - lastEmit > 120 || (totalBytes && size >= totalBytes))) {
        lastEmit = now;
        onProgress({
          bytes: size,
          total: totalBytes,
          percent: totalBytes ? Math.min(100, Math.round((size / totalBytes) * 100)) : 0
        });
      }
    });
    reader.on('error', (error) => fail(error));
    writer.on('error', (error) => fail(error));

    writer.on('finish', async () => {
      if (settled) return;
      if (token && token.cancelled) {
        fail(new BackgroundsError('cancelled', 'Import cancelled'));
        return;
      }
      try {
        await fsyncFile(destinationPath);
      } catch (e) {
        /* best effort */
      }
      if (settled) return;
      settled = true;
      resolve({ hash: hash.digest('hex'), size });
    });

    reader.pipe(writer);
  });
}

class BackgroundStore {
  constructor(root, options = {}) {
    if (typeof root !== 'string' || !root)
      throw new Error('BackgroundStore needs a root directory');
    this.dir = path.join(root, 'backgrounds');
    this.maxVideoBytes = Number.isFinite(options.maxVideoBytes)
      ? options.maxVideoBytes
      : core.LIMITS.videoBytes;
    this.maxImageBytes = Number.isFinite(options.maxImageBytes)
      ? options.maxImageBytes
      : core.LIMITS.imageBytes;
    this.maxVideoPixels = core.LIMITS.imagePixels;
  }

  async ensure() {
    await fsp.mkdir(this.dir, { recursive: true });
    return this.dir;
  }

  mediaPath(id, ext) {
    if (!isHash(id)) throw new BackgroundsError('bad_id', 'Invalid background id');
    const safeExt = core.normalizeExt(ext);
    if (!safeExt) throw new BackgroundsError('bad_ext', 'Invalid background extension');
    return path.join(this.dir, id + '.' + safeExt);
  }

  sidecarPath(id) {
    if (!isHash(id)) throw new BackgroundsError('bad_id', 'Invalid background id');
    return path.join(this.dir, id + '.json');
  }

  posterPath(id) {
    if (!isHash(id)) throw new BackgroundsError('bad_id', 'Invalid background id');
    return path.join(this.dir, id + '.poster.jpg');
  }

  thumbPath(id) {
    if (!isHash(id)) throw new BackgroundsError('bad_id', 'Invalid background id');
    return path.join(this.dir, id + '.thumb.jpg');
  }

  async readSidecar(id) {
    if (!isHash(id)) return null;
    try {
      const raw = await fsp.readFile(this.sidecarPath(id), 'utf8');
      const data = JSON.parse(raw);
      if (!data || data.id !== id) return null;
      return data;
    } catch (e) {
      return null;
    }
  }

  async mediaExtFor(id) {
    if (!isHash(id)) return null;
    let entries;
    try {
      entries = await fsp.readdir(this.dir);
    } catch (e) {
      return null;
    }
    const prefix = id + '.';
    for (const name of entries) {
      if (!name.startsWith(prefix)) continue;
      const rest = name.slice(prefix.length);
      const ext = core.normalizeExt(rest);
      if (
        rest === ext &&
        ['mp4', 'webm', 'mov', 'mkv', 'gif', 'webp', 'png', 'jpg', 'jpeg', 'avif', 'bmp'].indexOf(
          ext
        ) !== -1
      ) {
        return ext;
      }
    }
    return null;
  }

  // Header-level facts the renderer needs before it can build a poster:
  // image dimensions / frame counts, or a video codec hint. Never decodes.
  async probeInfo(id) {
    if (!isHash(id)) throw new BackgroundsError('bad_id', 'Invalid background id');
    const ext = await this.mediaExtFor(id);
    if (!ext) throw new BackgroundsError('missing_media', 'Background file is missing');
    const kind = core.mediaKindForExt(ext);
    if (kind === 'video') {
      const head = Buffer.alloc(
        Math.min(2 * 1024 * 1024, (await fsp.stat(this.mediaPath(id, ext))).size)
      );
      const handle = await fsp.open(this.mediaPath(id, ext), 'r');
      try {
        await handle.read(head, 0, head.length, 0);
      } finally {
        await handle.close().catch(() => {});
      }
      return { kind: 'video', codec: core.detectVideoCodec(head) };
    }
    const buffer = await fsp.readFile(this.mediaPath(id, ext));
    const info = core.imageInfo(buffer, ext);
    return Object.assign({}, info, { kind: info.animated ? 'animated' : 'image' });
  }

  async list() {
    let entries = [];
    try {
      entries = await fsp.readdir(this.dir);
    } catch (e) {
      return [];
    }
    const ids = new Set();
    for (const name of entries) {
      const match = /^([0-9a-f]{64})\.json$/.exec(name);
      if (match) ids.add(match[1]);
    }
    const items = [];
    for (const id of ids) {
      const sidecar = await this.readSidecar(id);
      if (!sidecar) continue;
      const ext = await this.mediaExtFor(id);
      const posterOnly = !!sidecar.posterOnly;
      if (!ext && !posterOnly) continue;
      const hasPoster = fs.existsSync(this.posterPath(id));
      const hasThumb = fs.existsSync(this.thumbPath(id));
      items.push(
        Object.assign({}, sidecar, {
          id,
          ext,
          posterOnly,
          posterName: hasPoster ? id + '.poster.jpg' : null,
          thumbName: hasThumb ? id + '.thumb.jpg' : null,
          mediaName: ext ? id + '.' + ext : hasPoster ? id + '.poster.jpg' : null
        })
      );
    }
    items.sort((a, b) => String(b.createdAt || '').localeCompare(String(a.createdAt || '')));
    return items;
  }

  async importFile(sourcePath, options = {}) {
    if (typeof sourcePath !== 'string' || !sourcePath || sourcePath.length > 4096) {
      throw new BackgroundsError('bad_path', 'Invalid file path');
    }
    let realPath;
    try {
      realPath = await fsp.realpath(sourcePath);
    } catch (e) {
      throw new BackgroundsError('missing_file', 'The selected file no longer exists');
    }
    let stat;
    try {
      stat = await fsp.stat(realPath);
    } catch (e) {
      throw new BackgroundsError('missing_file', 'The selected file cannot be read');
    }
    if (!stat.isFile()) throw new BackgroundsError('not_a_file', 'Only files can be imported');

    const ext = core.extOfPath(realPath);
    const kind = core.mediaKindForExt(ext);
    if (kind === 'unknown') {
      throw new BackgroundsError(
        'unsupported_format',
        core.rejectionHint(ext) ||
          'Unsupported file type. Use MP4/WebM video or JPG/PNG/WebP/AVIF/BMP images.'
      );
    }
    if (!stat.size) throw new BackgroundsError('empty_file', 'The file is empty');
    const maxBytes = kind === 'video' ? this.maxVideoBytes : this.maxImageBytes;
    if (stat.size > maxBytes) {
      throw new BackgroundsError(
        'too_large',
        'This file is ' +
          Math.round(stat.size / (1024 * 1024)) +
          ' MB; the limit is ' +
          Math.round(maxBytes / (1024 * 1024)) +
          ' MB.'
      );
    }

    await this.ensure();
    const tmp = path.join(this.dir, '.import-' + crypto.randomBytes(8).toString('hex') + '.part');
    const token = options.token || { cancelled: false };
    let copied;
    try {
      copied = await copyHashing(realPath, tmp, stat.size, token, options.onProgress);
    } catch (error) {
      await fsp.unlink(tmp).catch(() => {});
      throw error instanceof BackgroundsError
        ? error
        : new BackgroundsError('copy_failed', 'Could not copy the file: ' + error.message);
    }

    const id = copied.hash;
    const destination = this.mediaPath(id, ext);
    const existingSidecar = await this.readSidecar(id);
    if (existingSidecar || fs.existsSync(destination)) {
      await fsp.unlink(tmp).catch(() => {});
      return { alreadyImported: true, id, ext, size: copied.size, sidecar: existingSidecar };
    }

    try {
      await fsp.rename(tmp, destination);
    } catch (error) {
      await fsp.unlink(tmp).catch(() => {});
      throw new BackgroundsError('rename_failed', 'Could not finalize the file: ' + error.message);
    }

    return {
      alreadyImported: false,
      id,
      ext,
      size: copied.size,
      name: core.displayName(sourcePath)
    };
  }

  async finalize(id, payload, mem) {
    if (!isHash(id)) throw new BackgroundsError('bad_id', 'Invalid background id');
    if (!payload || typeof payload !== 'object')
      throw new BackgroundsError('bad_payload', 'Missing probe result');
    const ext = await this.mediaExtFor(id);
    const existing = await this.readSidecar(id);
    if (!ext && !existing) throw new BackgroundsError('not_imported', 'This file was not imported');

    const posterOnly = !!payload.posterOnly;
    const supplied = payload.probe && typeof payload.probe === 'object' ? payload.probe : {};
    // Re-probe the file that actually landed on disk. Whatever the renderer
    // reported, image dimensions, frame counts and the media kind come from the
    // stored header, so a tampered renderer cannot under-report a large image
    // and be handed the wrong memory tier. Video dimensions still come from the
    // renderer (a header only gives us the codec) but are clamped below.
    let verified = null;
    if (ext) {
      try {
        const info = await this.probeInfo(id);
        if (info && info.kind === 'video') {
          verified = { kind: 'video' };
        } else if (info) {
          verified = {
            kind: info.animated ? 'animated' : 'image',
            width: info.width,
            height: info.height,
            frames: info.frames
          };
        }
      } catch (e) {
        /* unreadable header: keep the clamped renderer values */
      }
    }
    const probe = Object.assign({}, supplied, verified || {});
    const poster = toBuffer(payload.poster);
    const thumb = toBuffer(payload.thumb);
    if (poster && poster.length > MAX_POSTER_BYTES)
      throw new BackgroundsError('poster_too_large', 'Poster image is too large');
    if (thumb && thumb.length > MAX_POSTER_BYTES)
      throw new BackgroundsError('thumb_too_large', 'Thumbnail image is too large');
    if (posterOnly && !poster)
      throw new BackgroundsError('poster_missing', 'Poster-only import needs a poster image');

    const type = posterOnly ? 'image' : normalizeType(probe.kind, existing && existing.type);
    const width = clampDimension(probe.width);
    const height = clampDimension(probe.height);
    const frames = clampFrames(probe.frames);
    const fps = clampFps(probe.fps);
    const durationMs = clampDuration(probe.durationMs);
    const totalMem = mem && Number.isFinite(mem.totalMem) ? mem.totalMem : os.totalmem();
    const freeMem = mem && Number.isFinite(mem.freeMem) ? mem.freeMem : os.freemem();

    let level;
    if (posterOnly) {
      level = core.escalateForRam('Low', totalMem, freeMem);
    } else {
      level = core.memoryLevelFor({
        kind: type === 'video' ? 'video' : type === 'animated' ? 'animated' : 'image',
        width,
        height,
        fps,
        frames,
        totalMem,
        freeMem
      });
    }

    if (poster) await storage.writeFileAtomic(this.posterPath(id), poster);
    if (thumb) await storage.writeFileAtomic(this.thumbPath(id), thumb);
    if (posterOnly) {
      if (ext) await fsp.unlink(this.mediaPath(id, ext)).catch(() => {});
    }

    let size = Number.isFinite(payload.size) ? payload.size : 0;
    if (ext) {
      try {
        const stat = await fsp.stat(this.mediaPath(id, ext));
        size = stat.size;
      } catch (e) {
        /* keep the supplied size */
      }
    }

    const sidecar = {
      id,
      name: core.displayName(payload.name || (existing && existing.name), 'Background'),
      originalName: core.displayName(
        payload.originalName || (existing && existing.originalName),
        'Background'
      ),
      type,
      format: normalizeFormat(payload.format || (existing && existing.format)),
      width,
      height,
      durationMs,
      fps,
      frames,
      animated: type === 'animated',
      posterOnly,
      level,
      size,
      createdAt: (existing && existing.createdAt) || new Date().toISOString()
    };
    await storage.writeFileAtomic(
      this.sidecarPath(id),
      Buffer.from(JSON.stringify(sidecar, null, 2), 'utf8')
    );
    return Object.assign({}, sidecar, {
      ext: await this.mediaExtFor(id),
      posterName: fs.existsSync(this.posterPath(id)) ? id + '.poster.jpg' : null,
      thumbName: fs.existsSync(this.thumbPath(id)) ? id + '.thumb.jpg' : null
    });
  }

  async remove(id) {
    if (!isHash(id)) throw new BackgroundsError('bad_id', 'Invalid background id');
    let entries;
    try {
      entries = await fsp.readdir(this.dir);
    } catch (e) {
      return { removed: 0 };
    }
    let removed = 0;
    for (const name of entries) {
      if (!name.startsWith(id + '.')) continue;
      const rest = name.slice(id.length + 1);
      if (!/^(json|[a-z0-9]+|poster\.jpg|thumb\.jpg)$/.test(rest)) continue;
      try {
        await fsp.unlink(path.join(this.dir, name));
        removed += 1;
      } catch (e) {
        /* already gone */
      }
    }
    return { removed };
  }

  async cleanupOrphans(options = {}) {
    const maxAgeMs = Number.isFinite(options.maxAgeMs) ? options.maxAgeMs : SIDECAR_MAX_AGE_MS;
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    let entries;
    try {
      entries = await fsp.readdir(this.dir);
    } catch (e) {
      return { removedMedia: 0, removedSidecars: 0, removedImages: 0, removedTemp: 0 };
    }

    const stats = new Map();
    for (const name of entries) {
      try {
        stats.set(name, await fsp.stat(path.join(this.dir, name)));
      } catch (e) {
        /* vanished */
      }
    }
    const oldEnough = (name) => {
      const stat = stats.get(name);
      return stat && now - stat.mtimeMs > maxAgeMs;
    };

    const sidecars = new Map();
    for (const name of entries) {
      const match = /^([0-9a-f]{64})\.json$/.exec(name);
      if (!match) continue;
      const data = await this.readSidecar(match[1]);
      sidecars.set(match[1], data);
    }

    const mediaById = new Map();
    for (const name of entries) {
      const match = /^([0-9a-f]{64})\.([a-z0-9]+)$/.exec(name);
      if (!match) continue;
      if (match[2] === 'json') continue;
      if (!core.isAllowedBackgroundName(name)) continue;
      if (!mediaById.has(match[1])) mediaById.set(match[1], []);
      mediaById.get(match[1]).push(name);
    }

    const result = { removedMedia: 0, removedSidecars: 0, removedImages: 0, removedTemp: 0 };

    for (const [id, names] of mediaById) {
      const sidecar = sidecars.get(id);
      if (!sidecar) {
        for (const name of names) {
          if (!oldEnough(name)) continue;
          await fsp.unlink(path.join(this.dir, name)).catch(() => {});
          result.removedMedia += 1;
        }
      } else if (sidecar.posterOnly) {
        for (const name of names) {
          await fsp.unlink(path.join(this.dir, name)).catch(() => {});
          result.removedMedia += 1;
        }
      }
    }

    for (const [id, sidecar] of sidecars) {
      const hasMedia = mediaById.has(id);
      const hasPoster = stats.has(id + '.poster.jpg');
      if (!hasMedia && !(sidecar && sidecar.posterOnly && hasPoster)) {
        if (oldEnough(id + '.json')) {
          await fsp.unlink(path.join(this.dir, id + '.json')).catch(() => {});
          result.removedSidecars += 1;
        }
        for (const suffix of ['poster.jpg', 'thumb.jpg']) {
          const name = id + '.' + suffix;
          if (!stats.has(name) || !oldEnough(name)) continue;
          await fsp.unlink(path.join(this.dir, name)).catch(() => {});
          result.removedImages += 1;
        }
      }
    }

    for (const name of entries) {
      if (/^(?:poster|thumb)\.jpg$/.test(name.slice(65)) && /^[0-9a-f]{64}\./.test(name)) {
        const id = name.slice(0, 64);
        if (!sidecars.has(id) && oldEnough(name)) {
          await fsp.unlink(path.join(this.dir, name)).catch(() => {});
          result.removedImages += 1;
        }
      }
      if (/^\.import-[0-9a-f]+\.part$/.test(name) && oldEnough(name)) {
        await fsp.unlink(path.join(this.dir, name)).catch(() => {});
        result.removedTemp += 1;
      }
    }

    return result;
  }
}

function toBuffer(value) {
  if (!value) return null;
  if (Buffer.isBuffer(value)) return value;
  if (value instanceof Uint8Array) return Buffer.from(value);
  if (value instanceof ArrayBuffer) return Buffer.from(new Uint8Array(value));
  if (typeof value === 'string') {
    const comma = value.indexOf(',');
    const base64 = value.startsWith('data:') && comma > 0 ? value.slice(comma + 1) : value;
    if (!base64) return null;
    return Buffer.from(base64, 'base64');
  }
  return null;
}

function normalizeType(value, fallback) {
  if (value === 'video' || value === 'image' || value === 'animated') return value;
  if (fallback === 'video' || fallback === 'image' || fallback === 'animated') return fallback;
  return 'image';
}

function normalizeFormat(value) {
  if (typeof value !== 'string') return '';
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]/g, '')
    .slice(0, 16);
}

function clampDimension(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(200000, Math.round(number));
}

function clampFrames(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 1) return 1;
  return Math.min(1000000, Math.round(number));
}

function clampFps(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number <= 0) return 0;
  return Math.min(240, Math.round(number * 100) / 100);
}

function clampDuration(value) {
  const number = Number(value);
  if (!Number.isFinite(number) || number < 0) return 0;
  return Math.min(24 * 60 * 60 * 1000, Math.round(number));
}

function createStore(root, options) {
  return new BackgroundStore(root, options);
}

module.exports = {
  BackgroundStore,
  BackgroundsError,
  createStore,
  isHash,
  toBuffer
};
