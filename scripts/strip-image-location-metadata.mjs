#!/usr/bin/env node
/**
 * Remove embedded LOCATION metadata from image files — dependency-free, and
 * lossless: the compressed image data is never re-encoded. Only container
 * metadata is dropped, so pixels, dimensions and visual quality are untouched.
 *
 * Companion to scripts/audit-image-location-metadata.mjs, which is the gate.
 * Run the gate to find files; run this with --write to clean them.
 *
 * Per container:
 *   JPEG    drop the APP1 Exif segment, APP1 XMP (and extended-XMP) segments, and
 *           an APP13 Photoshop IRB that carries IPTC place datasets. APP2 ICC
 *           colour profiles and every other segment are kept byte-for-byte.
 *   WebP    drop the `EXIF` and `XMP ` RIFF chunks, clear the matching VP8X flag
 *           bits (Exif 0x08, XMP 0x04), and rewrite the RIFF size field.
 *   PNG     drop `eXIf` chunks and the text chunks carrying location fields.
 *   AVIF/    rewrite the Exif/XMP item payload IN PLACE: a valid, empty TIFF
 *   HEIF     followed by zero padding. iinf/iloc offsets and lengths, and so every
 *            other byte of the file including the coded image, stay exactly where
 *            they were — no box surgery, no re-encode, identical file length.
 *
 * ORIENTATION: a camera that stores the photo rotated records the correction in
 * Exif Orientation (0x0112). Dropping the whole Exif block would make such a
 * photo display rotated. When Orientation is anything other than 1, this writes a
 * MINIMAL Exif block back that contains Orientation and nothing else — no GPS,
 * no timestamps, no camera serial. Display is unchanged.
 *
 * No coordinate is ever read as a number, printed or written. Output is paths,
 * byte deltas and counts only.
 *
 * Usage:
 *   node scripts/strip-image-location-metadata.mjs            # dry run
 *   node scripts/strip-image-location-metadata.mjs --write
 *   node scripts/strip-image-location-metadata.mjs --write [paths...]
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  scanImage, readJpegSegments, readPngChunks, readWebpChunks, readIsoMetadataItems,
  SUPPORTED_EXTENSIONS,
} from './lib/image-location-metadata.mjs';

const repo = process.cwd();
const argv = process.argv.slice(2);
const write = argv.includes('--write');
const explicit = argv.filter((a) => !a.startsWith('--'));
const extensionPattern = new RegExp(`\\.(?:${SUPPORTED_EXTENSIONS.join('|')})$`, 'iu');

const EXIF_ID = Buffer.from('Exif\0\0', 'latin1');

/** A complete little-endian TIFF carrying only Orientation (or no tags at all). */
function minimalTiff(orientation) {
  const tags = orientation !== null && orientation !== 1 ? 1 : 0;
  const buf = Buffer.alloc(8 + 2 + tags * 12 + 4);
  buf.write('II', 0, 'latin1');
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(8, 4); // IFD0 immediately follows the header
  buf.writeUInt16LE(tags, 8);
  if (tags) {
    buf.writeUInt16LE(0x0112, 10); // Orientation
    buf.writeUInt16LE(3, 12); // SHORT
    buf.writeUInt32LE(1, 14); // count 1
    buf.writeUInt16LE(orientation, 18); // value, inline
  }
  // Trailing 4 bytes are the "next IFD" pointer, already 0 = end of chain.
  return buf;
}

// --------------------------------------------------------------------- JPEG

function stripJpeg(buf, orientation) {
  const parsed = readJpegSegments(buf);
  if (!parsed) return null;
  const parts = [buf.subarray(0, 2)]; // SOI
  let insertedExif = false;
  const dropped = [];
  for (const seg of parsed.segments) {
    const drop = seg.id === 'exif' || seg.id === 'xmp' || seg.id === 'xmp-extension'
      || (seg.id === 'photoshop-irb' && seg.kinds.length);
    if (!drop) {
      parts.push(buf.subarray(seg.at, seg.at + seg.length));
      continue;
    }
    dropped.push(seg.id);
    // Put the orientation-only Exif where the original Exif segment was, so the
    // segment order a decoder sees is unchanged.
    if (seg.id === 'exif' && orientation !== null && orientation !== 1 && !insertedExif) {
      const tiff = minimalTiff(orientation);
      const payload = Buffer.concat([EXIF_ID, tiff]);
      const header = Buffer.alloc(4);
      header.writeUInt16BE(0xffe1, 0);
      header.writeUInt16BE(payload.length + 2, 2);
      parts.push(header, payload);
      insertedExif = true;
    }
  }
  return { out: Buffer.concat(parts), dropped };
}

// ---------------------------------------------------------------------- PNG

function stripPng(buf, orientation) {
  const parsed = readPngChunks(buf);
  if (!parsed) return null;
  const parts = [buf.subarray(0, 8)];
  const dropped = [];
  let insertedExif = false;
  for (const chunk of parsed.chunks) {
    const drop = chunk.type === 'eXIf'
      || (/^(?:tEXt|zTXt|iTXt)$/u.test(chunk.type) && chunk.kinds.length);
    if (!drop) {
      parts.push(buf.subarray(chunk.at, chunk.at + chunk.length));
      continue;
    }
    dropped.push(chunk.type);
    if (chunk.type === 'eXIf' && orientation !== null && orientation !== 1 && !insertedExif) {
      parts.push(pngChunk('eXIf', minimalTiff(orientation)));
      insertedExif = true;
    }
  }
  return { out: Buffer.concat(parts), dropped };
}

const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i += 1) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const head = Buffer.alloc(4);
  head.writeUInt32BE(data.length, 0);
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed), 0);
  return Buffer.concat([head, typed, crc]);
}

// --------------------------------------------------------------------- WebP

function stripWebp(buf, orientation) {
  const parsed = readWebpChunks(buf);
  if (!parsed) return null;
  const keep = [];
  const dropped = [];
  let vp8xIndex = -1;
  for (const chunk of parsed.chunks) {
    if (chunk.type === 'EXIF' || chunk.type === 'XMP ') {
      dropped.push(chunk.type);
      // WebP has no orientation field outside Exif, so keep a minimal one.
      if (chunk.type === 'EXIF' && orientation !== null && orientation !== 1) {
        keep.push({ type: 'EXIF', data: minimalTiff(orientation) });
        dropped.pop();
      }
      continue;
    }
    if (chunk.type === 'VP8X') vp8xIndex = keep.length;
    keep.push({ type: chunk.type, data: Buffer.from(buf.subarray(chunk.dataAt, chunk.dataEnd)) });
  }
  const stillHasExif = keep.some((c) => c.type === 'EXIF');
  if (vp8xIndex >= 0) {
    const vp8x = Buffer.from(keep[vp8xIndex].data);
    // VP8X flag byte, MSB-first: Rsv Rsv ICC Alpha Exif XMP Anim Rsv
    if (!stillHasExif) vp8x[0] &= ~0x08; // Exif
    vp8x[0] &= ~0x04; // XMP — always gone
    keep[vp8xIndex] = { type: 'VP8X', data: vp8x };
  }
  const body = [];
  for (const chunk of keep) {
    const head = Buffer.alloc(8);
    head.write(chunk.type, 0, 'latin1');
    head.writeUInt32LE(chunk.data.length, 4);
    body.push(head, chunk.data);
    if (chunk.data.length % 2) body.push(Buffer.alloc(1)); // pad to even
  }
  const payload = Buffer.concat(body);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(4 + payload.length, 4); // 'WEBP' + chunks
  header.write('WEBP', 8, 'latin1');
  return { out: Buffer.concat([header, payload]), dropped };
}

// -------------------------------------------------------------- AVIF / HEIF

function stripIso(buf, orientation) {
  const parsed = readIsoMetadataItems(buf);
  if (!parsed || !parsed.items.length) return null;
  const out = Buffer.from(buf); // same length — in-place payload rewrite only
  const dropped = [];
  for (const item of parsed.items) {
    const total = item.extents.reduce((n, x) => n + (x.end - x.at), 0);
    let replacement;
    if (item.kind === 'exif') {
      // ISO/IEC 23008-12 Exif item: 4-byte exif_tiff_header_offset, then TIFF.
      replacement = Buffer.concat([Buffer.alloc(4), minimalTiff(orientation)]);
    } else {
      replacement = Buffer.alloc(0); // XMP item becomes an empty payload
    }
    if (replacement.length > total) {
      throw new Error(`replacement payload (${replacement.length}B) exceeds item extent (${total}B)`);
    }
    // Write the replacement across the extents, zero-filling the remainder. Every
    // extent keeps its original offset and length, so no other byte moves.
    let cursor = 0;
    for (const extent of item.extents) {
      out.fill(0, extent.at, extent.end);
      const span = extent.end - extent.at;
      const take = Math.min(span, replacement.length - cursor);
      if (take > 0) {
        replacement.copy(out, extent.at, cursor, cursor + take);
        cursor += take;
      }
    }
    dropped.push(`${item.kind}-item-${item.itemId}`);
  }
  return { out, dropped };
}

// ----------------------------------------------------------------- top level

function trackedImages() {
  const ls = spawnSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (ls.status !== 0) throw new Error(`git ls-files failed: ${(ls.stderr || '').trim()}`);
  return ls.stdout.split('\0').filter((f) => f && extensionPattern.test(f)).sort();
}

const files = explicit.length ? explicit : trackedImages();
const report = [];
let failures = 0;

for (const rel of files) {
  const abs = path.resolve(repo, rel);
  const before = fs.readFileSync(abs);
  const scan = scanImage(before);
  if (!scan.locationKinds.length) continue;

  let result;
  try {
    if (scan.container === 'jpeg') result = stripJpeg(before, scan.orientation);
    else if (scan.container === 'png') result = stripPng(before, scan.orientation);
    else if (scan.container === 'webp') result = stripWebp(before, scan.orientation);
    else if (scan.container === 'isobmff') result = stripIso(before, scan.orientation);
  } catch (error) {
    console.log(`  ✗ ${rel}: ${error.message}`);
    failures += 1;
    continue;
  }
  if (!result) {
    console.log(`  ✗ ${rel}: no stripper for container "${scan.container}"`);
    failures += 1;
    continue;
  }

  const after = scanImage(result.out);
  if (after.locationKinds.length) {
    console.log(`  ✗ ${rel}: still reports ${after.locationKinds.join(',')} after stripping`);
    failures += 1;
    continue;
  }
  if (scan.orientation !== null && scan.orientation !== 1 && after.orientation !== scan.orientation) {
    console.log(`  ✗ ${rel}: orientation ${scan.orientation} not preserved (now ${after.orientation})`);
    failures += 1;
    continue;
  }

  report.push({
    file: rel,
    container: scan.container,
    dropped: result.dropped,
    bytesBefore: before.length,
    bytesAfter: result.out.length,
    orientation: scan.orientation,
  });
  if (write) fs.writeFileSync(abs, result.out);
}

console.log(`\n=== Strip image location metadata (${write ? 'WRITE' : 'dry run'}) ===`);
for (const r of report) {
  const delta = r.bytesBefore - r.bytesAfter;
  console.log(`  ${r.file} [${r.container}] -${delta}B (${r.bytesBefore}→${r.bytesAfter}) removed: ${r.dropped.join(',')}${r.orientation !== null && r.orientation !== 1 ? ` · orientation ${r.orientation} preserved` : ''}`);
}
console.log(`${report.length} file(s) ${write ? 'rewritten' : 'would be rewritten'} · ${failures} failure(s)`);
process.exit(failures ? 1 : 0);
