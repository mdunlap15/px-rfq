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

module.exports = { jsonGzip, acceptsGzip, MIN_BYTES };
