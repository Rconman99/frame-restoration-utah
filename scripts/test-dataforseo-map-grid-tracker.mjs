import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  SpendCapExceededError,
  buildGridPoints,
  buildGridReport,
  buildRequestBody,
  collectGrid,
  estimatedGridCost,
  extractMapRanking,
  latestSummary,
  markdownGridReport,
  validateGridConfig,
} from './dataforseo-map-grid-tracker.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const CONFIG_PATH = path.join(REPO_ROOT, 'data', 'rank-tracker', 'map-grid', 'salt-lake-valley', 'grid-config.json');

const TARGET_CID = '5689850818145735734';
// Same business name, different county, different profile. Scoring this one as
// the Salt Lake Valley target would invent a map-pack position that does not
// exist, which is exactly what a title match would do.
const HEBER_CID = '8458659884566588108';

const target = { gbpCid: TARGET_CID, businessName: 'Frame Restoration Utah LLC' };

// The provider returns a street address for every listing. It is never stored:
// this repository is public and the target is a service-area business with a
// hidden address. The fixtures carry one so the assertions can prove it.
const item = (rank, cid, title, votes, value) => ({
  type: 'maps_search',
  rank_group: rank,
  rank_absolute: rank,
  cid,
  title,
  address: `${rank}00 S Private Fixture Rd, Salt Lake City, UT`,
  rating: votes === null ? null : { rating_type: 'Max5', value, votes_count: votes },
});

const foundFixture = {
  items: [
    item(1, '1111111111111111111', 'Apex Roofing Co', 420, 4.8),
    item(2, '2222222222222222222', 'Beehive Roofing', 311, 4.7),
    item(3, '3333333333333333333', 'Canyon Roof Works', 208, 4.9),
    item(17, '4444444444444444444', 'Deseret Exteriors', 96, 4.5),
    item(18, TARGET_CID, 'Frame Restoration Utah LLC', 10, 4.9),
  ],
};

// A full list that simply does not contain the profile. This is a real miss and
// must stay a real miss -- the opposite of an unmeasured point.
const absentFixture = {
  items: Array.from({ length: 100 }, (unused, index) => item(
    index + 1,
    `90000000000000000${String(index).padStart(2, '0')}`,
    `Competitor ${index + 1} Roofing`,
    (index * 7) % 400,
    4.1,
  )),
};

const heberFixture = {
  items: [
    item(1, '1111111111111111111', 'Apex Roofing Co', 420, 4.8),
    item(2, '2222222222222222222', 'Beehive Roofing', 311, 4.7),
    item(3, HEBER_CID, 'Frame Restoration Utah LLC', 57, 5),
    item(4, '3333333333333333333', 'Canyon Roof Works', 208, 4.9),
  ],
};

// --- the committed grid ------------------------------------------------------

const config = validateGridConfig(JSON.parse(fs.readFileSync(CONFIG_PATH, 'utf8')));
assert.equal(config.gridId, 'utah-salt-lake-valley-maps-grid-v1');
assert.equal(config.target.gbpCid, TARGET_CID);
assert.equal(config.depth, 100);
assert.equal(config.spendCapUsd, 0.4);
assert.deepEqual(config.excludedProfiles.map(({ gbpCid }) => gbpCid), [HEBER_CID]);

const points = buildGridPoints(config);
assert.equal(points.length, 49);
assert.equal(points[0].id, 'r1c1');
// Row 1 is the northern edge so the rendered grid reads like a map.
assert.deepEqual(
  { lat: points[0].lat, lng: points[0].lng },
  { lat: 40.78, lng: -112.02 },
);
assert.deepEqual(
  { lat: points[48].lat, lng: points[48].lng },
  { lat: 40.52, lng: -111.8 },
);
assert.equal(points[0].locationCoordinate, '40.78,-112.02,13z');
assert.equal(points[7].lat, 40.736667, 'latitudes must be evenly spaced across 7 rows');
assert.equal(points[1].lng, -111.983333, 'longitudes must be evenly spaced across 7 columns');
assert.equal(new Set(points.map(({ locationCoordinate }) => locationCoordinate)).size, 49);
assert.equal(estimatedGridCost(config), 0.196, '49 points x 2 keywords x $0.002');

assert.deepEqual(buildRequestBody(config, points[0], 'roof repair'), [{
  keyword: 'roof repair',
  location_coordinate: '40.78,-112.02,13z',
  language_code: 'en',
  depth: 100,
}]);

// --- parsing -----------------------------------------------------------------

const found = extractMapRanking(foundFixture, target);
assert.equal(found.status, 'measured');
assert.equal(found.rank, 18);
assert.equal(found.resultsSeen, 5);
assert.equal(found.targetReviewsCount, 10);
assert.equal(found.targetRating, 4.9);
assert.deepEqual(found.topThree.map(({ rank, title, cid, reviewsCount, isTarget }) => ({ rank, title, cid, reviewsCount, isTarget })), [
  { rank: 1, title: 'Apex Roofing Co', cid: '1111111111111111111', reviewsCount: 420, isTarget: false },
  { rank: 2, title: 'Beehive Roofing', cid: '2222222222222222222', reviewsCount: 311, isTarget: false },
  { rank: 3, title: 'Canyon Roof Works', cid: '3333333333333333333', reviewsCount: 208, isTarget: false },
]);

const absent = extractMapRanking(absentFixture, target);
assert.equal(absent.rank, null);
assert.equal(absent.status, 'measured', 'a full readable list without the profile is a measured miss');
assert.equal(absent.resultsSeen, 100);
assert.equal(absent.targetReviewsCount, null);
assert.equal(absent.topThree.length, 3);

const heber = extractMapRanking(heberFixture, target);
assert.equal(heber.rank, null, 'the same-name Heber City profile must never be scored as the target');
assert.equal(heber.status, 'measured');
assert.equal(heber.targetReviewsCount, null, 'no review count may be attributed from another profile');
assert.equal(heber.topThree[2].cid, HEBER_CID);
assert.equal(heber.topThree[2].isTarget, false);
// And the target cid still wins when it is the one present under that name.
assert.equal(extractMapRanking({ items: [item(3, TARGET_CID, 'Frame Restoration Utah LLC', 10, 4.9)] }, target).rank, 3);

assert.equal(extractMapRanking(null, target).rank, null);
assert.equal(extractMapRanking({ items: [{ cid: TARGET_CID, title: 'Frame Restoration Utah LLC' }] }, target).status, 'unmeasured');

// --- collection, failures, and the report ------------------------------------

const smallConfig = validateGridConfig({
  ...config,
  grid: { ...config.grid, rows: 2, cols: 2 },
  keywords: [config.keywords[0]],
});
const smallPoints = buildGridPoints(smallConfig);
const FAILING_POINT = smallPoints[1].id;

const collected = await collectGrid(smallConfig, {
  call: ({ point }) => {
    if (point.id === FAILING_POINT) return Promise.reject(new Error('HTTP 502 Bad Gateway: upstream\n  timeout'));
    if (point.id === smallPoints[0].id) return Promise.resolve({ result: foundFixture, cost: 0.002 });
    if (point.id === smallPoints[2].id) return Promise.resolve({ result: heberFixture, cost: 0.002 });
    return Promise.resolve({ result: absentFixture, cost: 0.002 });
  },
});
assert.equal(collected.calls, 4);
assert.equal(collected.spentUsd, 0.008);

const failed = collected.observations.find((observation) => observation.point.id === FAILING_POINT);
assert.equal(failed.status, 'unmeasured');
assert.equal(failed.rank, null);
assert.equal(failed.unmeasuredReason, 'HTTP 502 Bad Gateway: upstream timeout');

const report = buildGridReport(smallConfig, collected, '2026-12-08T11:19:00.000Z');
assert.equal(report.date, '2026-12-08');
assert.equal(report.kind, 'frame-slv-google-maps-geo-grid');
assert.equal(report.summary.points, 4);
assert.equal(report.summary.measured, 3);
assert.equal(report.summary.unmeasured, 1, 'a failed request is unmeasured, never "not found"');
assert.equal(report.summary.found, 1);
assert.equal(report.summary.top3, 0);
assert.equal(report.summary.top10, 0);
assert.equal(report.summary.top20, 1);
assert.equal(report.summary.averageRankWhereFound, 18);
assert.equal(report.summary.bestRank, 18);
assert.equal(report.target.reviewsCount, 10);
assert.equal(report.target.rating, 4.9);
assert.deepEqual(report.target.reviewsCountSeen, [{ value: 10, points: 1 }]);
assert.equal(report.provider.observedGridCostUsd, 0.008);
assert.equal(report.provider.callsMade, 4);
assert.equal(report.keywords[0].cells.length, 4);
assert.equal(report.keywords[0].cells.find((cell) => cell.pointId === FAILING_POINT).status, 'unmeasured');

// Apex and Beehive are top-3 in two of the three readable viewports; the Heber
// profile is reported as a competitor by cid, never folded into the target.
const leaders = report.frequentTopThree;
assert.equal(leaders.length, 7, 'seven distinct profiles held a top-3 slot across the readable viewports');
assert.equal(leaders[0].title, 'Apex Roofing Co');
assert.equal(leaders[0].appearances, 2);
assert.equal(leaders[1].title, 'Beehive Roofing');
assert.equal(leaders[1].appearances, 2);
assert.equal(leaders[0].reviewsCount, 420);
assert.equal(leaders.some((leader) => leader.cid === HEBER_CID && leader.isTarget === false), true);
assert.equal(leaders.some((leader) => leader.isTarget === true), false);

// With more competitors than the readout holds, only the eight most frequent
// are kept -- the point of the list is who to displace, not a census.
const varietyConfig = { ...smallConfig, grid: { ...config.grid, rows: 3, cols: 3 } };
const varietyCollected = await collectGrid(varietyConfig, {
  call: ({ point }) => Promise.resolve({
    cost: 0.002,
    result: {
      items: [
        item(1, `7${point.id.replace(/\D/g, '')}11111111111111`, `Roofer ${point.id} A`, 100, 4.5),
        item(2, `7${point.id.replace(/\D/g, '')}22222222222222`, `Roofer ${point.id} B`, 90, 4.4),
        item(3, '1111111111111111111', 'Apex Roofing Co', 420, 4.8),
      ],
    },
  }),
});
const varietyLeaders = buildGridReport(varietyConfig, varietyCollected, '2026-12-08T11:19:00.000Z').frequentTopThree;
assert.equal(varietyLeaders.length, 8);
assert.equal(varietyLeaders[0].title, 'Apex Roofing Co');
assert.equal(varietyLeaders[0].appearances, 9);

const markdown = markdownGridReport(report);
assert.match(markdown, /^# Salt Lake Valley Maps geo-grid — 2026-12-08/m);
assert.match(markdown, /Profile cid: `5689850818145735734`/);
assert.match(markdown, /Reviews as seen: 10; rating as seen: 4\.9/);
assert.match(markdown, /Found at 1 of 4 measured queries/);
assert.match(markdown, /\?\?/, 'unmeasured points must render distinctly from "not found"');
assert.match(markdown, /--/);
assert.match(markdown, /Most frequent top-3 profiles/);
assert.match(markdown, /`\?\?` means the point could not be measured/);

// Nothing location-identifying about any business is persisted: no addresses in
// the dated report, the latest summary, or the human-readable readout.
for (const [label, payload] of [
  ['report', JSON.stringify(report)],
  ['latest', JSON.stringify(latestSummary(report))],
  ['markdown', markdown],
]) {
  assert.equal(payload.includes('Private Fixture Rd'), false, `${label} must not store provider addresses`);
  assert.equal(/"address"/.test(payload), false, `${label} must not carry an address field`);
}
assert.equal(latestSummary(report).keywords[0].summary.found, 1);
assert.equal('cells' in latestSummary(report).keywords[0], false, 'latest.json stays a summary');

// --- the spend cap -----------------------------------------------------------

// Config validation refuses a grid whose estimate already exceeds the cap, so
// the runtime ledger below is the backstop for the other failure: calls that
// cost MORE than the estimate. These configs are built directly for that reason.
assert.throws(
  () => validateGridConfig({ ...config, spendCapUsd: 0.05 }),
  /estimated run cost \$0\.1960 exceeds spendCapUsd \$0\.05/,
);
assert.throws(() => validateGridConfig({ ...config, spendCapUsd: 2 }), /must not exceed the \$1\.00 ceiling/);

const cappedConfig = { ...config, grid: { ...config.grid, rows: 2, cols: 2 }, keywords: [config.keywords[0]], spendCapUsd: 0.005 };
let cheapCalls = 0;
await assert.rejects(
  collectGrid(cappedConfig, {
    call: () => {
      cheapCalls += 1;
      return Promise.resolve({ result: absentFixture, cost: 0.002 });
    },
  }),
  (error) => {
    assert.ok(error instanceof SpendCapExceededError);
    assert.match(error.message, /Spend cap reached after 2 of 4 call\(s\): \$0\.0040 spent/);
    assert.match(error.message, /No report was written\./);
    return true;
  },
);
assert.equal(cheapCalls, 2, 'the cap must stop the run before the call that would cross it');

// A provider that charges more than the estimate (observed on another Frame
// account: $0.013 against an estimated $0.003) must still be caught by the
// cumulative task cost, not by the estimate.
const expensiveConfig = { ...cappedConfig, spendCapUsd: 0.02 };
let expensiveCalls = 0;
await assert.rejects(
  collectGrid(expensiveConfig, {
    call: () => {
      expensiveCalls += 1;
      return Promise.resolve({ result: absentFixture, cost: 0.013 });
    },
  }),
  (error) => {
    assert.ok(error instanceof SpendCapExceededError);
    assert.match(error.message, /\$0\.0260 spent/);
    return true;
  },
);
assert.equal(expensiveCalls, 2, 'cumulative provider-reported cost governs the cap, not the estimate');

// A call that fails is still charged, because the provider may still have billed
// it. Otherwise an endpoint failing fast would let the run spend without limit.
const failingConfig = { ...cappedConfig, spendCapUsd: 0.004 };
let failingCalls = 0;
await assert.rejects(
  collectGrid(failingConfig, {
    call: () => {
      failingCalls += 1;
      return Promise.reject(new Error('socket hang up'));
    },
  }),
  SpendCapExceededError,
);
assert.equal(failingCalls, 2);

// --- config validation -------------------------------------------------------

assert.throws(() => validateGridConfig({ ...config, target: { gbpCid: '' } }), /target\.gbpCid is required/);
assert.throws(() => validateGridConfig({ ...config, zoom: '13' }), /zoom must look like/);
assert.throws(() => validateGridConfig({ ...config, depth: 250 }), /depth must be an integer between 10 and 100/);
assert.throws(
  () => validateGridConfig({ ...config, grid: { ...config.grid, latMin: 40.9 } }),
  /grid\.latMin must be south of grid\.latMax/,
);
assert.throws(
  () => validateGridConfig({ ...config, keywords: [config.keywords[0], config.keywords[0]] }),
  /duplicate keyword id/,
);

console.log('dataforseo map grid tracker: all assertions passed');
