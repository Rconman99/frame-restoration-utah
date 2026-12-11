#!/usr/bin/env node
/**
 * Entity-consistency gate for Frame Roofing Utah (AEO Pillar 2).
 *
 * AI engines only resolve a citation to ONE business when its identity links
 * agree across every page (and the third-party directories). This asserts that
 * every locations/*.html primary RoofingContractor node carries hasMap + sameAs
 * EXACTLY matching the keystone in data/route-factory/business.json -> entity_links,
 * or a complete per-location override for a separately verified GBP identity.
 * Drift (a page missing them, a stray/altered URL, a missing profile) = block.
 *
 * Checks (BLOCK in --strict):
 *   1. PRESENT      — primary RoofingContractor node has hasMap + sameAs.
 *   2. HASMAP-MATCH — hasMap === keystone.hasMap.
 *   3. SAMEAS-MATCH — sameAs set === keystone.sameAs set (no missing, no extras).
 *   4. NO-SHARE-PIN — no tracked file carries a map-app share/coordinate pin link.
 *
 * Why 4: an Apple Maps share link that resolved to a private pin rather than a
 * business listing was published in sameAs across ~83 files (removed 2026-12-01).
 * A share pin is not an identity profile and must never be a public citation, so
 * this blocks it repo-wide — pages, generators, configs, ledgers and docs alike —
 * not just in the location pages checks 1-3 cover.
 *
 * Default INFORMATIONAL (exit 0). --strict exits 1 on blockers — how CI runs it.
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

const repo = process.cwd();
const strict = process.argv.includes('--strict');
const { entity_links: keystone } = JSON.parse(fs.readFileSync(path.join(repo, 'data/route-factory/business.json'), 'utf8'));
const wantMap = keystone?.hasMap;
const wantSame = new Set(keystone?.sameAs || []);
// A page with a separately verified GBP identity may override BOTH hasMap and
// sameAs. Keeping this as one complete override prevents a second profile from
// inheriting the Heber listing/directory graph by accident.
const locationOverrides = keystone?.location_overrides || {};

function jsonLdBlocks(html) {
  const out = [];
  const re = /<script[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  while ((m = re.exec(html))) { try { out.push(JSON.parse(m[1])); } catch { /* jsonld-validity owns parse errors */ } }
  return out;
}
// find the primary RoofingContractor node (the LocalBusiness — has address/telephone)
function findPrimary(node) {
  if (Array.isArray(node)) { for (const n of node) { const r = findPrimary(n); if (r) return r; } return null; }
  if (!node || typeof node !== 'object') return null;
  const t = node['@type'];
  const ts = Array.isArray(t) ? t : [t];
  if (ts.includes('RoofingContractor') && (node.telephone || node.address)) return node;
  for (const v of Object.values(node)) { if (v && typeof v === 'object') { const r = findPrimary(v); if (r) return r; } }
  return null;
}

const files = fs.readdirSync(path.join(repo, 'locations')).filter((f) => f.endsWith('.html')).sort();
const blockers = [];

for (const f of files) {
  const html = fs.readFileSync(path.join(repo, 'locations', f), 'utf8');
  let node = null;
  for (const b of jsonLdBlocks(html)) { node = findPrimary(b); if (node) break; }
  if (!node) { blockers.push({ file: f, detail: 'no primary RoofingContractor node found' }); continue; }

  const override = locationOverrides[f] || {};
  const wantMapFor = override.hasMap || wantMap;
  const wantSameFor = new Set(override.sameAs || [...wantSame]);
  if (!node.hasMap) blockers.push({ file: f, detail: 'missing hasMap' });
  else if (node.hasMap !== wantMapFor) blockers.push({ file: f, detail: `hasMap "${node.hasMap}" != expected "${wantMapFor}"` });

  const same = Array.isArray(node.sameAs) ? node.sameAs : (node.sameAs ? [node.sameAs] : null);
  if (!same) { blockers.push({ file: f, detail: 'missing sameAs' }); continue; }
  const have = new Set(same);
  const missing = [...wantSameFor].filter((u) => !have.has(u));
  const extra = [...have].filter((u) => !wantSameFor.has(u));
  if (missing.length) blockers.push({ file: f, detail: `sameAs missing: ${missing.join(', ')}` });
  if (extra.length) blockers.push({ file: f, detail: `sameAs has non-canonical entries: ${extra.join(', ')}` });
}

// --- NO-SHARE-PIN: repo-wide scan for map-app share/coordinate pin links ---
// The needles are assembled from parts so this gate never matches its own source
// (a literal would make `git grep` for the forbidden string flag this file).
const MAP_PIN_HOST = ['maps', 'apple'].join('.');
const SHARE_PIN_NEEDLES = [
  `${MAP_PIN_HOST}/p/`,
  `${MAP_PIN_HOST}.com/place?coordinate`,
];
// git grep is the scan engine: it only looks at tracked files (what actually
// ships / is public) and skips node_modules, build output and untracked scratch.
const grep = spawnSync(
  'git',
  ['grep', '-I', '-l', '-F', ...SHARE_PIN_NEEDLES.flatMap((n) => ['-e', n]), '--', '.'],
  { cwd: repo, encoding: 'utf8' },
);
// exit 0 = matches found, 1 = no matches (clean); anything else is a real error.
if (grep.status !== 0 && grep.status !== 1) {
  blockers.push({ file: '(repo scan)', detail: `share-pin scan failed to run: ${(grep.stderr || '').trim() || `git exit ${grep.status}`}` });
} else {
  for (const hit of (grep.stdout || '').split('\n').map((s) => s.trim()).filter(Boolean)) {
    blockers.push({ file: hit, detail: 'carries a map-app share/coordinate pin link — a share pin is a private location, not a business listing; use the verified profile URL instead' });
  }
}

console.log('\n=== Entity consistency (hasMap + sameAs) ===');
console.log(`audited ${files.length} location pages · keystone: ${wantSame.size} sameAs + hasMap · overrides: ${Object.keys(locationOverrides).length}`);
console.log(`no-share-pin scan: ${SHARE_PIN_NEEDLES.length} forbidden link forms checked across tracked files`);
if (blockers.length === 0) { console.log('✓ all pages match the business.json keystone · no share-pin links tracked'); process.exit(0); }
console.log(`${strict ? '🚨' : '⚠'} ${blockers.length} blocker(s)${strict ? '' : ' (informational)'}:`);
for (const b of blockers.slice(0, 50)) console.log(`    ${b.file}: ${b.detail}`);
if (blockers.length > 50) console.log(`    …and ${blockers.length - 50} more`);
process.exit(strict ? 1 : 0);
