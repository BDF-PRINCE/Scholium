'use strict';

/*
 * scholium-bg:// custom protocol.
 *
 * Registered as a privileged/streaming scheme before app ready so <video>,
 * <img> and fetch() can load background media from <userData>/backgrounds
 * without exposing file:// access. Only content-addressed names are served,
 * and HTTP Range requests are implemented by hand so seeking and looping work.
 */

const { protocol } = require('electron');
const path = require('path');
const fs = require('fs');
const fsp = fs.promises;
const { Readable } = require('stream');
const core = require('../core/backgrounds');

const SCHEME = 'scholium-bg';
const PREFIX = SCHEME + '://';

function registerScheme() {
  protocol.registerSchemesAsPrivileged([
    {
      scheme: SCHEME,
      privileges: {
        standard: true,
        secure: true,
        supportFetchAPI: true,
        stream: true,
        corsEnabled: true
      }
    }
  ]);
}

// Only 'scholium-bg://<64 lowercase hex>.<ext>' (plus poster/thumb) is accepted.
// Query strings, fragments, paths and encoded characters are rejected.
function nameFromUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || rawUrl.length > 200) return null;
  if (!rawUrl.startsWith(PREFIX)) return null;
  let rest = rawUrl.slice(PREFIX.length);
  if (rest.endsWith('/')) rest = rest.slice(0, -1);
  if (!rest || /[?#/\\%]/.test(rest)) return null;
  return core.isAllowedBackgroundName(rest) ? rest : null;
}

function registerHandler(getBackgroundsDir) {
  protocol.handle(SCHEME, async (request) => {
    const name = nameFromUrl(request.url);
    if (!name) return new Response('Not found', { status: 404 });
    const dir = getBackgroundsDir();
    if (typeof dir !== 'string' || !dir) return new Response('Not found', { status: 404 });
    const filePath = path.join(dir, name);
    const base = path.resolve(dir);
    if (path.resolve(filePath) !== path.join(base, name)) {
      return new Response('Not found', { status: 404 });
    }

    let stat;
    try {
      stat = await fsp.stat(filePath);
    } catch (e) {
      return new Response('Not found', { status: 404 });
    }
    if (!stat.isFile()) return new Response('Not found', { status: 404 });

    const headers = {
      'Content-Type': core.mimeForBackgroundName(name),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'no-cache',
      // Lets the renderer draw a poster frame from the media onto a canvas
      // without tainting it; anything else on this scheme stays same-origin.
      'Access-Control-Allow-Origin': '*'
    };
    if (!stat.size) {
      headers['Content-Length'] = '0';
      return new Response(null, { status: 200, headers });
    }

    const rangeHeader =
      request.headers && typeof request.headers.get === 'function'
        ? request.headers.get('range')
        : null;
    const range = core.parseRangeHeader(rangeHeader, stat.size);
    if (range && range.unsatisfiable) {
      return new Response(null, {
        status: 416,
        headers: {
          'Content-Range': 'bytes */' + stat.size,
          'Accept-Ranges': 'bytes',
          'Access-Control-Allow-Origin': '*'
        }
      });
    }

    let start = 0;
    let end = stat.size - 1;
    let status = 200;
    if (range) {
      start = range.start;
      end = range.end;
      status = 206;
      headers['Content-Range'] = core.contentRangeHeader(start, end, stat.size);
    }
    headers['Content-Length'] = String(end - start + 1);

    if (request.method === 'HEAD') return new Response(null, { status, headers });

    const stream = fs.createReadStream(filePath, { start, end });
    stream.on('error', () => {
      /* the response stream ends; Chromium reports the failure */
    });
    return new Response(Readable.toWeb(stream), { status, headers });
  });
}

module.exports = { SCHEME, registerScheme, registerHandler, nameFromUrl };
