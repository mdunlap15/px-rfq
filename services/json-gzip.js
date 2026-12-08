// Gzip for res.json (2026-12-08, Railway egress).
//
// px-rfq sent 773 GB in 7 days (~$165/mo). Measured from Railway's network + HTTP logs on
// 2026-12-08: almost all of it was HTTP RESPONSES — /market-intel (~74 MB per poll, every
// ~10 s per open dashboard), /orders (9-30 MB per poll, dashboards and node-fetch pollers on
// other Railway services) and /px/prop-labels (~25 MB). Supabase writes were a rounding error.
// Railway's edge does not compress, and Express sends JSON raw. Large JSON gzips ~8-15x.
//
// Wraps res.json only (every heavy endpoint uses it). Bodies under MIN_BYTES, clients that do
// not send `Accept-Encoding: gzip`, and responses that already carry a Content-Encoding go out
// unchanged. Compression runs on libuv's threadpool (async zlib), never the event loop, so a
// big body cannot stall an RFQ. The gzipped Buffer goes through res.send, which keeps
// Express's ETag / 304 handling (/px-positions relies on it). JSON_GZIP=0 disables.
const zlib = require('zlib');

const MIN_BYTES = 8 * 1024;

function acceptsGzip(req) {
  const ae = String((req && req.headers && req.headers['accept-encoding']) || '');
  return /\bgzip\b/i.test(ae) && !/\bgzip\s*;\s*q=0(\.0+)?\b/i.test(ae);
}

function jsonGzip(opts = {}) {
  const minBytes = opts.minBytes != null ? opts.minBytes : MIN_BYTES;
  const level = opts.level != null ? opts.level : 6;
  const stats = opts.stats || { responses: 0, rawBytes: 0, gzBytes: 0, errors: 0 };
  const mw = function jsonGzipMiddleware(req, res, next) {
    if (process.env.JSON_GZIP === '0') return next();
    const origJson = res.json.bind(res);
    res.json = function (body) {
      // A second res.json while the first is still compressing would have thrown
      // "headers already sent" synchronously before; drop it instead of racing two sends.
      if (res._jsonGzipPending) return res;
      let str;
      try {
        str = JSON.stringify(body);
      } catch (e) {
        return origJson(body); // let Express raise its own error
      }
      if (str === undefined || Buffer.byteLength(str) < minBytes || !acceptsGzip(req)
          || res.getHeader('Content-Encoding') || res.headersSent) {
        if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.send(str === undefined ? '' : str);
      }
      const raw = Buffer.from(str);
      res._jsonGzipPending = true;
      zlib.gzip(raw, { level }, (err, gz) => {
        res._jsonGzipPending = false;
        if (res.headersSent || res.writableEnded) return;
        if (err) {
          stats.errors++;
          if (!res.getHeader('Content-Type')) res.setHeader('Content-Type', 'application/json; charset=utf-8');
          return res.send(raw);
        }
        stats.responses++; stats.rawBytes += raw.length; stats.gzBytes += gz.length;
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        res.setHeader('Content-Encoding', 'gzip');
        res.vary('Accept-Encoding');
        res.send(gz);
      });
      return res;
    };
    next();
  };
  mw.stats = stats;
  return mw;
}

// For handlers that build (and cache) a JSON STRING and send it with res.send — /orders
// does, so the res.json wrapper above never saw it (124 MB per full-history poll after the
// first deploy). `entry` is an optional cache object; its gzipped copy is kept on
// entry.gz so a cached body is compressed once, not per request.
function sendJsonString(req, res, str, entry, opts = {}) {
  res.type('application/json');
  if (process.env.JSON_GZIP === '0' || !acceptsGzip(req) || Buffer.byteLength(str) < (opts.minBytes || MIN_BYTES)) {
    return res.send(str);
  }
  const finish = (gz) => {
    if (res.headersSent || res.writableEnded) return;
    res.setHeader('Content-Encoding', 'gzip');
    res.vary('Accept-Encoding');
    res.send(gz);
  };
  if (entry && entry.gz) return finish(entry.gz);
  zlib.gzip(Buffer.from(str), { level: 6 }, (err, gz) => {
    if (err) { if (!res.headersSent) res.send(str); return; }
    if (entry) entry.gz = gz;
    finish(gz);
  });
}

module.exports = { jsonGzip, acceptsGzip, sendJsonString, MIN_BYTES };
