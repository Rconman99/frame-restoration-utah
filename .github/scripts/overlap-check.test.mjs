// Fixtures for the pure functions in overlap-check.mjs. No network, no `gh`:
// the module only calls `gh` from main(), which is guarded by an
// import.meta.url check, so importing it here runs nothing.
//
//   node --test .github/scripts/overlap-check.test.mjs

import test from "node:test";
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import path from "node:path";

import {
  laneOf,
  loadSharedFiles,
  isShared,
  daysSince,
  findOverlaps,
  render,
} from "./overlap-check.mjs";

const here = path.dirname(fileURLToPath(import.meta.url));
const SHARED_LIST = path.join(here, "..", "overlap-shared-files.txt");
const NOW = Date.parse("2026-11-30T12:00:00Z");
const DAY = 86_400_000;
const ago = (days) => new Date(NOW - days * DAY).toISOString();

const SHARED = ["package.json", "data/rank-tracker/"];

function pr(number, overrides = {}) {
  return {
    number,
    title: `PR ${number}`,
    draft: false,
    createdAt: ago(1),
    updatedAt: ago(0),
    headRef: "claude/scope-20261130",
    lane: "claude",
    files: [],
    ...overrides,
  };
}

test("laneOf takes the branch prefix, or says the branch has none", () => {
  assert.equal(laneOf("claude/overlap-check-20261130"), "claude");
  assert.equal(laneOf("dependabot/npm_and_yarn/playwright-1.65.1"), "dependabot");
  assert.equal(laneOf("main"), "unlabelled");
  assert.equal(laneOf("/leading-slash"), "unlabelled");
});

test("loadSharedFiles strips comments and blank lines, and misses nothing", () => {
  const entries = loadSharedFiles(SHARED_LIST);
  assert.ok(entries.length > 0, "the repository's own shared list must parse");
  assert.ok(entries.includes("package.json"));
  assert.ok(entries.includes("data/rank-tracker/"));
  assert.ok(!entries.some((entry) => entry.includes("#")));
  assert.ok(!entries.some((entry) => entry !== entry.trim()));
  assert.deepEqual(loadSharedFiles(path.join(here, "no-such-file.txt")), []);
});

test("isShared matches exact paths and directory prefixes only", () => {
  assert.equal(isShared("package.json", SHARED), true);
  assert.equal(isShared("data/rank-tracker/SLV-ENTITY-HEALTH.json", SHARED), true);
  assert.equal(isShared("data/rank-tracker-notes.json", SHARED), false);
  assert.equal(isShared("nested/package.json", SHARED), false);
  assert.equal(isShared("index.html", SHARED), false);
});

test("daysSince floors whole days against a fixed clock", () => {
  assert.equal(daysSince(ago(0), NOW), 0);
  assert.equal(daysSince(new Date(NOW - 23 * 3_600_000).toISOString(), NOW), 0);
  assert.equal(daysSince(ago(7), NOW), 7);
});

test("findOverlaps reports only common files and skips the PR itself", () => {
  const mine = pr(500, { files: ["index.html", "package.json"] });
  const overlaps = findOverlaps(
    mine,
    [
      pr(500, { files: ["index.html"] }),
      pr(498, { lane: "codex", headRef: "codex/a", files: ["index.html", "other.html"] }),
      pr(499, { lane: "codex", headRef: "codex/b", files: ["unrelated.html"] }),
    ],
    SHARED,
    NOW,
  );
  assert.equal(overlaps.length, 1);
  assert.equal(overlaps[0].number, 498);
  assert.deepEqual(overlaps[0].files, ["index.html"]);
  assert.equal(overlaps[0].sharedOnly, false);
  assert.equal(overlaps[0].sameLane, false);
  assert.equal(overlaps[0].olderThanThis, true);
});

test("findOverlaps separates a bookkeeping-only overlap", () => {
  const [only] = findOverlaps(
    pr(500, { files: ["package.json", "data/rank-tracker/a.json"] }),
    [pr(498, { lane: "agy", headRef: "agy/x", files: ["package.json", "data/rank-tracker/a.json"] })],
    SHARED,
    NOW,
  );
  assert.equal(only.sharedOnly, true);
  assert.deepEqual(only.files, []);
  assert.deepEqual(only.sharedFiles, ["package.json", "data/rank-tracker/a.json"]);
});

test("findOverlaps marks an idle owner stale and sorts by number", () => {
  const overlaps = findOverlaps(
    pr(500, { files: ["index.html"] }),
    [
      pr(499, { lane: "codex", headRef: "codex/b", files: ["index.html"], updatedAt: ago(1) }),
      pr(400, { lane: "cowork", headRef: "cowork/a", files: ["index.html"], updatedAt: ago(40) }),
    ],
    SHARED,
    NOW,
  );
  assert.deepEqual(overlaps.map((o) => o.number), [400, 499]);
  assert.equal(overlaps[0].stale, true);
  assert.equal(overlaps[0].idleDays, 40);
  assert.equal(overlaps[1].stale, false);
});

test("render stays quiet when no other lane overlaps", () => {
  const { body, crossLaneCount } = render(pr(500, { files: ["index.html"] }), []);
  assert.equal(crossLaneCount, 0);
  assert.match(body, /No other lane has an open pull request/);
  assert.match(body, /never blocks a merge/);
});

test("render counts files in the singular and plural correctly", () => {
  assert.match(render(pr(500, { files: ["index.html"] }), []).body, /\(lane `claude`, 1 file\)/);
  assert.match(
    render(pr(500, { files: ["index.html", "404.html"] }), []).body,
    /\(lane `claude`, 2 files\)/,
  );
});

test("render names the owner and counts the cross-lane overlaps", () => {
  const mine = pr(500, { files: ["index.html", "package.json"] });
  const { body, crossLaneCount } = render(
    mine,
    findOverlaps(
      mine,
      [
        pr(498, { lane: "codex", headRef: "codex/a", files: ["index.html"], updatedAt: ago(0) }),
        pr(501, { lane: "agy", headRef: "agy/b", files: ["index.html"] }),
        pr(499, { lane: "claude", headRef: "claude/c", files: ["index.html"] }),
        pr(497, { lane: "bot", headRef: "bot/d", files: ["package.json"] }),
      ],
      SHARED,
      NOW,
    ),
  );
  assert.equal(crossLaneCount, 2);
  assert.match(body, /#498 \(opened first, active today\)/);
  assert.match(body, /this PR \(it was opened first\)/);
  assert.match(body, /Same lane, same files[^\n]*#499/);
  assert.match(body, /Shared bookkeeping files only[^\n]*#497/);
  assert.match(body, /never blocks a merge/);
});

test("render says nobody owns files whose earliest PR went idle", () => {
  const mine = pr(500, { files: ["index.html"] });
  const { body } = render(
    mine,
    findOverlaps(
      mine,
      [pr(400, { lane: "codex", headRef: "codex/old", files: ["index.html"], updatedAt: ago(30) })],
      SHARED,
      NOW,
    ),
  );
  assert.match(body, /nobody: #400 came first but has been idle 30 days/);
});

test("render marks a draft overlap as a draft", () => {
  const mine = pr(500, { files: ["index.html"] });
  const { body } = render(
    mine,
    findOverlaps(
      mine,
      [pr(498, { lane: "cursor", headRef: "cursor/x", files: ["index.html"], draft: true })],
      SHARED,
      NOW,
    ),
  );
  assert.match(body, /\| #498 \(draft\) \| `cursor` \|/);
});
