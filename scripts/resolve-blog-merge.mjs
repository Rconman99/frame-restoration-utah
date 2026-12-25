#!/usr/bin/env node
/**
 * Resolve a blog-approval-branch "merge main" conflict in blog/index.html and
 * sitemap.xml the structural way, instead of hand-editing conflict markers.
 *
 * Every approval PR adds one card at the top of the blog grid and one <url>
 * before </urlset>, so two open approval PRs always conflict on those two
 * files once one of them merges. Keeping "both sides" by hand drops the lines
 * git printed outside the markers (the card's read-more span + </div></a>, the
 * first <url>'s tail) and leaves half-cards and two <loc> in one <url>
 * (PRs #436, #434, #419 on 2026-12-11).
 *
 * This takes main's version of each file whole and re-adds only the card /
 * <url> blocks this branch added, whole. If the branch changed anything else in
 * those files, or the result fails scripts/check-blog-integrity.mjs, it stops
 * with exit 2 and leaves the files untouched: a human resolves that PR.
 *
 * Run inside the conflicted merge (git merge origin/main):
 *   node scripts/resolve-blog-merge.mjs          # writes the two files, prints next steps
 *   node scripts/resolve-blog-merge.mjs --stage  # also git add's just those two files
 */

import fs from "node:fs";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { CARD_RE, LIST_MARKER, checkBlogIndex, checkSitemap } from "./check-blog-integrity.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const URL_RE = /[ \t]*<url>\n(?:(?!<\/url>)[\s\S])*<\/url>[ \t]*\n/g;

export class NeedsHuman extends Error {}

const keyOf = (re, block) => (re === URL_RE ? (/<loc>\s*([^<]+?)\s*<\/loc>/.exec(block) || [, block])[1] : (/href="([^"]+)"/.exec(block) || [, block])[1]);
const blocks = (re, text) => [...text.matchAll(new RegExp(re.source, "g"))].map((m) => m[0]);

/** Blocks present in ours but not in base, provided ours is base plus exactly those blocks. */
function addedBlocks(re, base, ours, what) {
  const baseKeys = new Set(blocks(re, base).map((b) => keyOf(re, b)));
  const added = blocks(re, ours).filter((b) => !baseKeys.has(keyOf(re, b)));
  let stripped = ours;
  for (const b of added) stripped = stripped.replace(b, "");
  // Blank-line runs vary around inserted entries; compare structure, not spacing.
  const squash = (s) => s.replace(/\n{3,}/g, "\n\n");
  if (squash(stripped) !== squash(base)) throw new NeedsHuman(what + ": this branch changed more than its own new entry; resolve by hand");
  return added;
}

export function mergeIndex(base, ours, theirs) {
  const added = addedBlocks(CARD_RE, base, ours, "blog/index.html");
  const have = new Set(blocks(CARD_RE, theirs).map((b) => keyOf(CARD_RE, b)));
  const fresh = added.filter((b) => !have.has(keyOf(CARD_RE, b)));
  if (!theirs.includes(LIST_MARKER + "\n\n")) throw new NeedsHuman("blog/index.html: main has no blog-list grid");
  if (!fresh.length) return theirs;
  return theirs.replace(LIST_MARKER + "\n\n", () => LIST_MARKER + "\n\n" + fresh.map((b) => b + "\n").join(""));
}

export function mergeSitemap(base, ours, theirs) {
  const added = addedBlocks(URL_RE, base, ours, "sitemap.xml");
  const have = new Set(blocks(URL_RE, theirs).map((b) => keyOf(URL_RE, b)));
  const fresh = added.filter((b) => !have.has(keyOf(URL_RE, b)));
  if (!theirs.includes("</urlset>")) throw new NeedsHuman("sitemap.xml: main has no </urlset>");
  if (!fresh.length) return theirs;
  return theirs.replace("</urlset>", () => fresh.join("") + "</urlset>");
}

const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8", maxBuffer: 1 << 28 });
const stage = (n, file) => git("show", ":" + n + ":" + file);

function main() {
  const unmerged = git("diff", "--name-only", "--diff-filter=U").split("\n").filter(Boolean);
  const mine = ["blog/index.html", "sitemap.xml"].filter((f) => unmerged.includes(f));
  if (!mine.length) {
    console.log("resolve-blog-merge: neither blog/index.html nor sitemap.xml is conflicted; nothing to do.");
    return;
  }
  try {
    const out = {};
    for (const f of mine) {
      const [base, ours, theirs] = [1, 2, 3].map((n) => stage(n, f));
      out[f] = f === "sitemap.xml" ? mergeSitemap(base, ours, theirs) : mergeIndex(base, ours, theirs);
    }
    const problems = [
      ...(out["blog/index.html"] ? checkBlogIndex(out["blog/index.html"]) : []),
      ...(out["sitemap.xml"] ? checkSitemap(out["sitemap.xml"]) : []),
    ];
    if (problems.length) throw new NeedsHuman("result failed the integrity check: " + problems.join("; "));
    for (const f of mine) {
      fs.writeFileSync(path.join(root, f), out[f]);
      if (process.argv.includes("--stage")) git("add", "--", f);
      console.log("resolved " + f);
    }
    const others = unmerged.filter((f) => !mine.includes(f));
    if (others.length) console.log("still conflicted (resolve by hand, never keep-both on blog files): " + others.join(", "));
    console.log("next: node scripts/check-blog-integrity.mjs, then git add the two files and commit the merge.");
  } catch (err) {
    if (!(err instanceof NeedsHuman)) throw err;
    console.error("::error::resolve-blog-merge: " + err.message);
    console.error("Left the conflicted files untouched. Label the PR 'needs-human' and have a person resolve it; do not splice.");
    process.exitCode = 2;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
