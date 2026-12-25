#!/usr/bin/env node
// Overlap check: lists other open pull requests that change the same files as
// this one, so two lanes do not build the same thing without knowing.
//
// It never blocks a merge. It writes a job summary, raises a warning when a
// different lane already has an open PR on the same files, and keeps one
// comment on the PR up to date. The rule it supports: the earliest open PR on
// a file owns that area; everyone else reviews or suggests on that PR.
//
// Reads only pull request metadata through the `gh` CLI. It never checks out
// or runs pull request code.
//
// Usage: node overlap-check.mjs <owner/repo> <pr-number> [--no-comment]

import { execFileSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const MARKER = "<!-- overlap-check -->";
const MAX_FILES_LISTED = 12;
// A pull request with no activity for this many days no longer owns its files.
const STALE_DAYS = Number(process.env.OVERLAP_STALE_DAYS || 7);

export function laneOf(headRef) {
  const slash = headRef.indexOf("/");
  return slash > 0 ? headRef.slice(0, slash) : "unlabelled";
}

// Files that many PRs touch for bookkeeping (pins, indexes, lockfiles). An
// overlap on only these says little about duplicated work, so they are shown
// separately. One glob-free prefix or exact path per line; `#` starts a comment.
export function loadSharedFiles(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .map((line) => line.replace(/#.*/, "").trim())
    .filter(Boolean);
}

export function isShared(file, sharedEntries) {
  return sharedEntries.some((entry) =>
    entry.endsWith("/") ? file.startsWith(entry) : file === entry,
  );
}

export function daysSince(iso, now = Date.now()) {
  return Math.floor((now - Date.parse(iso)) / 86_400_000);
}

export function findOverlaps(thisPr, others, sharedEntries, now = Date.now()) {
  const mine = new Set(thisPr.files);
  const overlaps = [];
  for (const other of others) {
    if (other.number === thisPr.number) continue;
    const common = other.files.filter((file) => mine.has(file));
    if (common.length === 0) continue;
    const real = common.filter((file) => !isShared(file, sharedEntries));
    overlaps.push({
      number: other.number,
      title: other.title,
      lane: other.lane,
      draft: other.draft,
      createdAt: other.createdAt,
      idleDays: daysSince(other.updatedAt, now),
      stale: daysSince(other.updatedAt, now) >= STALE_DAYS,
      sameLane: other.lane === thisPr.lane,
      olderThanThis: other.number < thisPr.number,
      files: real,
      sharedOnly: real.length === 0,
      sharedFiles: common.filter((file) => isShared(file, sharedEntries)),
    });
  }
  return overlaps.sort((a, b) => a.number - b.number);
}

function ownership(o) {
  if (!o.olderThanThis) return "this PR (it was opened first)";
  if (o.stale) return `nobody: #${o.number} came first but has been idle ${o.idleDays} days`;
  return `#${o.number} (opened first, active ${o.idleDays === 0 ? "today" : `${o.idleDays} days ago`})`;
}

export function render(thisPr, overlaps) {
  const crossLane = overlaps.filter((o) => !o.sameLane && !o.sharedOnly);
  const sameLane = overlaps.filter((o) => o.sameLane && !o.sharedOnly);
  const sharedOnly = overlaps.filter((o) => o.sharedOnly);
  const lines = [MARKER, "### Overlap check", ""];

  if (crossLane.length === 0) {
    lines.push(
      `No other lane has an open pull request on the files this one changes (lane \`${thisPr.lane}\`, ${thisPr.files.length} ${thisPr.files.length === 1 ? "file" : "files"}).`,
    );
  } else {
    lines.push(
      `**Another lane already has open work on files this pull request changes.** Lane here: \`${thisPr.lane}\`.`,
      "",
      "| Open PR | Lane | Who owns the files | Files in common |",
      "|---|---|---|---|",
    );
    for (const o of crossLane) {
      const shown = o.files.slice(0, MAX_FILES_LISTED).map((f) => `\`${f}\``).join(", ");
      const more = o.files.length > MAX_FILES_LISTED ? ` and ${o.files.length - MAX_FILES_LISTED} more` : "";
      lines.push(
        `| #${o.number}${o.draft ? " (draft)" : ""} | \`${o.lane}\` | ${ownership(o)} | ${o.files.length}: ${shown}${more} |`,
      );
    }
    lines.push(
      "",
      `The earliest open pull request on a file owns that area, unless it has had no activity for ${STALE_DAYS} days. If the owner is not this pull request, do not build in parallel: review the owner's pull request or leave a suggestion on it. If the owner is this one, expect suggestions here and answer each. A stale owner should be closed or revived before anyone else builds on its files; that is Ryan's call.`,
    );
  }

  if (sameLane.length > 0) {
    lines.push(
      "",
      `Same lane, same files (check these are not duplicates): ${sameLane.map((o) => `#${o.number} (${o.files.length})`).join(", ")}.`,
    );
  }
  if (sharedOnly.length > 0) {
    lines.push(
      "",
      `Shared bookkeeping files only (pins, indexes, lockfiles; expect a re-sync when one of these merges): ${sharedOnly.map((o) => `#${o.number}`).join(", ")}.`,
    );
  }
  lines.push("", "_This check never blocks a merge._");
  return { body: lines.join("\n"), crossLaneCount: crossLane.length };
}

function gh(args) {
  return execFileSync("gh", args, { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 });
}

function ghJsonLines(args) {
  return gh(args)
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

function filesOf(repo, number) {
  return gh(["api", `repos/${repo}/pulls/${number}/files`, "--paginate", "--jq", ".[].filename"])
    .split("\n")
    .filter(Boolean);
}

function upsertComment(repo, number, body) {
  const existing = ghJsonLines([
    "api",
    `repos/${repo}/issues/${number}/comments`,
    "--paginate",
    "--jq",
    ".[] | {id, body}",
  ]).find((comment) => comment.body.includes(MARKER));
  if (existing) {
    if (existing.body === body) return "unchanged";
    gh(["api", "-X", "PATCH", `repos/${repo}/issues/comments/${existing.id}`, "-f", `body=${body}`]);
    return "updated";
  }
  gh(["api", "-X", "POST", `repos/${repo}/issues/${number}/comments`, "-f", `body=${body}`]);
  return "created";
}

function main() {
  const [repo, numberArg, ...flags] = process.argv.slice(2);
  const number = Number(numberArg);
  if (!repo || !/^[\w.-]+\/[\w.-]+$/.test(repo) || !Number.isInteger(number) || number <= 0) {
    console.error("usage: overlap-check.mjs <owner/repo> <pr-number> [--no-comment]");
    process.exit(2);
  }
  const sharedEntries = loadSharedFiles(process.env.OVERLAP_SHARED_FILES || ".github/overlap-shared-files.txt");

  const open = ghJsonLines([
    "api",
    `repos/${repo}/pulls?state=open&per_page=100`,
    "--paginate",
    "--jq",
    ".[] | {number, title, draft, createdAt: .created_at, updatedAt: .updated_at, headRef: .head.ref}",
  ]).map((pr) => ({ ...pr, lane: laneOf(pr.headRef) }));

  const self = open.find((pr) => pr.number === number);
  if (!self) {
    console.log(`#${number} is not open in ${repo}; nothing to check.`);
    return;
  }
  const thisPr = { ...self, files: filesOf(repo, number) };
  const others = open
    .filter((pr) => pr.number !== number)
    .map((pr) => ({ ...pr, files: filesOf(repo, pr.number) }));

  const { body, crossLaneCount } = render(thisPr, findOverlaps(thisPr, others, sharedEntries));
  console.log(body.replace(MARKER + "\n", ""));
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, body + "\n");
  if (crossLaneCount > 0) {
    console.log(`::warning title=Overlap check::${crossLaneCount} open pull request(s) from another lane change the same files.`);
  }

  if (flags.includes("--no-comment")) return;
  try {
    console.log(`comment: ${upsertComment(repo, number, body)}`);
  } catch (error) {
    // Dependabot and fork pull requests run with a read-only token. The job
    // summary above still carries the result, so this is not a failure.
    console.log(`comment not written (read-only token or no permission): ${String(error.message).split("\n")[0]}`);
  }
}

// pathToFileURL, not a hand-built "file://" string: a checkout path with a
// space would otherwise never match and the script would silently do nothing.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) main();
