import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { checkBlogIndex, checkSitemap, LIST_MARKER } from "./check-blog-integrity.mjs";
import { mergeIndex, mergeSitemap, NeedsHuman } from "./resolve-blog-merge.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const card = (slug, label = "X") =>
  '  <a href="/blog/x/' + slug + '" class="blog-card">\n    <div class="blog-card-thumb" style="background-image:url(\'/i.webp\')"></div>\n    <div class="blog-card-body">\n      <div class="blog-meta">' + label + ' &middot; D</div>\n      <h2>T ' + slug + '</h2>\n      <p>E</p>\n      <span class="read-more">Read guide &rarr;</span>\n    </div>\n  </a>\n';
const page = (cards) => '<body>\n<div class="blog-list">\n\n' + cards.join("\n\n") + "\n\n</div>\n<section><a href=\"/x\">src</a></section>\n</body>\n";
const url = (slug, image = true) =>
  "  <url>\n    <loc>https://e.test/" + slug + "</loc>\n    <lastmod>2026-12-10</lastmod>\n" + (image ? "    <image:image>\n      <image:loc>https://e.test/i.webp</image:loc>\n    </image:image>\n" : "") + "  </url>\n";
const map = (urls) => '<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:image="http://www.google.com/schemas/sitemap-image/1.1">\n' + urls.join("") + "</urlset>\n";

test("current blog/index.html and sitemap.xml pass", () => {
  assert.deepEqual(checkBlogIndex(fs.readFileSync(path.join(root, "blog/index.html"), "utf8")), []);
  assert.deepEqual(checkSitemap(fs.readFileSync(path.join(root, "sitemap.xml"), "utf8")), []);
});

// The exact shape PRs #436/#434/#419 were left in on 2026-12-11.
test("a card that lost its read-more span and </div></a> is rejected", () => {
  const broken = card("new").split("      <span")[0];
  const problems = checkBlogIndex(page([broken, card("old")]));
  assert.ok(problems.some((p) => /no read-more span/.test(p)), problems.join("\n"));
  assert.ok(problems.some((p) => /never closed|unbalanced/.test(p)), problems.join("\n"));
});

test("two <loc> inside one <url> is rejected", () => {
  const broken = "  <url>\n    <loc>https://e.test/new</loc>\n    <lastmod>2026-12-10</lastmod>\n    <loc>https://e.test/old</loc>\n    <lastmod>2026-11-26</lastmod>\n  </url>\n";
  const problems = checkSitemap(map([broken]));
  assert.ok(problems.some((p) => /holds 2 <loc>/.test(p)), problems.join("\n"));
});

test("conflict markers and malformed XML are rejected", () => {
  assert.ok(checkBlogIndex(page([card("a")]).replace("<body>", "<<<<<<< HEAD\n<body>")).length > 0);
  assert.ok(checkSitemap(map([url("a")]).replace("</urlset>", "")).length > 0);
  assert.ok(checkSitemap(map([url("a")]).replace("<lastmod>", "<lastmod>&oops <")).length > 0);
});

test("two branches adding at the same anchor merge into two whole entries", () => {
  const base = page([card("old")]);
  const mainSide = page([card("pub"), card("old")]);
  const branch = page([card("mine"), card("old")]);
  const merged = mergeIndex(base, branch, mainSide);
  assert.deepEqual(checkBlogIndex(merged), []);
  assert.ok(merged.indexOf("/mine") < merged.indexOf("/pub") && merged.includes("/old"));

  const sBase = map([url("old")]);
  const sMerged = mergeSitemap(sBase, map([url("old"), url("mine", false)]), map([url("old"), url("pub")]));
  assert.deepEqual(checkSitemap(sMerged), []);
  assert.equal((sMerged.match(/<loc>/g) || []).length, 3);
  assert.equal((sMerged.match(/<url>/g) || []).length, 3);
});

test("re-running when main already has the entry adds nothing", () => {
  const base = page([card("old")]);
  const both = page([card("mine"), card("old")]);
  assert.equal(mergeIndex(base, both, both), both);
});

test("a branch that changed anything besides its own entry goes to a human", () => {
  const base = page([card("old")]);
  const edited = page([card("mine"), card("old")]).replace("<h2>T old", "<h2>EDITED old");
  assert.throws(() => mergeIndex(base, edited, page([card("pub"), card("old")])), NeedsHuman);
  const sBase = map([url("old")]);
  assert.throws(() => mergeSitemap(sBase, map([url("old").replace("2026-12-10", "2027-01-01"), url("mine")]), map([url("old")])), NeedsHuman);
});

test("LIST_MARKER matches the generator (scripts/blog-publish.py)", () => {
  const py = fs.readFileSync(path.join(root, "scripts/blog-publish.py"), "utf8");
  assert.ok(py.includes("marker = '" + LIST_MARKER + "'"));
});
