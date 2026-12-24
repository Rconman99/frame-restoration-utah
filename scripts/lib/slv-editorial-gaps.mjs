import assert from "node:assert/strict";

// The five Salt Lake Valley cities that had no city blog post on 2026-08-12.
// A gap may close (a post gets published there), so the list can only shrink.
// Pinning it to exactly five made the first post in any of these cities stop
// the daily import, the SEO loop and the weekly rank tracker.
export const BASELINE_EDITORIAL_GAPS = Object.freeze([
  "Kearns",
  "Magna",
  "Midvale",
  "South Salt Lake",
  "Taylorsville",
]);

export function assertEditorialGapsOnlyShrink({ gaps, citiesWithAssets, totalCities = 18 }) {
  assert.ok(Array.isArray(gaps), "editorial gaps must be an array");
  assert.equal(new Set(gaps).size, gaps.length, "editorial gaps must be unique");
  assert.equal(citiesWithAssets + gaps.length, totalCities, "every city must be either covered or a gap");
  const reopened = gaps.filter((city) => !BASELINE_EDITORIAL_GAPS.includes(city));
  assert.deepEqual(reopened, [], `a city lost its only blog post: ${reopened.join(", ")}`);
  return gaps;
}

export function editorialGapDecision(gaps) {
  if (gaps.length === 0) {
    return "Every city has at least one city-specific post; no evidence-first editorial gaps remain and no unsupported local content is needed.";
  }
  const names = gaps.length <= 2
    ? gaps.join(" and ")
    : `${gaps.slice(0, -1).join(", ")}, and ${gaps.at(-1)}`;
  return `Treat ${names} as evidence-first editorial gap${gaps.length === 1 ? "" : "s"}; no unsupported local content.`;
}
