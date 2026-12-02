#!/usr/bin/env node
/**
 * Image location-metadata gate for Frame Roofing Utah (privacy, 2026-12-01).
 *
 * Vercel serves this repo as files, so every tracked image is a published image.
 * A photo straight off a phone or drone carries the camera's GPS fix in its Exif,
 * which pinpoints the private address it was taken at — a customer's house, or the
 * owner's. Project and city photos shipped with that fix intact.
 *
 * This gate scans every tracked image for embedded LOCATION metadata:
 *   - EXIF GPS IFD (0x8825) carrying latitude/longitude
 *   - XMP packets with exif:GPS* / Iptc4xmpCore / Iptc4xmpExt / photoshop place fields
 *   - IPTC IIM place datasets (JPEG APP13 Photoshop IRB)
 * across JPEG, PNG, WebP and AVIF/HEIF containers, plus a whole-file byte sweep
 * for metadata parked somewhere the container parsers do not model.
 *
 * It prints PATHS AND COUNTS ONLY. No coordinate is ever read as a number,
 * logged, or written anywhere — the parser deliberately records only which kind
 * of field was present. Keep it that way.
 *
 * Exit 1 on any file with location metadata — that is how CI runs it. Reached in
 * CI by the compliance-gate "Sitemap static asset integrity" and "Public SEO
 * surface drift" jobs, both of which run scripts/audit-static-assets.mjs.
 *
 * Usage:
 *   node scripts/audit-image-location-metadata.mjs [--json] [--limits] [paths...]
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { scanImage, SUPPORTED_EXTENSIONS, LIMITS } from './lib/image-location-metadata.mjs';

const repo = process.cwd();
const argv = process.argv.slice(2);
const asJson = argv.includes('--json');
const showLimits = argv.includes('--limits');
const explicit = argv.filter((a) => !a.startsWith('--'));

const extensionPattern = new RegExp(`\\.(?:${SUPPORTED_EXTENSIONS.join('|')})$`, 'iu');

/** Tracked image paths. git ls-files = exactly what ships, no scratch files. */
function trackedImages() {
  const ls = spawnSync('git', ['ls-files', '-z'], { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
  if (ls.status !== 0) {
    throw new Error(`git ls-files failed: ${(ls.stderr || '').trim() || `exit ${ls.status}`}`);
  }
  return ls.stdout.split('\0').filter((f) => f && extensionPattern.test(f)).sort();
}

const files = explicit.length ? explicit : trackedImages();
const findings = [];
const unreadable = [];
const unparsed = [];
let scanned = 0;

for (const rel of files) {
  const abs = path.resolve(repo, rel);
  let buf;
  try {
    buf = fs.readFileSync(abs);
  } catch (error) {
    unreadable.push({ file: rel, detail: error.code || 'read failed' });
    continue;
  }
  scanned += 1;
  const scan = scanImage(buf);
  if (!scan.parsed) unparsed.push(rel);
  if (scan.locationKinds.length) {
    findings.push({ file: rel, container: scan.container, kinds: scan.locationKinds, orientation: scan.orientation });
  }
}

const byFormat = {};
for (const f of findings) {
  const ext = path.extname(f.file).slice(1).toLowerCase();
  byFormat[ext] = (byFormat[ext] || 0) + 1;
}
const kindCounts = {};
for (const f of findings) for (const k of f.kinds) kindCounts[k] = (kindCounts[k] || 0) + 1;

if (asJson) {
  console.log(JSON.stringify({
    scanned,
    affected: findings.length,
    by_format: byFormat,
    by_kind: kindCounts,
    // Paths and field KINDS only — never a coordinate, address or place name.
    files: findings.map(({ file, container, kinds, orientation }) => ({ file, container, kinds, orientation })),
    unreadable,
    unparsed_containers: unparsed,
    limits: showLimits ? LIMITS : undefined,
  }, null, 2));
} else {
  console.log('\n=== Image location metadata (privacy) ===');
  console.log(`scanned ${scanned} tracked image(s) · extensions: ${SUPPORTED_EXTENSIONS.join(', ')}`);
  if (unparsed.length) console.log(`note: ${unparsed.length} file(s) matched no known container; byte-sweep only`);
  if (findings.length === 0 && !unreadable.length) {
    console.log('✓ no embedded location metadata found');
  } else {
    console.log(`🚨 ${findings.length} file(s) carry embedded location metadata`);
    console.log(`    by format: ${Object.entries(byFormat).map(([k, v]) => `${k}=${v}`).join(' · ') || 'none'}`);
    console.log(`    by field:  ${Object.entries(kindCounts).map(([k, v]) => `${k}=${v}`).join(' · ') || 'none'}`);
    for (const f of findings) {
      console.log(`    ${f.file} [${f.container}] ${f.kinds.join(',')}${f.orientation !== null && f.orientation !== 1 ? ` orientation=${f.orientation}` : ''}`);
    }
    for (const u of unreadable) console.log(`    ${u.file}: ${u.detail}`);
    console.log('\n    Values are never printed. Strip with: node scripts/strip-image-location-metadata.mjs --write');
  }
  if (showLimits) {
    console.log('\nDetection limits:');
    for (const l of LIMITS) console.log(`  - ${l}`);
  }
}

process.exit(findings.length || unreadable.length ? 1 : 0);
