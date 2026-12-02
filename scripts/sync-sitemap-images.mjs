#!/usr/bin/env node
/**
 * Keep the Google image-sitemap entries in sitemap.xml synchronized with the
 * photographs the pages actually show.
 *
 * sitemap.xml is hand-maintained in this repo apart from one writer:
 * scripts/blog-publish.py appends a <url> block per published post. So
 * `npm run sync:sitemap-images` rewrites the file, and blog-publish calls that
 * same --write right after it edits the sitemap.
 *
 * WHAT --check FAILS ON, AND WHY IT IS NOT FAIL-ON-DRIFT:
 *
 * The "Approve to publish" PRs blog-publish produces are opened by
 * app/github-actions, which does not trigger the compliance gate. A check that
 * failed on merely-incomplete entries would therefore go red on main AFTER such
 * a PR merged — taking the push gate, the production deploy gate and every
 * later PR with it, for a sitemap that is still perfectly valid. Incomplete
 * image entries cost nothing: Google indexes the pages exactly as before and
 * finds the photos on its next crawl.
 *
 * So --check fails only on a real defect — something that is wrong, not merely
 * behind:
 *   - sitemap.xml is structurally broken, or a <url> has no <loc>
 *   - a listed image does not exist, is not tracked, is excluded from the
 *     deployment by .vercelignore, or is blocked by robots.txt
 *   - a listed image points at another host
 *   - a deprecated image tag (caption/title/geo_location/license) is present
 *   - a sitemap size, URL-count or images-per-URL limit is exceeded
 * and warns, exiting 0, when entries are simply incomplete or stale relative to
 * the pages. --strict restores fail-on-any-drift for local use.
 *
 * It touches ONLY the image entries. <loc>, <lastmod>, <changefreq> and
 * <priority> are never read for their value, never reordered and never
 * rewritten, and no HTML page or image file is modified.
 *
 * Only <image:loc> is emitted. image:caption, image:title, image:geo_location
 * and image:license are deprecated by Google, and geo_location would publish a
 * claim about where a photo was taken.
 *
 * Every URL it emits must exist as a tracked file, must be deployable (not
 * excluded by .vercelignore) and must not be blocked by robots.txt — a crawler
 * cannot fetch what Vercel does not serve, and advertising it would be a lie.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  absoluteImageUrl,
  contentImagesForPage,
  resolveSiteImage,
  robotsBlocks,
  robotsDisallowRules,
} from "./lib/sitemap-images.mjs";

// --root points the audit at another checkout. Only scripts/lib/sitemap-images.test.mjs
// uses it, to drive this script against a throwaway repository.
const rootFlag = process.argv.indexOf("--root");
const root = rootFlag === -1
  ? path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..")
  : path.resolve(process.argv[rootFlag + 1] ?? ".");
const write = process.argv.includes("--write");
const strict = process.argv.includes("--strict");
const json = process.argv.includes("--json");
const IMAGE_NS = "http://www.google.com/schemas/sitemap-image/1.1";
const DEPRECATED_TAGS = ["image:caption", "image:title", "image:geo_location", "image:license"];

// Sitemap protocol limits, plus Google's image-extension limit.
const MAX_URLS = 50_000;
const MAX_BYTES = 50 * 1024 * 1024;
const MAX_IMAGES_PER_URL = 1_000;

const failures = [];

/** The local file Vercel serves for a sitemap URL. Same resolution order as scripts/audit-static-assets.mjs. */
function localPageForUrl(value) {
  const url = new URL(value);
  const rel = decodeURIComponent(url.pathname).replace(/^\/+|\/+$/gu, "");
  const candidates = rel ? [`${rel}.html`, `${rel}/index.html`, rel] : ["index.html"];
  return candidates.find((candidate) => fs.existsSync(path.join(root, candidate)));
}

/**
 * Evaluate .vercelignore with Git's own ignore engine in a disposable repo, so
 * globstar and parent-negation semantics match Vercel's. Same technique as
 * scripts/audit-static-assets.mjs; kept here so this script stands alone.
 */
function ignoredDeploymentFiles(files) {
  files = [...new Set(files)];
  if (!files.length) return new Set();
  const fixture = fs.mkdtempSync(path.join(os.tmpdir(), "frame-sitemap-ignore-"));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[key];
  try {
    execFileSync("git", ["init", "--quiet", "--template=", fixture], { env });
    fs.copyFileSync(path.join(root, ".vercelignore"), path.join(fixture, ".gitignore"));
    const result = spawnSync("git", ["-C", fixture, "-c", `core.excludesFile=${os.devNull}`,
      "-c", "core.ignoreCase=false", "check-ignore", "--no-index", "--stdin", "-z"], {
      input: `${files.join("\0")}\0`, encoding: "utf8", env,
    });
    if (result.error || ![0, 1].includes(result.status)) {
      throw new Error(`Deployment ignore evaluation failed: ${result.error?.message || result.stderr}`);
    }
    return new Set(result.stdout.split("\0").filter(Boolean));
  } finally {
    fs.rmSync(fixture, { recursive: true, force: true });
  }
}

function trackedFiles() {
  const ls = spawnSync("git", ["ls-files", "-z"], {
    cwd: root, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
  });
  if (ls.status !== 0) {
    throw new Error(`git ls-files failed: ${(ls.stderr || "").trim() || `exit ${ls.status}`}`);
  }
  return new Set(ls.stdout.split("\0").filter(Boolean));
}

/**
 * Strip any image entries already in a <url> block, leaving its other children
 * and the indentation of its own </url> untouched (so a re-run reproduces the
 * same bytes).
 */
function stripImageEntries(block) {
  return block.replace(/[ \t]*<image:image>[\s\S]*?<\/image:image>[ \t]*(?:\r?\n)?/gu, "");
}

/** Render image entries using the block's own indentation. */
function renderImageEntries(block, urls) {
  if (!urls.length) return "";
  const multiline = block.includes("\n");
  if (!multiline) {
    return urls.map((url) => `<image:image><image:loc>${url}</image:loc></image:image>`).join("");
  }
  const childIndent = /\n([ \t]+)</u.exec(block)?.[1] ?? "    ";
  return urls
    .map((url) => `${childIndent}<image:image>\n${childIndent}  <image:loc>${url}</image:loc>\n${childIndent}</image:image>\n`)
    .join("");
}

const sitemapPath = path.join(root, "sitemap.xml");
const original = fs.readFileSync(sitemapPath, "utf8");
const tracked = trackedFiles();
const robotsRules = robotsDisallowRules(fs.readFileSync(path.join(root, "robots.txt"), "utf8"));

// --- structural sanity, without a parser dependency --------------------------
for (const [open, close] of [["<urlset", "</urlset>"], ["<url>", "</url>"],
  ["<image:image>", "</image:image>"], ["<image:loc>", "</image:loc>"]]) {
  const opens = original.split(open).length - 1;
  const closes = original.split(close).length - 1;
  if (opens !== closes) {
    failures.push(`sitemap.xml is malformed: ${opens} ${open} but ${closes} ${close}`);
  }
}
for (const tag of DEPRECATED_TAGS) {
  if (original.includes(`<${tag}`)) {
    failures.push(`sitemap.xml carries the deprecated tag <${tag}> — Google ignores it, and geo_location would claim where a photo was taken`);
  }
}

// --- collect, per sitemap URL, the photographs its page shows -----------------
const blocks = [...original.matchAll(/<url>[\s\S]*?<\/url>/gu)];
const perUrl = [];
const wanted = new Set();
const listed = new Set();

for (const match of blocks) {
  const block = match[0];
  const loc = /<loc>\s*([^<]+?)\s*<\/loc>/u.exec(block)?.[1];
  if (!loc) {
    failures.push("sitemap.xml contains a <url> block with no <loc>");
    perUrl.push({ block: match, images: [], existing: [] });
    continue;
  }

  // What the file already lists for this URL, so a bad entry is caught even
  // when nothing about the page changed.
  const existing = [];
  for (const entry of block.matchAll(/<image:loc>\s*([^<]+?)\s*<\/image:loc>/gu)) {
    const value = entry[1];
    existing.push(value);
    const rel = resolveSiteImage(value, "index.html");
    if (!rel) failures.push(`${loc} lists an image that is not on this site: ${value}`);
    else listed.add(rel);
  }

  const page = localPageForUrl(loc);
  if (!page) {
    failures.push(`${loc} has no local page file`);
    perUrl.push({ block: match, loc, images: [], existing });
    continue;
  }
  const html = fs.readFileSync(path.join(root, page), "utf8");
  const images = contentImagesForPage(html, page);
  for (const rel of images) wanted.add(rel);
  perUrl.push({ block: match, loc, page, images, existing });
}

// --- every image, listed or about to be, must exist, be tracked, be deployed
// --- and be crawlable. A photo Vercel does not serve is a broken promise.
const checked = new Set([...wanted, ...listed]);
const ignored = ignoredDeploymentFiles([...checked]);
for (const rel of [...checked].sort()) {
  if (!tracked.has(rel)) failures.push(`image is not a tracked file: /${rel}`);
  else if (!fs.existsSync(path.join(root, rel)) || !fs.statSync(path.join(root, rel)).isFile()) {
    failures.push(`image is missing from the working tree: /${rel}`);
  }
  if (ignored.has(rel)) failures.push(`image is excluded from deployment by .vercelignore: /${rel}`);
  if (robotsBlocks(robotsRules, `/${rel}`)) failures.push(`image is blocked by robots.txt: /${rel}`);
}
for (const entry of perUrl) {
  const most = Math.max(entry.images.length, entry.existing?.length ?? 0);
  if (most > MAX_IMAGES_PER_URL) {
    failures.push(`${entry.loc} lists ${most} images, over Google's ${MAX_IMAGES_PER_URL} per URL`);
  }
}
if (blocks.length > MAX_URLS) failures.push(`sitemap.xml holds ${blocks.length} URLs, over the ${MAX_URLS} limit`);

// --- rebuild the file --------------------------------------------------------
let rebuilt = "";
let cursor = 0;
for (const entry of perUrl) {
  const { block } = entry;
  rebuilt += original.slice(cursor, block.index);
  cursor = block.index + block[0].length;

  const stripped = stripImageEntries(block[0]);
  const urls = entry.images.map(absoluteImageUrl);
  const entries = renderImageEntries(block[0], urls);
  if (!entries) {
    rebuilt += stripped;
    continue;
  }
  // Insert the entries as the last children of <url>, keeping the existing
  // children byte-identical and reusing the indentation of this block's </url>.
  const close = stripped.lastIndexOf("</url>");
  const before = stripped.slice(0, close);
  const closeIndent = /\n([ \t]*)$/u.exec(before)?.[1] ?? "";
  rebuilt += `${before.slice(0, before.length - closeIndent.length)}${entries}${closeIndent}</url>`;
}
rebuilt += original.slice(cursor);

// Declare the image namespace on <urlset> exactly once.
if (!new RegExp(`xmlns:image\\s*=\\s*["']${IMAGE_NS}["']`, "u").test(rebuilt)) {
  rebuilt = rebuilt.replace(/<urlset\b([^>]*)>/u, (tag, attrs) => {
    const cleaned = attrs.replace(/\s*xmlns:image\s*=\s*["'][^"']*["']/gu, "");
    return `<urlset${cleaned} xmlns:image="${IMAGE_NS}">`;
  });
}

const bytes = Buffer.byteLength(rebuilt, "utf8");
if (bytes > MAX_BYTES) failures.push(`sitemap.xml would be ${bytes} bytes, over the ${MAX_BYTES} limit`);

// --- drift: entries merely behind the pages, which is not a defect -----------
let urlsMissingEntries = 0;
let missingEntries = 0;
let staleEntries = 0;
for (const entry of perUrl) {
  const have = new Set(entry.existing ?? []);
  const want = new Set((entry.images ?? []).map(absoluteImageUrl));
  const absent = [...want].filter((url) => !have.has(url)).length;
  if (absent) urlsMissingEntries += 1;
  missingEntries += absent;
  staleEntries += [...have].filter((url) => !want.has(url)).length;
}
const drift = rebuilt !== original;

// --- report ------------------------------------------------------------------
const withImages = perUrl.filter((entry) => entry.images.length);
const totalEntries = withImages.reduce((sum, entry) => sum + entry.images.length, 0);
const summary = {
  urls: blocks.length,
  pagesWithImages: withImages.length,
  imageEntries: totalEntries,
  distinctImageFiles: wanted.size,
  bytes,
  urlsMissingEntries,
  missingEntries,
  staleEntries,
  drift,
  topPages: [...withImages]
    .sort((a, b) => b.images.length - a.images.length || a.loc.localeCompare(b.loc))
    .slice(0, 5)
    .map((entry) => ({ loc: entry.loc, images: entry.images.length })),
};

if (failures.length) {
  for (const failure of failures) console.error(`::error::${failure}`);
  console.error(`Sitemap image sync FAILED: ${failures.length} defect(s)`);
  process.exit(1);
}

if (json) console.log(JSON.stringify(summary, null, 2));

if (write) {
  if (drift) fs.writeFileSync(sitemapPath, rebuilt);
  if (!json) {
    console.log(
      `Updated sitemap.xml image entries: ${summary.imageEntries} entry/entries across ` +
      `${summary.pagesWithImages} of ${summary.urls} URL(s), ${summary.distinctImageFiles} distinct image file(s)`,
    );
    for (const page of summary.topPages) console.log(`- ${page.loc} (${page.images})`);
  }
  process.exit(0);
}

if (drift) {
  const detail = `${missingEntries} missing entry/entries across ${urlsMissingEntries} URL(s), ${staleEntries} stale entry/entries`;
  if (strict) {
    console.error(`::error::sitemap.xml image entries are out of date: ${detail}`);
    console.error("Sitemap image audit FAILED (--strict): image entries are out of date");
    console.error("Run: npm run sync:sitemap-images");
    process.exit(1);
  }
  // Not a defect: the sitemap is valid and every listed photo is real and
  // served. Google indexes the pages exactly as before and finds the rest on
  // its next crawl. Failing here would redden main for a blog post that
  // merged through a PR the compliance gate never saw.
  console.warn(`::warning::sitemap.xml image entries are behind the pages: ${detail}`);
  console.warn("Run: npm run sync:sitemap-images");
  if (!json) {
    console.log(
      `PASS sitemap images (with warning): ${summary.urls} URL(s) valid, every listed photo is tracked, ` +
      `deployed and crawlable; ${detail}`,
    );
  }
  process.exit(0);
}

if (!json) {
  console.log(
    `PASS sitemap images: ${summary.imageEntries} <image:loc> entry/entries across ` +
    `${summary.pagesWithImages} of ${summary.urls} URL(s), ${summary.distinctImageFiles} distinct image file(s), ${summary.bytes} bytes`,
  );
}
