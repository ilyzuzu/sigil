'use strict';
// Serving background files with HTTP Range support. Video elements ask for
// byte ranges to seek and to loop, so MP4/WEBM backgrounds need 206 replies.
const fs = require('fs');
const path = require('path');

const MEDIA_MIME = {
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
  '.webp': 'image/webp', '.mp4': 'video/mp4', '.webm': 'video/webm',
};
const mediaMime = (file) => MEDIA_MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';

// Parses a single "bytes=a-b" range. Returns { start, end } (inclusive),
// null when there is no usable Range header, or false when it can't be met.
function parseRange(header, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(String(header || '').trim());
  if (!m || (m[1] === '' && m[2] === '')) return null;
  let start, end;
  if (m[1] === '') { // suffix: last N bytes
    const n = Number(m[2]);
    if (n === 0) return false;
    start = Math.max(0, size - n); end = size - 1;
  } else {
    start = Number(m[1]);
    end = m[2] === '' ? size - 1 : Math.min(Number(m[2]), size - 1);
  }
  if (start >= size || start > end) return false;
  return { start, end };
}

// -> { status, headers, start, end } describing what to send for `file`.
function rangeReply(file, rangeHeader) {
  const size = fs.statSync(file).size;
  const headers = { 'Content-Type': mediaMime(file), 'Accept-Ranges': 'bytes' };
  const r = parseRange(rangeHeader, size);
  if (r === false) return { status: 416, headers: { ...headers, 'Content-Range': `bytes */${size}` }, start: 0, end: -1 };
  if (!r) return { status: 200, headers: { ...headers, 'Content-Length': String(size) }, start: 0, end: size - 1 };
  return {
    status: 206,
    headers: { ...headers, 'Content-Length': String(r.end - r.start + 1), 'Content-Range': `bytes ${r.start}-${r.end}/${size}` },
    start: r.start, end: r.end,
  };
}

module.exports = { MEDIA_MIME, mediaMime, parseRange, rangeReply };
