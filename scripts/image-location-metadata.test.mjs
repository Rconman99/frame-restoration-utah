// Fixtures for the image location-metadata gate (privacy, 2026-12-01).
//
// Every fixture is BUILT IN CODE into a throwaway temp directory outside the
// repository. Nothing is committed, so:
//   - no real photograph with real coordinates is ever stored as test data, and
//   - the GPS-bearing fixture can never be picked up by the repo-wide scan the
//     guard runs (it enumerates `git ls-files`, and a file in os.tmpdir() is not
//     tracked by, or even inside, this repository).
//
// The coordinates written into the fixtures are the TIFF rational 0/1 — no real
// place, and never read back as a number by the library under test.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  scanImage, parseTiff, readJpegSegments, readWebpChunks, readPngChunks, readIsoMetadataItems,
} from './lib/image-location-metadata.mjs';

const repoRoot = path.resolve(import.meta.dirname, '..');

// ----------------------------------------------------------------- builders

/** A little-endian TIFF/Exif block. `gps` adds a GPS IFD with lat+lon. */
function buildTiff({ orientation = null, gps = false, gpsPartial = false } = {}) {
  const ifd0Tags = [];
  if (orientation !== null) ifd0Tags.push({ tag: 0x0112, type: 3, count: 1, inline: orientation });
  // GPS IFD is placed after IFD0; its offset is filled in once IFD0's size is known.
  const ifd0Size = 2 + (ifd0Tags.length + (gps || gpsPartial ? 1 : 0)) * 12 + 4;
  const gpsIfdOffset = 8 + ifd0Size;

  const gpsTags = [];
  let gpsValuesOffset = gpsIfdOffset;
  if (gps || gpsPartial) {
    // GPSVersionID is always safe; coordinates are three RATIONALs = 24 bytes each.
    gpsTags.push({ tag: 0x0000, type: 1, count: 4, inlineBytes: [2, 3, 0, 0] });
    if (gps) {
      gpsTags.push({ tag: 0x0001, type: 2, count: 2, inlineBytes: [0x4e, 0] }); // 'N'
      gpsTags.push({ tag: 0x0002, type: 5, count: 3, external: true });
      gpsTags.push({ tag: 0x0003, type: 2, count: 2, inlineBytes: [0x57, 0] }); // 'W'
      gpsTags.push({ tag: 0x0004, type: 5, count: 3, external: true });
    } else {
      // Partial: a GPS IFD with only a timestamp, no coordinates.
      gpsTags.push({ tag: 0x0007, type: 5, count: 3, external: true });
    }
    gpsValuesOffset = gpsIfdOffset + 2 + gpsTags.length * 12 + 4;
  }

  const externalBlocks = [];
  let cursor = gpsValuesOffset;
  for (const t of gpsTags) {
    if (!t.external) continue;
    t.valueOffset = cursor;
    const block = Buffer.alloc(24); // three RATIONALs, each numerator/denominator
    for (let i = 0; i < 3; i += 1) { block.writeUInt32LE(0, i * 8); block.writeUInt32LE(1, i * 8 + 4); }
    externalBlocks.push(block);
    cursor += block.length;
  }

  const total = cursor;
  const buf = Buffer.alloc(total);
  buf.write('II', 0, 'latin1');
  buf.writeUInt16LE(42, 2);
  buf.writeUInt32LE(8, 4);

  const writeIfd = (at, tags, nextIfd = 0) => {
    buf.writeUInt16LE(tags.length, at);
    let p = at + 2;
    for (const t of tags) {
      buf.writeUInt16LE(t.tag, p);
      buf.writeUInt16LE(t.type, p + 2);
      buf.writeUInt32LE(t.count, p + 4);
      if (t.external) buf.writeUInt32LE(t.valueOffset, p + 8);
      else if (t.inlineBytes) for (let i = 0; i < t.inlineBytes.length; i += 1) buf[p + 8 + i] = t.inlineBytes[i];
      else buf.writeUInt16LE(t.inline, p + 8);
      p += 12;
    }
    buf.writeUInt32LE(nextIfd, p);
  };

  const topTags = [...ifd0Tags];
  if (gps || gpsPartial) topTags.push({ tag: 0x8825, type: 4, count: 1, external: true, valueOffset: gpsIfdOffset });
  writeIfd(8, topTags);
  if (gps || gpsPartial) writeIfd(gpsIfdOffset, gpsTags);
  let blockAt = gpsValuesOffset;
  for (const block of externalBlocks) { block.copy(buf, blockAt); blockAt += block.length; }
  return buf;
}

const marker = (code, body) => {
  const head = Buffer.alloc(4);
  head.writeUInt16BE(0xff00 | code, 0);
  head.writeUInt16BE(body.length + 2, 2);
  return Buffer.concat([head, body]);
};

/**
 * A real, decodable 8x8 grey baseline JPEG, assembled byte by byte so the fixture
 * needs no encoder and no committed binary. One MCU, DC-only, flat mid-grey.
 *
 * Both Huffman tables are the smallest legal ones: a single 1-bit code for
 * symbol 0x00, which is DC category 0 in the DC table and end-of-block in the AC
 * table. The scan is therefore the two bits "00", padded with 1s to 0x3f.
 */
const JPEG_8X8 = Buffer.concat([
  Buffer.from([0xff, 0xd8]), // SOI
  marker(0xdb, Buffer.concat([Buffer.from([0x00]), Buffer.alloc(64, 1)])), // DQT, all-1 table
  marker(0xc0, Buffer.from([8, 0, 8, 0, 8, 1, 1, 0x11, 0x00])), // SOF0: 8-bit, 8x8, 1 component
  ...[0x00, 0x10].map((tcth) => { // DHT: DC table 0, then AC table 0
    const counts = Buffer.alloc(16);
    counts[0] = 1; // one code of length 1
    return marker(0xc4, Buffer.concat([Buffer.from([tcth]), counts, Buffer.from([0x00])]));
  }),
  marker(0xda, Buffer.from([1, 1, 0x00, 0, 63, 0x00])), // SOS
  Buffer.from([0x3f]), // entropy-coded data: DC diff 0, EOB
  Buffer.from([0xff, 0xd9]), // EOI
]);

function jpegWithSegments(segments) {
  return Buffer.concat([
    JPEG_8X8.subarray(0, 2),
    ...segments.map((s) => marker(s.marker & 0xff, s.payload)),
    JPEG_8X8.subarray(2),
  ]);
}

const exifApp1 = (opts) => ({ marker: 0xe1, payload: Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), buildTiff(opts)]) });
const xmpApp1 = (body) => ({
  marker: 0xe1,
  payload: Buffer.concat([Buffer.from('http://ns.adobe.com/xap/1.0/\0', 'latin1'), Buffer.from(body, 'utf8')]),
});
const iccApp2 = () => ({
  marker: 0xe2,
  payload: Buffer.concat([Buffer.from('ICC_PROFILE\0', 'latin1'), Buffer.from([1, 1]), Buffer.alloc(16, 0x7f)]),
});

// ----------------------------------------------------------------- the tests

test('a minimal JPEG with an EXIF GPS IFD is reported as location metadata', () => {
  const scan = scanImage(jpegWithSegments([exifApp1({ gps: true })]));
  assert.equal(scan.container, 'jpeg');
  assert.deepEqual(scan.locationKinds, ['exif-gps']);
});

test('the same JPEG without a GPS IFD is reported clean', () => {
  const scan = scanImage(jpegWithSegments([exifApp1({ orientation: 1 })]));
  assert.equal(scan.container, 'jpeg');
  assert.deepEqual(scan.locationKinds, []);
});

test('a bare JPEG with no APP metadata at all is reported clean', () => {
  const scan = scanImage(JPEG_8X8);
  assert.equal(scan.container, 'jpeg');
  assert.deepEqual(scan.locationKinds, []);
});

test('a GPS IFD with no coordinates is partial, not a blocker', () => {
  const scan = scanImage(jpegWithSegments([exifApp1({ gpsPartial: true })]));
  assert.deepEqual(scan.kinds, ['exif-gps-partial']);
  assert.deepEqual(scan.locationKinds, [], 'a timestamp-only GPS IFD must not block');
});

test('XMP location attributes are detected, and a location-free XMP packet is not', () => {
  const dirty = scanImage(jpegWithSegments([xmpApp1('<x:xmpmeta><rdf:RDF><rdf:Description exif:GPSLatitude="0,0N"/></rdf:RDF></x:xmpmeta>')]));
  assert.deepEqual(dirty.locationKinds, ['xmp-location']);
  const clean = scanImage(jpegWithSegments([xmpApp1('<x:xmpmeta><rdf:RDF><rdf:Description xmp:CreatorTool="x"/></rdf:RDF></x:xmpmeta>')]));
  assert.deepEqual(clean.locationKinds, []);
});

test('IPTC place datasets in an APP13 Photoshop IRB are detected', () => {
  // 8BIM, resource 0x0404 (IPTC-NAA), one record-2 dataset 90 (City).
  const value = Buffer.from('Somewhere', 'latin1');
  const dataset = Buffer.concat([Buffer.from([0x1c, 0x02, 90, 0x00, value.length]), value]);
  const irbHead = Buffer.alloc(12);
  irbHead.write('8BIM', 0, 'latin1');
  irbHead.writeUInt16BE(0x0404, 4);
  irbHead[6] = 0; irbHead[7] = 0; // empty pascal name, padded to even
  irbHead.writeUInt32BE(dataset.length, 8);
  const payload = Buffer.concat([
    Buffer.from('Photoshop 3.0\0', 'latin1'), irbHead, dataset,
    dataset.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0),
  ]);
  const scan = scanImage(jpegWithSegments([{ marker: 0xed, payload }]));
  assert.deepEqual(scan.locationKinds, ['iptc-location']);
});

test('EXIF Orientation is read out of IFD0', () => {
  for (const orientation of [1, 3, 6, 8]) {
    const scan = scanImage(jpegWithSegments([exifApp1({ orientation, gps: true })]));
    assert.equal(scan.orientation, orientation);
  }
});

test('parseTiff rejects bytes that are not a TIFF header', () => {
  assert.equal(parseTiff(Buffer.from('not a tiff header at all', 'latin1'), 0), null);
  assert.equal(parseTiff(Buffer.alloc(4), 0), null);
});

test('a WebP with an EXIF GPS chunk is detected; the VP8X flag survives a clean file', () => {
  const tiff = buildTiff({ gps: true });
  const vp8x = Buffer.alloc(10);
  vp8x[0] = 0x08; // Exif present
  const chunk = (type, data) => {
    const head = Buffer.alloc(8);
    head.write(type, 0, 'latin1');
    head.writeUInt32LE(data.length, 4);
    return Buffer.concat([head, data, data.length % 2 ? Buffer.alloc(1) : Buffer.alloc(0)]);
  };
  const body = Buffer.concat([chunk('VP8X', vp8x), chunk('VP8 ', Buffer.alloc(12, 1)), chunk('EXIF', tiff)]);
  const header = Buffer.alloc(12);
  header.write('RIFF', 0, 'latin1');
  header.writeUInt32LE(4 + body.length, 4);
  header.write('WEBP', 8, 'latin1');
  const webp = Buffer.concat([header, body]);
  const parsed = readWebpChunks(webp);
  assert.deepEqual(parsed.chunks.map((c) => c.type), ['VP8X', 'VP8 ', 'EXIF']);
  assert.deepEqual(scanImage(webp).locationKinds, ['exif-gps']);
});

test('a PNG eXIf chunk with GPS is detected and an Illustrator XMP packet is not', () => {
  const crcTable = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c;
  }
  const crc32 = (b) => {
    let c = 0xffffffff;
    for (let i = 0; i < b.length; i += 1) c = crcTable[(c ^ b[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(typed), 0);
    return Buffer.concat([len, typed, crc]);
  };
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(1, 0); ihdr.writeUInt32BE(1, 4); ihdr[8] = 8; ihdr[9] = 0;
  const xmpText = Buffer.concat([
    Buffer.from('XML:com.adobe.xmp\0', 'latin1'), Buffer.from([0, 0]), Buffer.from('\0\0', 'latin1'),
    Buffer.from('<x:xmpmeta><rdf:RDF><rdf:Description xmp:CreatorTool="Illustrator"/></rdf:RDF></x:xmpmeta>', 'utf8'),
  ]);

  const clean = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('iTXt', xmpText), chunk('IEND', Buffer.alloc(0))]);
  assert.deepEqual(scanImage(clean).locationKinds, [], 'a logo XMP packet with no place fields must not block');
  assert.ok(readPngChunks(clean).chunks.some((c) => c.type === 'iTXt'));

  const dirty = Buffer.concat([
    sig, chunk('IHDR', ihdr), chunk('eXIf', buildTiff({ gps: true })), chunk('IEND', Buffer.alloc(0)),
  ]);
  assert.deepEqual(scanImage(dirty).locationKinds, ['exif-gps']);
});

test('an ISOBMFF Exif item carrying GPS is found through iinf/iloc', () => {
  const tiff = buildTiff({ gps: true });
  const payload = Buffer.concat([Buffer.alloc(4), tiff]); // exif_tiff_header_offset = 0
  const box = (type, body) => {
    const head = Buffer.alloc(8);
    head.writeUInt32BE(8 + body.length, 0);
    head.write(type, 4, 'latin1');
    return Buffer.concat([head, body]);
  };
  const fullBox = (type, body) => box(type, Buffer.concat([Buffer.alloc(4), body]));

  const infeBody = Buffer.alloc(4 + 2 + 2 + 4 + 1);
  infeBody[0] = 2; // version 2
  infeBody.writeUInt16BE(1, 4); // item_id 1
  infeBody.writeUInt16BE(0, 6); // protection index
  infeBody.write('Exif', 8, 'latin1');
  const infe = box('infe', infeBody);
  const iinfBody = Buffer.alloc(4 + 2);
  iinfBody.writeUInt16BE(1, 4); // one entry (version 0 → 16-bit count)
  const iinf = Buffer.concat([
    (() => { const h = Buffer.alloc(8); h.writeUInt32BE(8 + iinfBody.length + infe.length, 0); h.write('iinf', 4, 'latin1'); return h; })(),
    iinfBody, infe,
  ]);

  // iloc version 1, offset_size 4, length_size 4, base_offset_size 0, index_size 0
  const ilocBody = Buffer.alloc(4 + 2 + 2 + 2 + 2 + 2 + 2 + 4 + 4);
  ilocBody[0] = 1;
  ilocBody[4] = 0x44; // offset_size<<4 | length_size
  ilocBody[5] = 0x00; // base_offset_size<<4 | index_size
  ilocBody.writeUInt16BE(1, 6); // item count
  ilocBody.writeUInt16BE(1, 8); // item_id 1
  ilocBody.writeUInt16BE(0, 10); // construction_method 0
  ilocBody.writeUInt16BE(0, 12); // data_reference_index
  ilocBody.writeUInt16BE(1, 14); // extent_count
  const ilocOffsetField = 16;
  const iloc = box('iloc', ilocBody);

  const ftyp = box('ftyp', Buffer.concat([Buffer.from('avif', 'latin1'), Buffer.alloc(4), Buffer.from('avifmif1', 'latin1')]));
  const metaInner = Buffer.concat([Buffer.alloc(4), iinf, iloc]);
  const meta = box('meta', metaInner);
  const mdatHead = Buffer.alloc(8);
  mdatHead.writeUInt32BE(8 + payload.length, 0);
  mdatHead.write('mdat', 4, 'latin1');
  const payloadAt = ftyp.length + meta.length + 8;

  // Patch the real file offset/length into iloc now that the layout is known.
  const metaIlocAt = ftyp.length + 8 + 4 + iinf.length + 8;
  const file = Buffer.concat([ftyp, meta, mdatHead, payload]);
  file.writeUInt32BE(payloadAt, metaIlocAt + ilocOffsetField);
  file.writeUInt32BE(payload.length, metaIlocAt + ilocOffsetField + 4);

  const items = readIsoMetadataItems(file);
  assert.equal(items.items.length, 1, 'the Exif item must be resolved via iinf + iloc');
  assert.deepEqual(items.items[0].kinds, ['exif-gps']);
  assert.deepEqual(scanImage(file).locationKinds, ['exif-gps']);
});

test('stripping a JPEG removes GPS, keeps ICC, and preserves a non-1 orientation', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'frame-image-location-'));
  try {
    const file = path.join(dir, 'fixture-with-gps.jpg');
    const original = jpegWithSegments([
      exifApp1({ orientation: 6, gps: true }),
      iccApp2(),
      xmpApp1('<x:xmpmeta><rdf:RDF><rdf:Description exif:GPSLongitude="0,0W"/></rdf:RDF></x:xmpmeta>'),
    ]);
    fs.writeFileSync(file, original);
    const before = scanImage(original);
    assert.deepEqual(before.locationKinds.sort(), ['exif-gps', 'xmp-location']);
    assert.equal(before.orientation, 6);

    const run = spawnSync(process.execPath, [
      path.join(repoRoot, 'scripts/strip-image-location-metadata.mjs'), '--write', file,
    ], { cwd: repoRoot, encoding: 'utf8' });
    assert.equal(run.status, 0, run.stdout + run.stderr);

    const cleaned = fs.readFileSync(file);
    const after = scanImage(cleaned);
    assert.deepEqual(after.locationKinds, [], 'no location metadata may survive');
    assert.equal(after.orientation, 6, 'orientation must survive so the photo still displays upright');
    const segments = readJpegSegments(cleaned);
    assert.ok(segments.segments.some((s) => s.id === 'icc'), 'the ICC colour profile must be kept');
    assert.ok(!segments.segments.some((s) => s.id === 'xmp'), 'the XMP segment must be gone');

    // Losslessness: the SOS marker and every entropy-coded byte after it are
    // byte-identical, so the image itself was never re-encoded.
    const sosOf = (buf) => readJpegSegments(buf).segments.find((s) => s.scan);
    const beforeScan = sosOf(original);
    const afterScan = sosOf(cleaned);
    assert.ok(beforeScan && afterScan, 'both files must have an SOS segment');
    assert.deepEqual(
      cleaned.subarray(afterScan.at),
      original.subarray(beforeScan.at),
      'the compressed scan must be byte-identical',
    );
    // Only metadata was removed: the orientation-only Exif block is 34 bytes.
    const removed = original.length - cleaned.length;
    assert.ok(removed > 0 && removed < original.length, `expected a metadata-sized shrink, got ${removed}`);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('the GPS-bearing fixture is never a tracked repository file', () => {
  // The guard enumerates `git ls-files`; a fixture built in os.tmpdir() can never
  // appear there. Assert the invariant rather than trusting it.
  const ls = spawnSync('git', ['ls-files'], { cwd: repoRoot, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  assert.equal(ls.status, 0);
  const tracked = ls.stdout.split('\n');
  assert.ok(!tracked.some((f) => /fixture-with-gps/u.test(f)), 'no GPS fixture may be committed');
  assert.ok(!tracked.some((f) => f.startsWith(os.tmpdir())), 'fixtures live outside the repository');
});
