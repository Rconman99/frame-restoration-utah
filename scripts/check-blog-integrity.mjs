#!/usr/bin/env node
/**
 * Fail if blog/index.html or sitemap.xml was left structurally broken.
 *
 * Why this exists: every blog approval PR inserts its new card at the top of
 * blog/index.html (.blog-list) and its new <url> just before </urlset>
 * (scripts/blog-publish.py insert_index_card / insert_sitemap_url). Two open
 * approval PRs therefore touch the same lines, and when one merges the other
 * conflicts. A hand "keep both sides" resolution of that conflict drops the
 * lines git printed as shared context (the card's read-more span and closing
 * </div></a>, or the first <url>'s tail), which published nothing wrong but
 * left half-cards and two <loc> inside one <url> on PRs #436, #434 and #419.
 *
 * Checks (all static, no network):
 *   blog index  - no merge-conflict markers; every .blog-card is complete:
 *                 body, h2, a read-more span, balanced <div>, exactly one
 *                 closing </a>, and no second card opened inside it. (Older
 *                 hand-written cards without thumb/meta/p are still valid.)
 *   sitemap     - well-formed XML (tag stack, entities), root <urlset>, and
 *                 every <url> holds exactly one <loc>.
 *
 * Usage:
 *   node scripts/check-blog-integrity.mjs                  # repo blog/index.html + sitemap.xml
 *   node scripts/check-blog-integrity.mjs --index F --sitemap F
 *   node scripts/check-blog-integrity.mjs --selftest       # proves each rule still fires
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const LIST_MARKER = '<div class="blog-list">';
const CARD_OPEN = /<a\b[^>]*\bclass="blog-card"[^>]*>/g;
const CONFLICT_MARKER = /^(<{7}|={7}|>{7})(\s|$)/m;

/** A complete card, exactly as build_index_card() writes it (whitespace-tolerant). */
export const CARD_RE = new RegExp(
  '[ \\t]*<a href="([^"]+)" class="blog-card">\\s*' +
    '<div class="blog-card-thumb"[^>]*></div>\\s*' +
    '<div class="blog-card-body">\\s*' +
    '<div class="blog-meta">[^<]*</div>\\s*' +
    "<h2>[\\s\\S]*?</h2>\\s*" +
    "<p>[\\s\\S]*?</p>\\s*" +
    '<span class="read-more">[^<]*</span>\\s*' +
    "</div>\\s*" +
    "</a>[ \\t]*\\n",
  "g"
);

function lineOf(text, index) {
  return text.slice(0, index).split("\n").length;
}

export function checkBlogIndex(html) {
  const problems = [];
  const conflict = CONFLICT_MARKER.exec(html);
  if (conflict) problems.push("blog/index.html line " + lineOf(html, conflict.index) + ": unresolved merge-conflict marker");
  if (!html.includes(LIST_MARKER)) {
    problems.push('blog/index.html: no <div class="blog-list"> grid');
    return problems;
  }
  const opens = [...html.matchAll(CARD_OPEN)];
  if (opens.length === 0) problems.push("blog/index.html: the blog list has no cards");
  opens.forEach((m, i) => {
    const start = m.index;
    let end;
    if (i + 1 < opens.length) end = opens[i + 1].index;
    else {
      const listClose = html.indexOf("\n</div>", start); // the grid's own close sits at column 0
      end = listClose > 0 ? listClose : html.length;
    }
    const seg = html.slice(start, end);
    const label = (/href="([^"]+)"/.exec(m[0]) || [, "?"])[1];
    const where = "blog/index.html line " + lineOf(html, start) + " (" + label + ")";
    if (!/<span class="read-more">[^<]*<\/span>/.test(seg)) problems.push(where + ": card has no read-more span");
    const closes = (seg.match(/<\/a>/g) || []).length;
    if (closes === 0) problems.push(where + ": card is never closed with </a> before the next card");
    else if (closes > 1) problems.push(where + ": card has " + closes + " closing </a> tags");
    const body = closes ? seg.slice(0, seg.indexOf("</a>") + 4) : seg;
    const divOpen = (body.match(/<div\b/g) || []).length;
    const divClose = (body.match(/<\/div>/g) || []).length;
    if (divOpen !== divClose) problems.push(where + ": unbalanced <div> (" + divOpen + " open, " + divClose + " closed)");
    for (const part of ["blog-card-body", "<h2>"]) {
      if (!body.includes(part)) problems.push(where + ": card is missing " + part);
    }
  });
  return problems;
}

const TOKEN = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[[\s\S]*?\]\]>|<(\/?)([A-Za-z_][\w:.-]*)((?:[^>"']|"[^"]*"|'[^']*')*?)(\/?)>/g;

export function checkSitemap(xml) {
  const problems = [];
  const conflict = CONFLICT_MARKER.exec(xml);
  if (conflict) problems.push("sitemap.xml line " + lineOf(xml, conflict.index) + ": unresolved merge-conflict marker");
  const stack = [];
  let last = 0;
  let sawRoot = false;
  let urlLocs = null;
  let urlStart = 0;
  const textCheck = (text, at) => {
    if (/</.test(text)) problems.push("sitemap.xml line " + lineOf(xml, at) + ": stray '<' in text");
    if (/&(?!(amp|lt|gt|quot|apos|#\d+|#x[0-9a-fA-F]+);)/.test(text)) problems.push("sitemap.xml line " + lineOf(xml, at) + ": bare '&' in text");
  };
  for (const m of xml.matchAll(TOKEN)) {
    textCheck(xml.slice(last, m.index), last);
    last = m.index + m[0].length;
    if (!m[2]) continue;
    const name = m[2];
    const line = lineOf(xml, m.index);
    if (m[1]) {
      const top = stack.pop();
      if (top !== name) {
        problems.push("sitemap.xml line " + line + ": </" + name + "> closes <" + (top || "nothing") + ">");
        if (top === undefined) break;
      }
      if (name === "url" && urlLocs !== null) {
        if (urlLocs !== 1) problems.push("sitemap.xml line " + urlStart + ": <url> holds " + urlLocs + " <loc> elements (must be exactly 1)");
        urlLocs = null;
      }
    } else {
      if (stack.length === 0) {
        if (sawRoot) problems.push("sitemap.xml line " + line + ": second root element <" + name + ">");
        if (name !== "urlset") problems.push("sitemap.xml line " + line + ": root element is <" + name + ">, expected <urlset>");
        sawRoot = true;
      }
      if (name === "url") {
        if (urlLocs !== null) problems.push("sitemap.xml line " + line + ": <url> opened inside an unclosed <url>");
        urlLocs = 0;
        urlStart = line;
      }
      if (name === "loc" && urlLocs !== null) urlLocs += 1;
      if (!m[4]) stack.push(name);
    }
  }
  textCheck(xml.slice(last), last);
  if (!sawRoot) problems.push("sitemap.xml: no root element");
  if (stack.length) problems.push("sitemap.xml: unclosed element <" + stack[stack.length - 1] + "> at end of file");
  return [...new Set(problems)];
}

function selftest() {
  const good = fs.readFileSync(path.join(root, "blog", "index.html"), "utf8");
  const goodMap = fs.readFileSync(path.join(root, "sitemap.xml"), "utf8");
  const card = (slug) =>
    '  <a href="/blog/x/' + slug + '" class="blog-card">\n    <div class="blog-card-thumb" style="background-image:url(\'/i.webp\')"></div>\n    <div class="blog-card-body">\n      <div class="blog-meta">X, UT &middot; D</div>\n      <h2>T</h2>\n      <p>E</p>\n      <span class="read-more">Read guide &rarr;</span>\n    </div>\n  </a>\n';
  const cases = [
    ["index: card missing read-more + </div></a>", checkBlogIndex(good.replace(LIST_MARKER, LIST_MARKER + "\n\n" + card("a").replace(/      <span class="read-more">[\s\S]*$/, "") )), true],
    ["index: extra unclosed <div>", checkBlogIndex(good.replace(LIST_MARKER, LIST_MARKER + "\n\n" + card("a").replace("    </div>\n  </a>\n", "  </a>\n"))), true],
    ["index: conflict marker", checkBlogIndex(good.replace(LIST_MARKER, LIST_MARKER + "\n<<<<<<< HEAD\n")), true],
    ["index: a complete new card is accepted", checkBlogIndex(good.replace(LIST_MARKER, LIST_MARKER + "\n\n" + card("a"))), false],
    ["sitemap: two <loc> in one <url>", checkSitemap(goodMap.replace("</urlset>", "  <url>\n    <loc>https://e.test/a</loc>\n    <loc>https://e.test/b</loc>\n  </url>\n</urlset>")), true],
    ["sitemap: <url> with no <loc>", checkSitemap(goodMap.replace("</urlset>", "  <url>\n    <lastmod>2026-12-10</lastmod>\n  </url>\n</urlset>")), true],
    ["sitemap: unclosed tag", checkSitemap(goodMap.replace("</urlset>", "  <url>\n    <loc>https://e.test/a</loc>\n</urlset>")), true],
    ["sitemap: truncated file", checkSitemap(goodMap.slice(0, -20)), true],
    ["sitemap: a complete new <url> is accepted", checkSitemap(goodMap.replace("</urlset>", "  <url>\n    <loc>https://e.test/a</loc>\n    <lastmod>2026-12-10</lastmod>\n  </url>\n</urlset>")), false],
  ];
  let bad = 0;
  for (const [name, problems, expectFail] of cases) {
    const ok = expectFail ? problems.length > 0 : problems.length === 0;
    if (!ok) bad += 1;
    console.log((ok ? "ok   " : "FAIL ") + name);
  }
  return bad;
}

function main() {
  const args = process.argv.slice(2);
  const arg = (flag, dflt) => (args.includes(flag) ? args[args.indexOf(flag) + 1] : dflt);
  if (args.includes("--selftest")) {
    const bad = selftest();
    if (bad) {
      console.error("blog-integrity selftest: " + bad + " rule(s) no longer fire");
      process.exitCode = 1;
    }
    return;
  }
  const indexPath = arg("--index", path.join(root, "blog", "index.html"));
  const sitemapPath = arg("--sitemap", path.join(root, "sitemap.xml"));
  const problems = [...checkBlogIndex(fs.readFileSync(indexPath, "utf8")), ...checkSitemap(fs.readFileSync(sitemapPath, "utf8"))];
  if (problems.length) {
    for (const p of problems) console.error("::error::" + p);
    console.error("blog-integrity: " + problems.length + " problem(s). Do not hand-merge blog/index.html or sitemap.xml; run: node scripts/resolve-blog-merge.mjs");
    process.exitCode = 1;
  } else {
    console.log("blog-integrity: OK (blog cards complete, sitemap well-formed, one <loc> per <url>)");
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
