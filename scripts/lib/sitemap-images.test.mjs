/**
 * The extraction rules behind the image entries in sitemap.xml.
 *
 * A rule that quietly stopped excluding brand marks would publish Frame's logo
 * to Google Images as a job photo; one that stopped collapsing width variants
 * would publish the same roof four times. Both are silent — the sitemap would
 * still be valid XML and CI would still be green — so the rules are pinned here.
 *
 * The missing-file case is covered by scripts/sync-sitemap-images.mjs itself:
 * this suite drives the real script against a throwaway repository, so the
 * tracked/deployed/crawlable checks are exercised, not just asserted about.
 */

import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  absoluteImageUrl,
  contentImagesForPage,
  imgSrcTokens,
  isContentImage,
  photoKey,
  resolveSiteImage,
  robotsBlocks,
  robotsDisallowRules,
} from "./sitemap-images.mjs";

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const syncScript = path.join(repoRoot, "scripts", "sync-sitemap-images.mjs");

test("a logo, a wordmark, an icon and the share card are not content photos", () => {
  for (const rel of [
    "images/logo-rc-darkblue.webp",
    "images/logo-white.png",
    "images/wordmark-white.svg",
    "images/monogram-navy-white.webp",
    "images/diamond-only.webp",
    "images/bbb-badge.webp",
    "images/og-image.jpg",
    "logo.png",
    "favicon-32.png",
    "apple-touch-icon.png",
    "icon-192.png",
  ]) {
    assert.equal(isContentImage(rel), false, rel);
  }
});

test("project, city, service, gallery and owner photos are content photos", () => {
  for (const rel of [
    "images/photos/frame-restoration-08.webp",
    "images/projects/cities/salt-lake-city-residential-reroof-2026.webp",
    "images/projects/aerial-2026-07/utah-july-2026-finished-roof-valley-wide-1200.jpg",
    "images/projects/heber-valley-crew-rooftop.webp",
    "images/services/storm-damage.webp",
    "images/landon-yokers-headshot.webp",
  ]) {
    assert.equal(isContentImage(rel), true, rel);
  }
});

test("an .svg is never a content photo, because every .svg here is a brand mark", () => {
  assert.equal(isContentImage("images/projects/cities/not-a-photo.svg"), false);
});

test("off-site sources and data URIs resolve to nothing", () => {
  for (const token of [
    "https://cdn.example.com/images/photos/roof.webp",
    "//evil.example/images/photos/roof.webp",
    "http://framerestoration.com/images/photos/roof.webp",
    "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
    "blob:https://www.framerestorationutah.com/abc",
    "",
  ]) {
    assert.equal(resolveSiteImage(token, "index.html"), null, token);
  }
});

test("this site's own absolute, root-relative and page-relative sources all resolve", () => {
  assert.equal(
    resolveSiteImage("https://www.framerestorationutah.com/images/photos/a.webp", "index.html"),
    "images/photos/a.webp",
  );
  assert.equal(resolveSiteImage("/images/photos/a.webp?v=3", "locations/ogden.html"), "images/photos/a.webp");
  assert.equal(resolveSiteImage("../images/photos/a.webp", "locations/ogden.html"), "images/photos/a.webp");
});

test("width and format variants of one photo share a key; years and sequence numbers do not", () => {
  const sameRoof = [
    "images/projects/cities/salt-lake-city-residential-reroof.webp",
    "images/projects/cities/salt-lake-city-residential-reroof-640w.webp",
    "images/projects/cities/salt-lake-city-residential-reroof-900w.webp",
    "images/projects/cities/salt-lake-city-residential-reroof.jpg",
  ].map(photoKey);
  assert.equal(new Set(sameRoof).size, 1);

  // -1200 / -1600 are widths of one drone shot.
  assert.equal(
    photoKey("images/projects/aerial-2026-07/utah-july-2026-finished-roof-mountain-close-1200.jpg"),
    photoKey("images/projects/aerial-2026-07/utah-july-2026-finished-roof-mountain-close-1600.jpg"),
  );
  // -2026 is a year, not a width: a different roof from the same city.
  assert.notEqual(
    photoKey("images/projects/cities/salt-lake-city-residential-reroof.webp"),
    photoKey("images/projects/cities/salt-lake-city-residential-reroof-2026.webp"),
  );
  // -1 / -2 number two distinct storm photos.
  assert.notEqual(
    photoKey("images/projects/cities/sandy-storm-damage-reroof-1.webp"),
    photoKey("images/projects/cities/sandy-storm-damage-reroof-2.webp"),
  );
  assert.notEqual(
    photoKey("images/photos/frame-restoration-02.webp"),
    photoKey("images/photos/frame-restoration-03.webp"),
  );
});

test("one entry per photo: srcset variants collapse to the main src, in document order", () => {
  const html = `
    <img src="/images/logo-rc-darkblue.webp" alt="Frame Restoration Utah">
    <picture>
      <source type="image/webp" srcset="/images/projects/cities/roof-800.webp 800w, /images/projects/cities/roof-1600.webp 1600w">
      <img src="/images/projects/cities/roof-1600.jpg" alt="Finished roof">
    </picture>
    <img src="/images/projects/cities/roof-1200.jpg" alt="Finished roof, card">
    <img src="/images/photos/frame-restoration-08.webp" alt="Crew at work">
    <img src="/images/photos/frame-restoration-08.webp" alt="Crew at work again">
    <img src="data:image/gif;base64,R0lGODlhAQABAAAAACw=" alt="">
    <img src="https://cdn.example.com/images/photos/off-site.webp" alt="">
    <!-- <img src="/images/photos/commented-out.webp" alt=""> -->
  `;
  assert.deepEqual(contentImagesForPage(html, "locations/example.html"), [
    "images/projects/cities/roof-1600.jpg",
    "images/photos/frame-restoration-08.webp",
  ]);
});

test("a meta-only share card is not picked up, because only <img> is read", () => {
  const html = `
    <meta property="og:image" content="https://www.framerestorationutah.com/images/projects/cities/share.webp">
    <link rel="preload" as="image" href="/images/projects/cities/preload.webp">
    <script type="application/ld+json">{"image":"https://www.framerestorationutah.com/images/projects/cities/schema.webp"}</script>
  `;
  assert.deepEqual(contentImagesForPage(html, "index.html"), []);
});

test("img src is read with any quoting style", () => {
  assert.deepEqual(
    imgSrcTokens(`<img src="/a.webp"><img src='/b.webp'><img src=/c.webp alt=x><img alt="no src">`),
    ["/a.webp", "/b.webp", "/c.webp"],
  );
});

test("emitted URLs are absolute and canonical", () => {
  assert.equal(
    absoluteImageUrl("images/photos/frame-restoration-08.webp"),
    "https://www.framerestorationutah.com/images/photos/frame-restoration-08.webp",
  );
});

test("the live robots.txt does not block the images tree", () => {
  const rules = robotsDisallowRules(fs.readFileSync(path.join(repoRoot, "robots.txt"), "utf8"));
  assert.equal(robotsBlocks(rules, "/images/photos/frame-restoration-08.webp"), false);
  assert.equal(robotsBlocks(rules, "/thank-you"), true);
});

test("robots.txt Disallow is read from the * group only", () => {
  const rules = robotsDisallowRules([
    "User-agent: *", "Disallow: /private", "",
    "User-agent: Bytespider", "Disallow: /",
  ].join("\n"));
  assert.deepEqual(rules, ["/private"]);
  assert.equal(robotsBlocks(rules, "/images/photos/a.webp"), false);
  assert.equal(robotsBlocks(rules, "/private/x"), true);
});

// --- the real script, against a throwaway repository --------------------------

function fixtureRepo(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "frame-sitemap-images-test-"));
  for (const [rel, body] of Object.entries(files)) {
    const target = path.join(dir, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, body);
  }
  const env = { ...process.env, GIT_CONFIG_GLOBAL: os.devNull, GIT_CONFIG_NOSYSTEM: "1" };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR"]) delete env[key];
  execFileSync("git", ["init", "--quiet", "--template=", dir], { env });
  execFileSync("git", ["-C", dir, "add", "-A"], { env });
  return dir;
}

function runSync(dir, args = []) {
  return spawnSync(process.execPath, [syncScript, "--root", dir, ...args], { cwd: dir, encoding: "utf8" });
}

const SITEMAP = [
  '<?xml version="1.0" encoding="UTF-8"?>',
  '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
  "  <url>",
  "    <loc>https://www.framerestorationutah.com/locations/example</loc>",
  "    <lastmod>2026-01-02</lastmod>",
  "  </url>",
  "</urlset>",
  "",
].join("\n");

const PAGE = [
  '<img src="/images/logo-white.png" alt="logo">',
  '<img src="/images/projects/cities/example-reroof.webp" alt="roof">',
  "",
].join("\n");

// Mirrors the rules this audit depends on; nothing under images/ is ignored.
const VERCELIGNORE = "scripts/\n*.md\nimages/brand-source/\n";
const ROBOTS = "User-agent: *\nAllow: /\nDisallow: /thank-you\n";

test("incomplete entries warn and exit 0; --strict fails on the same drift", () => {
  const dir = fixtureRepo({
    "sitemap.xml": SITEMAP,
    "robots.txt": ROBOTS,
    ".vercelignore": VERCELIGNORE,
    "locations/example.html": PAGE,
    "images/logo-white.png": "x",
    "images/projects/cities/example-reroof.webp": "x",
  });

  // This is exactly what a blog-publish PR leaves behind: a valid <url> block
  // for a page with a hero photo, carrying no image entries. It must not go red
  // on main, because the gate never ran on the PR that merged it.
  const lenient = runSync(dir);
  assert.equal(lenient.status, 0, "merely-incomplete entries are not a defect");
  assert.match(lenient.stderr, /::warning::sitemap\.xml image entries are behind the pages: 1 missing entry/u);
  assert.match(lenient.stderr, /Run: npm run sync:sitemap-images/u);

  const strict = runSync(dir, ["--strict"]);
  assert.equal(strict.status, 1, "--strict still fails closed on drift");
  assert.match(strict.stderr, /FAILED \(--strict\)/u);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a stale entry for a photo the page no longer shows warns and exits 0", () => {
  // The photo file is still tracked and still served — the page simply stopped
  // showing it. Valid sitemap, nothing broken, so: warn, do not fail.
  const stale = SITEMAP.replace(
    "  </url>",
    [
      "    <image:image>",
      "      <image:loc>https://www.framerestorationutah.com/images/projects/cities/example-reroof.webp</image:loc>",
      "    </image:image>",
      "    <image:image>",
      "      <image:loc>https://www.framerestorationutah.com/images/projects/cities/retired-reroof.webp</image:loc>",
      "    </image:image>",
      "  </url>",
    ].join("\n"),
  );
  const dir = fixtureRepo({
    "sitemap.xml": stale,
    "robots.txt": ROBOTS,
    ".vercelignore": VERCELIGNORE,
    "locations/example.html": PAGE,
    "images/logo-white.png": "x",
    "images/projects/cities/example-reroof.webp": "x",
    "images/projects/cities/retired-reroof.webp": "x",
  });

  const result = runSync(dir);
  assert.equal(result.status, 0);
  assert.match(result.stderr, /1 stale entry/u);
  assert.equal(runSync(dir, ["--strict"]).status, 1);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a listed image whose file is gone is a defect, not drift", () => {
  const listed = SITEMAP.replace(
    "  </url>",
    [
      "    <image:image>",
      "      <image:loc>https://www.framerestorationutah.com/images/projects/cities/deleted-reroof.webp</image:loc>",
      "    </image:image>",
      "  </url>",
    ].join("\n"),
  );
  const dir = fixtureRepo({
    "sitemap.xml": listed,
    "robots.txt": ROBOTS,
    ".vercelignore": VERCELIGNORE,
    "locations/example.html": PAGE,
    "images/logo-white.png": "x",
    "images/projects/cities/example-reroof.webp": "x",
  });
  const result = runSync(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not a tracked file: \/images\/projects\/cities\/deleted-reroof\.webp/u);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("an off-site entry and a deprecated image tag are defects", () => {
  const offsite = SITEMAP.replace(
    "  </url>",
    "    <image:image>\n      <image:loc>https://cdn.example.com/roof.webp</image:loc>\n    </image:image>\n  </url>",
  );
  const a = fixtureRepo({
    "sitemap.xml": offsite,
    "robots.txt": ROBOTS,
    ".vercelignore": VERCELIGNORE,
    "locations/example.html": PAGE,
    "images/logo-white.png": "x",
    "images/projects/cities/example-reroof.webp": "x",
  });
  const offsiteRun = runSync(a);
  assert.equal(offsiteRun.status, 1);
  assert.match(offsiteRun.stderr, /lists an image that is not on this site/u);
  fs.rmSync(a, { recursive: true, force: true });

  const deprecated = SITEMAP.replace(
    "  </url>",
    [
      "    <image:image>",
      "      <image:loc>https://www.framerestorationutah.com/images/projects/cities/example-reroof.webp</image:loc>",
      "      <image:geo_location>Salt Lake City, Utah</image:geo_location>",
      "    </image:image>",
      "  </url>",
    ].join("\n"),
  );
  const b = fixtureRepo({
    "sitemap.xml": deprecated,
    "robots.txt": ROBOTS,
    ".vercelignore": VERCELIGNORE,
    "locations/example.html": PAGE,
    "images/logo-white.png": "x",
    "images/projects/cities/example-reroof.webp": "x",
  });
  const deprecatedRun = runSync(b);
  assert.equal(deprecatedRun.status, 1);
  assert.match(deprecatedRun.stderr, /deprecated tag <image:geo_location>/u);
  fs.rmSync(b, { recursive: true, force: true });
});

test("a malformed sitemap is a defect", () => {
  const dir = fixtureRepo({
    "sitemap.xml": SITEMAP.replace("</url>", ""),
    "robots.txt": ROBOTS,
    ".vercelignore": VERCELIGNORE,
    "locations/example.html": PAGE,
    "images/logo-white.png": "x",
    "images/projects/cities/example-reroof.webp": "x",
  });
  const result = runSync(dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is malformed/u);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("the script rewrites the sitemap idempotently and leaves lastmod alone", () => {
  const dir = fixtureRepo({
    "sitemap.xml": SITEMAP,
    "robots.txt": ROBOTS,
    ".vercelignore": VERCELIGNORE,
    "locations/example.html": PAGE,
    "images/logo-white.png": "x",
    "images/projects/cities/example-reroof.webp": "x",
  });

  assert.equal(runSync(dir, ["--strict"]).status, 1, "a sitemap with no image entries is out of date");
  assert.equal(runSync(dir, ["--write"]).status, 0);

  const written = fs.readFileSync(path.join(dir, "sitemap.xml"), "utf8");
  assert.match(written, /xmlns:image="http:\/\/www\.google\.com\/schemas\/sitemap-image\/1\.1"/u);
  assert.match(
    written,
    /<image:image>\s*<image:loc>https:\/\/www\.framerestorationutah\.com\/images\/projects\/cities\/example-reroof\.webp<\/image:loc>\s*<\/image:image>/u,
  );
  assert.ok(!written.includes("logo-white.png"), "the logo is not published as a job photo");
  assert.match(written, /<lastmod>2026-01-02<\/lastmod>/u, "lastmod is untouched");
  for (const deprecated of ["image:caption", "image:title", "image:geo_location", "image:license"]) {
    assert.ok(!written.includes(deprecated), `${deprecated} must not be emitted`);
  }

  assert.equal(runSync(dir).status, 0, "--check passes once synchronized");
  assert.equal(runSync(dir, ["--write"]).status, 0);
  assert.equal(fs.readFileSync(path.join(dir, "sitemap.xml"), "utf8"), written, "a second --write is a no-op");
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a listed image that is not a tracked file fails the check", () => {
  const dir = fixtureRepo({
    "sitemap.xml": SITEMAP,
    "robots.txt": ROBOTS,
    ".vercelignore": VERCELIGNORE,
    "locations/example.html": PAGE,
    "images/logo-white.png": "x",
  });
  // Present on disk but never added to the index: a photo that would 404 for
  // every visitor the moment someone forgot to commit it.
  fs.mkdirSync(path.join(dir, "images/projects/cities"), { recursive: true });
  fs.writeFileSync(path.join(dir, "images/projects/cities/example-reroof.webp"), "x");

  const result = runSync(dir, ["--write"]);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /is not a tracked file: \/images\/projects\/cities\/example-reroof\.webp/u);
  fs.rmSync(dir, { recursive: true, force: true });
});

test("a listed image excluded from deployment or blocked by robots.txt fails the check", () => {
  const ignored = fixtureRepo({
    "sitemap.xml": SITEMAP,
    "robots.txt": ROBOTS,
    ".vercelignore": `${VERCELIGNORE}images/projects/cities/\n`,
    "locations/example.html": PAGE,
    "images/logo-white.png": "x",
    "images/projects/cities/example-reroof.webp": "x",
  });
  const ignoredRun = runSync(ignored, ["--write"]);
  assert.equal(ignoredRun.status, 1);
  assert.match(ignoredRun.stderr, /excluded from deployment by \.vercelignore/u);
  fs.rmSync(ignored, { recursive: true, force: true });

  const blocked = fixtureRepo({
    "sitemap.xml": SITEMAP,
    "robots.txt": `${ROBOTS}Disallow: /images/projects/\n`,
    ".vercelignore": VERCELIGNORE,
    "locations/example.html": PAGE,
    "images/logo-white.png": "x",
    "images/projects/cities/example-reroof.webp": "x",
  });
  const blockedRun = runSync(blocked, ["--write"]);
  assert.equal(blockedRun.status, 1);
  assert.match(blockedRun.stderr, /blocked by robots\.txt/u);
  fs.rmSync(blocked, { recursive: true, force: true });
});
