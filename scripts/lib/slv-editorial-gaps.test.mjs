import test from "node:test";
import assert from "node:assert/strict";
import {
  BASELINE_EDITORIAL_GAPS,
  assertEditorialGapsOnlyShrink,
  editorialGapDecision,
} from "./slv-editorial-gaps.mjs";

const without = (...cities) => BASELINE_EDITORIAL_GAPS.filter((city) => !cities.includes(city));

test("the 2026-08-12 baseline still passes and keeps its exact wording", () => {
  assertEditorialGapsOnlyShrink({ gaps: [...BASELINE_EDITORIAL_GAPS], citiesWithAssets: 13 });
  assert.equal(
    editorialGapDecision([...BASELINE_EDITORIAL_GAPS]),
    "Treat Kearns, Magna, Midvale, South Salt Lake, and Taylorsville as evidence-first editorial gaps; no unsupported local content.",
  );
});

test("a first post in a gap city closes the gap instead of failing the pipeline", () => {
  for (const city of BASELINE_EDITORIAL_GAPS) {
    assertEditorialGapsOnlyShrink({ gaps: without(city), citiesWithAssets: 14 });
  }
  assertEditorialGapsOnlyShrink({ gaps: [], citiesWithAssets: 18 });
});

test("a covered city losing its last post still fails closed", () => {
  assert.throws(
    () => assertEditorialGapsOnlyShrink({ gaps: [...BASELINE_EDITORIAL_GAPS, "Murray"], citiesWithAssets: 12 }),
    /a city lost its only blog post: Murray/,
  );
});

test("a city missing from both lists still fails closed", () => {
  assert.throws(
    () => assertEditorialGapsOnlyShrink({ gaps: without("Kearns"), citiesWithAssets: 13 }),
    /every city must be either covered or a gap/,
  );
});

test("decision wording follows the remaining gaps", () => {
  assert.match(editorialGapDecision(["Kearns", "Magna"]), /^Treat Kearns and Magna as evidence-first editorial gaps;/);
  assert.match(editorialGapDecision(["Kearns"]), /^Treat Kearns as evidence-first editorial gap;/);
  assert.match(editorialGapDecision([]), /^Every city has at least one city-specific post;/);
});
