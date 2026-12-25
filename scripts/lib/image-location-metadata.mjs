/**
 * Detect embedded LOCATION metadata in image files — dependency-free.
 *
 * Published photos can carry the camera's GPS fix, which pinpoints the private
 * address the photo was taken at. This library finds that metadata so the guard
 * can block it and the stripper can remove it.
 *
 * IT NEVER RETURNS, DECODES OR FORMATS A COORDINATE VALUE. Callers only ever see
 * which KIND of location field was present (e.g. "exif-gps") and where in the
 * container it lives (offset + length), which is all the stripper needs. The
 * numbers themselves are deliberately not read.
 *
 * Containers parsed: JPEG (APP segments), PNG (chunks), WebP (RIFF chunks),
 * AVIF/HEIF (ISOBMFF meta/iinf/iloc items). Every format additionally gets a
 * whole-file byte scan for a TIFF header whose IFD0 carries a GPS IFD, and for
 * XMP location attributes, so metadata parked somewhere this code does not model
 * is still caught. Limits are documented in LIMITS below.
 */

import zlib from 'node:zlib';

export const LIMITS = [
  'EXIF GPS is detected by presence of the GPS IFD (0x8825) carrying GPSLatitude (2) and GPSLongitude (4), or GPSDestLatitude (20)/GPSDestLongitude (22). A GPS IFD holding only a timestamp or altitude is reported as exif-gps-partial, not as coordinates.',
  'XMP detection is a substring match for location attribute names in the raw packet. An XMP packet split across multiple extended-XMP segments is scanned per segment, so a location value whose attribute name lands in one segment and value in another is still caught by the name.',
  'IPTC IIM is detected inside JPEG APP13 Photoshop IRB resource 0x0404 only. IPTC in a PNG/WebP/AVIF sidecar form is not modelled; the XMP scan covers the photoshop:/Iptc4xmpCore: mirrors that modern writers also emit.',
  'AVIF/HEIF items are read via iinf/iloc with construction_method 0 (file offset) and 1 (idat). Items stored by extent reference (construction_method 2) are not resolved; the whole-file byte scan still covers them.',
  'MakerNote blobs are not parsed. A GPS fix duplicated only inside a proprietary MakerNote is not reported (stripping the whole Exif segment removes it regardless).',
  'Non-image payloads appended after the container end are covered by the byte scan but not attributed to a container chunk.',
  'PNG zTXt and compressed-iTXt payloads are inflated with node:zlib and scanned as text. A payload that fails to inflate is scanned as raw bytes instead, so a needle hidden inside an undecodable deflate stream could be missed.',
  'An `XML:com.adobe.xmp` PNG/JPEG packet is judged on its content, not its keyword: a packet carrying none of the location attribute names is treated as clean. Vector-export logos carry a large Illustrator packet with no place fields and are correctly not flagged.',
];

const TEXT_NEEDLES = [
  // Adobe XMP / exif namespace coordinates
  'exif:GPSLatitude', 'exif:GPSLongitude', 'exif:GPSCoordinates', 'exif:GPSAltitude',
  'exif:GPSDestLatitude', 'exif:GPSDestLongitude', 'exif:GPSAreaInformation',
  'GPSLatitude', 'GPSLongitude', 'GPSCoordinates', 'GPSPosition',
  // IPTC Core / Extension place fields, and the Photoshop legacy mirrors
  'Iptc4xmpCore:Location', 'Iptc4xmpCore:CountryCode',
  'Iptc4xmpExt:LocationShown', 'Iptc4xmpExt:LocationCreated',
  'Iptc4xmpExt:Sublocation', 'Iptc4xmpExt:ProvinceState',
  'photoshop:City', 'photoshop:State', 'photoshop:Country',
  // Camera/phone writers that emit plain keys
  'GeoLocation', 'LocationCreated', 'LocationShown',
];

/** Location-bearing XMP/text attribute names, if any, present in a byte range. */
function textLocationKinds(buf, start = 0, end = buf.length) {
  const text = buf.toString('latin1', start, end);
  const hits = TEXT_NEEDLES.filter((needle) => text.includes(needle));
  return hits.length ? ['xmp-location'] : [];
}

// ---------------------------------------------------------------- TIFF / Exif

const TIFF_TYPE_SIZE = { 1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8 };

/**
 * Parse a TIFF/Exif block. Returns null when `at` is not a TIFF header.
 * Result: { gps: 'full'|'partial'|null, orientation: number|null }
 */
export function parseTiff(buf, at = 0) {
  if (at + 8 > buf.length) return null;
  const order = buf.readUInt16BE(at);
  let le;
  if (order === 0x4949) le = true;
  else if (order === 0x4d4d) le = false;
  else return null;
  const u16 = (o) => (le ? buf.readUInt16LE(o) : buf.readUInt16BE(o));
  const u32 = (o) => (le ? buf.readUInt32LE(o) : buf.readUInt32BE(o));
  if (u16(at + 2) !== 42) return null;

  let orientation = null;
  const gpsTags = new Set();
  const seen = new Set();

  // Walk an IFD; returns the offset of the next IFD (0 when none).
  const walk = (ifdOffset, collector) => {
    const base = at + ifdOffset;
    if (ifdOffset <= 0 || base + 2 > buf.length || seen.has(ifdOffset)) return 0;
    seen.add(ifdOffset);
    const count = u16(base);
    const end = base + 2 + count * 12;
    if (count > 4096 || end + 4 > buf.length) return 0;
    const subIfds = [];
    for (let i = 0; i < count; i += 1) {
      const entry = base + 2 + i * 12;
      const tag = u16(entry);
      const type = u16(entry + 2);
      const n = u32(entry + 4);
      const size = (TIFF_TYPE_SIZE[type] || 0) * n;
      const valueOffset = size > 4 ? u32(entry + 8) : entry + 8 - at;
      collector({ tag, type, n, valueOffset, inlineAt: entry + 8 });
      // 0x8825 GPS IFD · 0x8769 Exif IFD · 0xa005 Interoperability IFD
      if (tag === 0x8825) subIfds.push(['gps', u32(entry + 8)]);
      else if (tag === 0x8769 || tag === 0xa005) subIfds.push(['exif', u32(entry + 8)]);
    }
    for (const [kind, offset] of subIfds) {
      if (kind === 'gps') walk(offset, ({ tag }) => gpsTags.add(tag));
      else walk(offset, () => {});
    }
    return u32(end);
  };

  const topCollector = ({ tag, type, inlineAt }) => {
    // 0x0112 Orientation (SHORT). Only IFD0's value is honoured.
    if (tag === 0x0112 && type === 3 && orientation === null) orientation = u16(inlineAt);
  };

  let next = walk(u32(at + 4), topCollector);
  // IFD1 (thumbnail) can carry its own GPS pointer; follow the chain.
  for (let guard = 0; next > 0 && guard < 8; guard += 1) next = walk(next, () => {});

  let gps = null;
  if (gpsTags.size) {
    const hasOrigin = gpsTags.has(2) && gpsTags.has(4);
    const hasDest = gpsTags.has(20) && gpsTags.has(22);
    gps = hasOrigin || hasDest ? 'full' : 'partial';
  }
  return { gps, orientation };
}

function tiffKinds(buf, at) {
  const tiff = parseTiff(buf, at);
  if (!tiff) return { kinds: [], orientation: null };
  const kinds = [];
  if (tiff.gps === 'full') kinds.push('exif-gps');
  else if (tiff.gps === 'partial') kinds.push('exif-gps-partial');
  return { kinds, orientation: tiff.orientation };
}

// ----------------------------------------------------------------- IPTC (IIM)

// Record 2 datasets that name a place.
const IPTC_LOCATION_DATASETS = new Set([26, 27, 90, 92, 95, 100, 101]);

function iptcLocationInIrb(buf, start, end) {
  // Photoshop Image Resource Block stream: '8BIM' + id(2) + pascal name + size(4) + data
  let p = start;
  while (p + 12 <= end) {
    if (buf.toString('latin1', p, p + 4) !== '8BIM') break;
    const id = buf.readUInt16BE(p + 4);
    let q = p + 6;
    const nameLen = buf[q];
    q += 1 + nameLen;
    if ((nameLen + 1) % 2) q += 1; // pascal string padded to even
    if (q + 4 > end) break;
    const size = buf.readUInt32BE(q);
    q += 4;
    if (q + size > end) break;
    if (id === 0x0404) {
      // IPTC-NAA IIM datasets: 0x1C + record + dataset + length
      let r = q;
      const limit = q + size;
      while (r + 5 <= limit) {
        if (buf[r] !== 0x1c) break;
        const record = buf[r + 1];
        const dataset = buf[r + 2];
        let len = buf.readUInt16BE(r + 3);
        let dataAt = r + 5;
        if (len & 0x8000) { // extended dataset length
          const lenBytes = len & 0x7fff;
          if (dataAt + lenBytes > limit) break;
          len = 0;
          for (let i = 0; i < lenBytes; i += 1) len = len * 256 + buf[dataAt + i];
          dataAt += lenBytes;
        }
        if (record === 2 && IPTC_LOCATION_DATASETS.has(dataset) && len > 0) return true;
        r = dataAt + len;
      }
    }
    p = q + size + (size % 2); // data padded to even
  }
  return false;
}

// ----------------------------------------------------------------------- JPEG

const EXIF_ID = 'Exif\0\0';
const XMP_ID = 'http://ns.adobe.com/xap/1.0/\0';
const XMP_EXT_ID = 'http://ns.adobe.com/xmp/extension/\0';
const PHOTOSHOP_ID = 'Photoshop 3.0\0';

/**
 * Walk JPEG markers. Returns { segments, kinds, orientation }.
 * Each segment: { marker, at, length, payloadAt, payloadEnd, id, kinds }
 * where `at` is the 0xFF byte and `length` the full marker+length+payload span.
 */
export function readJpegSegments(buf) {
  if (buf.length < 4 || buf.readUInt16BE(0) !== 0xffd8) return null;
  const segments = [];
  const kinds = new Set();
  let orientation = null;
  let p = 2;
  while (p + 4 <= buf.length) {
    if (buf[p] !== 0xff) break;
    let marker = buf[p + 1];
    while (marker === 0xff && p + 2 < buf.length) { p += 1; marker = buf[p + 1]; } // fill bytes
    if (marker === 0xd9) break; // EOI
    if (marker === 0xda) { segments.push({ marker, at: p, length: buf.length - p, scan: true }); break; }
    if (marker >= 0xd0 && marker <= 0xd8) { p += 2; continue; } // standalone
    const size = buf.readUInt16BE(p + 2);
    if (size < 2 || p + 2 + size > buf.length) break;
    const payloadAt = p + 4;
    const payloadEnd = p + 2 + size;
    const seg = { marker, at: p, length: 2 + size, payloadAt, payloadEnd, id: null, kinds: [] };
    const head = buf.toString('latin1', payloadAt, Math.min(payloadEnd, payloadAt + 40));
    if (marker === 0xe1 && head.startsWith(EXIF_ID)) {
      seg.id = 'exif';
      const t = tiffKinds(buf, payloadAt + EXIF_ID.length);
      seg.kinds = t.kinds;
      if (orientation === null) orientation = t.orientation;
    } else if (marker === 0xe1 && (head.startsWith(XMP_ID) || head.startsWith(XMP_EXT_ID))) {
      seg.id = head.startsWith(XMP_ID) ? 'xmp' : 'xmp-extension';
      seg.kinds = textLocationKinds(buf, payloadAt, payloadEnd);
    } else if (marker === 0xed && head.startsWith(PHOTOSHOP_ID)) {
      seg.id = 'photoshop-irb';
      const irbAt = payloadAt + PHOTOSHOP_ID.length;
      if (iptcLocationInIrb(buf, irbAt, payloadEnd)) seg.kinds = ['iptc-location'];
    } else if (marker === 0xe2 && head.startsWith('ICC_PROFILE\0')) {
      seg.id = 'icc';
    }
    for (const k of seg.kinds) kinds.add(k);
    segments.push(seg);
    p = payloadEnd;
  }
  return { segments, kinds: [...kinds], orientation };
}

// ------------------------------------------------------------------------ PNG

const PNG_SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
// Keywords that NAME a place by themselves, so the key alone is enough. An
// `XML:com.adobe.xmp` chunk is NOT in this list: vector-export logos carry a big
// Illustrator XMP packet with no place fields at all, and flagging the keyword
// would make the gate red on every one of them. XMP is judged on its content.
const PNG_TEXT_LOCATION_KEYS = /^(?:GPS|Geo|Location|Sub-?location|City|State|Province|Country)/iu;

/** Decode a PNG tEXt/zTXt/iTXt payload to its text, inflating when compressed. */
function pngTextValue(buf, type, dataAt, dataEnd) {
  const nul = buf.indexOf(0, dataAt);
  if (nul < 0 || nul >= dataEnd) return { key: '', text: '' };
  const key = buf.toString('latin1', dataAt, nul);
  let p = nul + 1;
  let compressed = false;
  if (type === 'zTXt') {
    p += 1; // compression method
    compressed = true;
  } else if (type === 'iTXt') {
    compressed = buf[p] === 1;
    p += 2; // compression flag + method
    for (let i = 0; i < 2; i += 1) { // language tag, translated keyword
      const z = buf.indexOf(0, p);
      if (z < 0 || z >= dataEnd) return { key, text: '' };
      p = z + 1;
    }
  }
  const raw = buf.subarray(p, dataEnd);
  if (!compressed) return { key, text: raw.toString('utf8') };
  try {
    return { key, text: zlib.inflateSync(raw).toString('utf8') };
  } catch {
    // Undecodable payload: fall back to the raw bytes so a needle in a
    // stored/uncompressed block is still seen rather than silently skipped.
    return { key, text: raw.toString('latin1'), inflateFailed: true };
  }
}

/** Walk PNG chunks. Each: { type, at, length (whole chunk), dataAt, dataEnd, kinds }. */
export function readPngChunks(buf) {
  if (buf.length < 8 || !buf.subarray(0, 8).equals(PNG_SIG)) return null;
  const chunks = [];
  const kinds = new Set();
  let orientation = null;
  let p = 8;
  while (p + 12 <= buf.length) {
    const len = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    const dataAt = p + 8;
    const dataEnd = dataAt + len;
    if (len > buf.length || dataEnd + 4 > buf.length) break;
    const chunk = { type, at: p, length: 12 + len, dataAt, dataEnd, kinds: [] };
    if (type === 'eXIf') {
      const t = tiffKinds(buf, dataAt);
      chunk.kinds = t.kinds;
      if (orientation === null) orientation = t.orientation;
    } else if (type === 'tEXt' || type === 'zTXt' || type === 'iTXt') {
      const { key, text } = pngTextValue(buf, type, dataAt, dataEnd);
      chunk.key = key;
      if (PNG_TEXT_LOCATION_KEYS.test(key)) chunk.kinds = ['png-text-location'];
      else if (TEXT_NEEDLES.some((needle) => text.includes(needle))) chunk.kinds = ['xmp-location'];
    }
    for (const k of chunk.kinds) kinds.add(k);
    chunks.push(chunk);
    if (type === 'IEND') break;
    p = dataEnd + 4;
  }
  return { chunks, kinds: [...kinds], orientation };
}

// ----------------------------------------------------------------------- WebP

/** Walk a RIFF/WEBP container. Each chunk: { type, at, length, dataAt, dataEnd, kinds }. */
export function readWebpChunks(buf) {
  if (buf.length < 16) return null;
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WEBP') return null;
  const chunks = [];
  const kinds = new Set();
  let orientation = null;
  const riffEnd = Math.min(buf.length, 8 + buf.readUInt32LE(4));
  let p = 12;
  while (p + 8 <= riffEnd) {
    const type = buf.toString('latin1', p, p + 4);
    const len = buf.readUInt32LE(p + 4);
    const dataAt = p + 8;
    const dataEnd = dataAt + len;
    if (dataEnd > buf.length) break;
    const chunk = { type, at: p, length: 8 + len + (len % 2), dataAt, dataEnd, kinds: [] };
    if (type === 'EXIF') {
      // Some writers prefix the Exif identifier even inside the chunk.
      const skip = buf.toString('latin1', dataAt, Math.min(dataEnd, dataAt + 6)) === EXIF_ID ? EXIF_ID.length : 0;
      const t = tiffKinds(buf, dataAt + skip);
      chunk.kinds = t.kinds;
      if (orientation === null) orientation = t.orientation;
    } else if (type === 'XMP ') {
      chunk.kinds = textLocationKinds(buf, dataAt, dataEnd);
    }
    for (const k of chunk.kinds) kinds.add(k);
    chunks.push(chunk);
    p = dataAt + len + (len % 2); // chunks are padded to even
  }
  return { chunks, kinds: [...kinds], orientation };
}

// ------------------------------------------------------------- AVIF / HEIF

/**
 * Walk ISOBMFF boxes at [start,end). Returns [{ type, at, size, dataAt, dataEnd }].
 * Handles 64-bit sizes and size==0 (to end of parent).
 */
export function readIsoBoxes(buf, start = 0, end = buf.length) {
  const boxes = [];
  let p = start;
  while (p + 8 <= end) {
    let size = buf.readUInt32BE(p);
    const type = buf.toString('latin1', p + 4, p + 8);
    let dataAt = p + 8;
    if (size === 1) {
      if (p + 16 > end) break;
      const hi = buf.readUInt32BE(p + 8);
      const lo = buf.readUInt32BE(p + 12);
      size = hi * 2 ** 32 + lo;
      dataAt = p + 16;
    } else if (size === 0) {
      size = end - p;
    }
    if (size < 8 || p + size > end) break;
    boxes.push({ type, at: p, size, dataAt, dataEnd: p + size });
    p += size;
  }
  return boxes;
}

function findBox(buf, boxes, type) {
  return boxes.find((b) => b.type === type) || null;
}

/** Parse iinf → Map(itemId → { type, contentType }). */
function parseIinf(buf, box) {
  const version = buf[box.dataAt];
  let p = box.dataAt + 4;
  let count;
  if (version === 0) { count = buf.readUInt16BE(p); p += 2; } else { count = buf.readUInt32BE(p); p += 4; }
  const items = new Map();
  for (const infe of readIsoBoxes(buf, p, box.dataEnd)) {
    if (infe.type !== 'infe' || count-- <= -1) continue;
    const v = buf[infe.dataAt];
    let q = infe.dataAt + 4;
    let id;
    if (v < 2) { id = buf.readUInt16BE(q); q += 2 + 2 + 2; /* id, protection, (name...) */ }
    else {
      id = v === 2 ? buf.readUInt16BE(q) : buf.readUInt32BE(q);
      q += v === 2 ? 2 : 4;
      q += 2; // protection index
      const itemType = buf.toString('latin1', q, q + 4);
      q += 4;
      const nameEnd = buf.indexOf(0, q);
      let contentType = null;
      if (itemType === 'mime' && nameEnd > -1 && nameEnd < infe.dataEnd) {
        const ctEnd = buf.indexOf(0, nameEnd + 1);
        if (ctEnd > -1 && ctEnd < infe.dataEnd) contentType = buf.toString('latin1', nameEnd + 1, ctEnd);
      }
      items.set(id, { type: itemType, contentType });
      continue;
    }
    items.set(id, { type: null, contentType: null });
  }
  return items;
}

/** Parse iloc → Map(itemId → { constructionMethod, extents: [{offset,length}] }). */
function parseIloc(buf, box) {
  const version = buf[box.dataAt];
  let p = box.dataAt + 4;
  const sizes = buf[p];
  const offsetSize = sizes >> 4;
  const lengthSize = sizes & 0x0f;
  const sizes2 = buf[p + 1];
  const baseOffsetSize = sizes2 >> 4;
  const indexSize = version === 1 || version === 2 ? sizes2 & 0x0f : 0;
  p += 2;
  let count;
  if (version < 2) { count = buf.readUInt16BE(p); p += 2; } else { count = buf.readUInt32BE(p); p += 4; }
  const readN = (at, n) => {
    let v = 0;
    for (let i = 0; i < n; i += 1) v = v * 256 + buf[at + i];
    return v;
  };
  const out = new Map();
  for (let i = 0; i < count && p < box.dataEnd; i += 1) {
    let id;
    if (version < 2) { id = buf.readUInt16BE(p); p += 2; } else { id = buf.readUInt32BE(p); p += 4; }
    let constructionMethod = 0;
    if (version === 1 || version === 2) { constructionMethod = buf.readUInt16BE(p) & 0x0f; p += 2; }
    p += 2; // data_reference_index
    const baseOffset = readN(p, baseOffsetSize);
    p += baseOffsetSize;
    const extentCount = buf.readUInt16BE(p);
    p += 2;
    const extents = [];
    for (let e = 0; e < extentCount; e += 1) {
      p += indexSize;
      const offset = readN(p, offsetSize);
      p += offsetSize;
      const length = readN(p, lengthSize);
      p += lengthSize;
      extents.push({ offset: baseOffset + offset, length });
    }
    out.set(id, { constructionMethod, extents });
  }
  return out;
}

/**
 * Locate Exif and XMP items in an ISOBMFF (AVIF/HEIF) file.
 * Returns { items: [{ kind, itemId, extents, kinds }], kinds, orientation } or null.
 */
export function readIsoMetadataItems(buf) {
  const top = readIsoBoxes(buf);
  if (!top.length || top[0].type !== 'ftyp') return null;
  const meta = findBox(buf, top, 'meta');
  if (!meta) return { items: [], kinds: [], orientation: null };
  const metaBoxes = readIsoBoxes(buf, meta.dataAt + 4, meta.dataEnd); // meta is a FullBox
  const iinf = findBox(buf, metaBoxes, 'iinf');
  const iloc = findBox(buf, metaBoxes, 'iloc');
  const idat = findBox(buf, metaBoxes, 'idat');
  if (!iinf || !iloc) return { items: [], kinds: [], orientation: null };
  const infos = parseIinf(buf, iinf);
  const locs = parseIloc(buf, iloc);
  const items = [];
  const kinds = new Set();
  let orientation = null;
  for (const [id, info] of infos) {
    const isExif = info.type === 'Exif';
    const isXmp = info.type === 'mime' && /xmp|rdf\+xml/i.test(info.contentType || '');
    if (!isExif && !isXmp) continue;
    const loc = locs.get(id);
    if (!loc) continue;
    // construction_method 0 = offset into the file; 1 = offset into idat.
    const base = loc.constructionMethod === 1 ? (idat ? idat.dataAt : null) : 0;
    if (base === null || loc.constructionMethod > 1) continue;
    const resolved = loc.extents
      .map((x) => ({ at: base + x.offset, end: base + x.offset + x.length }))
      .filter((x) => x.end <= buf.length);
    if (!resolved.length) continue;
    const payload = resolved.length === 1
      ? buf.subarray(resolved[0].at, resolved[0].end)
      : Buffer.concat(resolved.map((x) => buf.subarray(x.at, x.end)));
    const item = { kind: isExif ? 'exif' : 'xmp', itemId: id, extents: resolved, kinds: [] };
    if (isExif) {
      // ISO/IEC 23008-12: 4-byte exif_tiff_header_offset precedes the TIFF header.
      const headerOffset = payload.length >= 4 ? payload.readUInt32BE(0) : 0;
      for (const at of [4 + headerOffset, 4, 0]) {
        const t = tiffKinds(payload, at);
        if (t.kinds.length || t.orientation !== null) {
          item.kinds = t.kinds;
          if (orientation === null) orientation = t.orientation;
          break;
        }
      }
    } else {
      item.kinds = textLocationKinds(payload);
    }
    for (const k of item.kinds) kinds.add(k);
    items.push(item);
  }
  return { items, kinds: [...kinds], orientation };
}

// -------------------------------------------------- whole-file safety scan

/**
 * Format-agnostic sweep: any byte position that parses as a TIFF header whose
 * IFDs carry GPS coordinates, plus any XMP location attribute name anywhere in
 * the file. Catches metadata parked in a box/chunk this code does not model.
 */
export function byteScanKinds(buf) {
  const kinds = new Set();
  for (const sig of [Buffer.from('II\x2a\x00', 'latin1'), Buffer.from('MM\x00\x2a', 'latin1')]) {
    let from = 0;
    for (;;) {
      const at = buf.indexOf(sig, from);
      if (at < 0) break;
      const t = parseTiff(buf, at);
      if (t?.gps === 'full') kinds.add('exif-gps');
      else if (t?.gps === 'partial') kinds.add('exif-gps-partial');
      from = at + 1;
    }
  }
  for (const k of textLocationKinds(buf)) kinds.add(k);
  return [...kinds];
}

// ----------------------------------------------------------------- top level

export const SUPPORTED_EXTENSIONS = ['jpg', 'jpeg', 'png', 'webp', 'avif', 'gif', 'heic', 'heif'];

/**
 * Scan one image buffer.
 * @returns {{ container: string, kinds: string[], orientation: number|null,
 *             locationKinds: string[], parsed: boolean }}
 *   `locationKinds` lists only the kinds that identify a PLACE. A GPS IFD with no
 *   coordinates ('exif-gps-partial') is reported in `kinds` but is not a blocker.
 */
export function scanImage(buf) {
  let container = 'unknown';
  let parsed = false;
  const kinds = new Set();
  let orientation = null;

  const jpeg = readJpegSegments(buf);
  const png = jpeg ? null : readPngChunks(buf);
  const webp = jpeg || png ? null : readWebpChunks(buf);
  const iso = jpeg || png || webp ? null : readIsoMetadataItems(buf);
  const result = jpeg || png || webp || iso;
  if (jpeg) container = 'jpeg';
  else if (png) container = 'png';
  else if (webp) container = 'webp';
  else if (iso) container = 'isobmff';
  if (result) {
    parsed = true;
    for (const k of result.kinds) kinds.add(k);
    orientation = result.orientation;
  }
  for (const k of byteScanKinds(buf)) kinds.add(k);

  const all = [...kinds].sort();
  return {
    container,
    parsed,
    kinds: all,
    orientation,
    locationKinds: all.filter((k) => k !== 'exif-gps-partial'),
  };
}
