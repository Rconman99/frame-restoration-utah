#!/usr/bin/env node

/**
 * Weekly Google Maps geo-grid measurement for ONE verified Google Business
 * Profile across the Salt Lake Valley.
 *
 * The weekly panel tracker (scripts/dataforseo-rank-tracker.mjs) measures
 * city-named queries from a single provider location. Map results do not work
 * that way: Google ranks a profile differently for every viewport a homeowner
 * happens to be looking at, so "are we in the map pack for Sandy" has no single
 * answer. This script measures the same unbranded query from a fixed lattice of
 * map viewports and reports where the profile is actually returned.
 *
 * Measurement (proven by hand 2026-12-01, $0.002 per call):
 *   POST /v3/serp/google/maps/live/advanced
 *   [{ keyword, location_coordinate: "<lat>,<lng>,<zoom>", language_code, depth }]
 *
 * Non-negotiables:
 *   - Identity is the profile cid and nothing else. A second profile carries the
 *     same business name in Heber City, so a title match would silently score
 *     the wrong business. config.excludedProfiles records that collision.
 *   - A point whose request failed is `unmeasured`, never "not found". Those are
 *     opposite findings: one is a gap to close, the other is a blind spot.
 *   - Spend is capped. Live Maps calls are billed per call with no queue to
 *     inspect first, so the cap is enforced against cumulative provider-reported
 *     cost BEFORE each call and the run fails loudly rather than overspending.
 *   - Only business-level public facts are stored: title, cid, rank, review
 *     count, rating. Addresses returned by the provider are never written to
 *     disk -- this is a public repository and the target is a service-area
 *     business with a hidden address.
 *
 * Usage:
 *   node scripts/dataforseo-map-grid-tracker.mjs --dry-run
 *   node scripts/dataforseo-map-grid-tracker.mjs [--config <path>] [--spend-cap <usd>]
 * Env: DATAFORSEO_LOGIN, DATAFORSEO_PASSWORD (live runs only).
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_CONFIG_PATH = path.join(
  REPO_ROOT,
  'data',
  'rank-tracker',
  'map-grid',
  'salt-lake-valley',
  'grid-config.json',
);
const API_ROOT = 'https://api.dataforseo.com/v3';
const MAPS_ENDPOINT = '/serp/google/maps/live/advanced';
// Observed cost of one maps/live/advanced call on 2026-12-01. Used for the
// dry-run estimate and as the charge assumed for a call whose response never
// arrived -- a failed call may still have been billed, so it must not be free
// in the ledger that guards the cap.
const DEFAULT_COST_PER_CALL_USD = 0.002;
// A fat-fingered cap is the one way this script could spend real money without
// anybody noticing, so no config or flag may raise it past a dollar.
const HARD_SPEND_CEILING_USD = 1;
const TOP_THREE_LEADERS = 8;

const cleanText = (value) => String(value ?? '').replace(/\s+/g, ' ').trim() || null;

const round = (value, places) => Number(value.toFixed(places));

function reviewsCount(item) {
  const value = item?.rating?.votes_count;
  return Number.isFinite(value) ? value : null;
}

function ratingValue(item) {
  const value = item?.rating?.value;
  return Number.isFinite(value) ? round(Number(value), 2) : null;
}

// Provider and network failures carry arbitrary response text. Keep one short
// single-line reason so a report stays readable and cannot smuggle a payload.
export function unmeasuredReason(message) {
  return String(message ?? 'unknown error').replace(/\s+/g, ' ').trim().slice(0, 200)
    || 'unknown error';
}

export function validateGridConfig(config) {
  const errors = [];
  if (config?.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (!config?.gridId) errors.push('gridId is required');
  if (!config?.languageCode) errors.push('languageCode is required');
  if (!/^\d{1,2}z$/.test(String(config?.zoom || ''))) errors.push('zoom must look like "13z"');
  if (!Number.isInteger(config?.depth) || config.depth < 10 || config.depth > 100) {
    errors.push('depth must be an integer between 10 and 100');
  }
  if (!/^\d{5,}$/.test(String(config?.target?.gbpCid || ''))) {
    errors.push('target.gbpCid is required and must be the numeric profile cid');
  }
  const grid = config?.grid;
  for (const key of ['rows', 'cols']) {
    if (!Number.isInteger(grid?.[key]) || grid[key] < 2 || grid[key] > 20) {
      errors.push(`grid.${key} must be an integer between 2 and 20`);
    }
  }
  for (const key of ['latMin', 'latMax', 'lngMin', 'lngMax']) {
    if (!Number.isFinite(grid?.[key])) errors.push(`grid.${key} must be a number`);
  }
  if (Number.isFinite(grid?.latMin) && Number.isFinite(grid?.latMax) && grid.latMin >= grid.latMax) {
    errors.push('grid.latMin must be south of grid.latMax');
  }
  if (Number.isFinite(grid?.lngMin) && Number.isFinite(grid?.lngMax) && grid.lngMin >= grid.lngMax) {
    errors.push('grid.lngMin must be west of grid.lngMax');
  }
  if (!Array.isArray(config?.keywords) || config.keywords.length === 0) {
    errors.push('at least one keyword is required');
  }
  const ids = new Set();
  for (const keyword of config?.keywords || []) {
    if (!keyword?.id || !keyword?.keyword) errors.push('every keyword needs id and keyword');
    if (ids.has(keyword?.id)) errors.push(`duplicate keyword id: ${keyword.id}`);
    ids.add(keyword?.id);
  }
  const costPerCall = config?.costPerCallUsd ?? DEFAULT_COST_PER_CALL_USD;
  if (!Number.isFinite(costPerCall) || costPerCall <= 0) {
    errors.push('costPerCallUsd must be a positive number');
  }
  if (!Number.isFinite(config?.spendCapUsd) || config.spendCapUsd <= 0) {
    errors.push('spendCapUsd must be a positive number');
  } else if (config.spendCapUsd > HARD_SPEND_CEILING_USD) {
    errors.push(`spendCapUsd must not exceed the $${HARD_SPEND_CEILING_USD.toFixed(2)} ceiling`);
  }
  if (errors.length) throw new Error(`Invalid map grid config:\n- ${errors.join('\n- ')}`);
  // The estimate is refused against the cap here, before any spend, so growing
  // the grid or the keyword list can never quietly abort a paid run halfway.
  const estimate = estimatedGridCost(config);
  if (estimate > config.spendCapUsd) {
    throw new Error(
      `Invalid map grid config:\n- estimated run cost $${estimate.toFixed(4)} exceeds spendCapUsd $${config.spendCapUsd.toFixed(2)}`,
    );
  }
  return config;
}

export function buildGridPoints(config) {
  const { rows, cols, latMin, latMax, lngMin, lngMax } = config.grid;
  const latStep = (latMax - latMin) / (rows - 1);
  const lngStep = (lngMax - lngMin) / (cols - 1);
  const points = [];
  for (let row = 0; row < rows; row += 1) {
    // Row 0 is the northernmost latitude so every text grid reads like a map.
    const lat = round(latMax - (row * latStep), 6);
    for (let col = 0; col < cols; col += 1) {
      const lng = round(lngMin + (col * lngStep), 6);
      points.push({
        id: `r${row + 1}c${col + 1}`,
        row: row + 1,
        col: col + 1,
        lat,
        lng,
        locationCoordinate: `${lat},${lng},${config.zoom}`,
      });
    }
  }
  return points;
}

export function costPerCall(config) {
  return config.costPerCallUsd ?? DEFAULT_COST_PER_CALL_USD;
}

export function estimatedGridCost(config) {
  const points = config.grid.rows * config.grid.cols;
  return round(points * config.keywords.length * costPerCall(config), 4);
}

export function buildRequestBody(config, point, keyword) {
  return [{
    keyword,
    location_coordinate: point.locationCoordinate,
    language_code: config.languageCode,
    depth: config.depth,
  }];
}

export function extractMapRanking(result, target) {
  const items = Array.isArray(result?.items) ? result.items : [];
  const expectedCid = String(target?.gbpCid || '');
  const reading = {
    status: 'measured',
    unmeasuredReason: null,
    rank: null,
    resultsSeen: items.length,
    targetReviewsCount: null,
    targetRating: null,
    topThree: [],
  };
  for (const item of items) {
    // cid only. A second profile carries the same business name, so matching on
    // title would score the wrong business as if it were this one.
    const cid = item?.cid == null ? null : String(item.cid);
    const rank = Number.isInteger(item?.rank_group) ? item.rank_group : null;
    const isTarget = Boolean(cid && expectedCid && cid === expectedCid);
    if (isTarget && reading.rank === null) {
      if (rank === null) {
        reading.status = 'unmeasured';
        reading.unmeasuredReason = 'target profile returned without a rank_group';
      }
      reading.rank = rank;
      reading.targetReviewsCount = reviewsCount(item);
      reading.targetRating = ratingValue(item);
    }
    if (rank !== null && rank <= 3) {
      reading.topThree.push({
        rank,
        title: cleanText(item.title),
        cid,
        reviewsCount: reviewsCount(item),
        rating: ratingValue(item),
        isTarget,
      });
    }
  }
  reading.topThree.sort((a, b) => a.rank - b.rank);
  reading.topThree = reading.topThree.slice(0, 3);
  return reading;
}

export class SpendCapExceededError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SpendCapExceededError';
  }
}

/**
 * Runs the whole lattice. `call` receives { body, point, keyword } and resolves
 * { result, cost }; it is injected so the cap, the failure path and the parser
 * are all testable without buying anything.
 */
export async function collectGrid(config, { call, onObservation } = {}) {
  const points = buildGridPoints(config);
  const perCall = costPerCall(config);
  const cap = config.spendCapUsd;
  const planned = points.length * config.keywords.length;
  const observations = [];
  let spentUsd = 0;
  let calls = 0;

  for (const { id: keywordId, keyword } of config.keywords) {
    for (const point of points) {
      // Checked before the call, against what the provider has actually charged
      // so far plus what the next call is known to cost. A run that would cross
      // the cap stops here and fails; it never writes a partial report, because
      // half a lattice read as a weekly measurement is a false trend line.
      if (spentUsd + perCall > cap + 1e-9) {
        throw new SpendCapExceededError(
          `Spend cap reached after ${calls} of ${planned} call(s): $${spentUsd.toFixed(4)} spent, `
          + `next call ~$${perCall.toFixed(4)}, cap $${cap.toFixed(2)}. No report was written.`,
        );
      }
      const cell = { keywordId, keyword, point };
      let observation;
      try {
        const { result, cost } = await call({ body: buildRequestBody(config, point, keyword), point, keyword });
        spentUsd += Number.isFinite(cost) ? cost : perCall;
        observation = { ...cell, ...extractMapRanking(result, config.target) };
      } catch (error) {
        // A call that threw may still have been billed, so it is charged at the
        // known rate rather than treated as free.
        spentUsd += perCall;
        observation = {
          ...cell,
          status: 'unmeasured',
          unmeasuredReason: unmeasuredReason(error?.message),
          rank: null,
          resultsSeen: null,
          targetReviewsCount: null,
          targetRating: null,
          topThree: [],
        };
      }
      calls += 1;
      observations.push(observation);
      if (onObservation) onObservation(observation);
    }
  }
  return { observations, points, calls, planned, spentUsd: round(spentUsd, 4) };
}

function rankSummary(observations) {
  const measured = observations.filter((observation) => observation.status === 'measured');
  const found = measured.filter((observation) => observation.rank !== null);
  const ranks = found.map((observation) => observation.rank);
  return {
    points: observations.length,
    measured: measured.length,
    unmeasured: observations.length - measured.length,
    found: found.length,
    top3: ranks.filter((rank) => rank <= 3).length,
    top10: ranks.filter((rank) => rank <= 10).length,
    top20: ranks.filter((rank) => rank <= 20).length,
    averageRankWhereFound: ranks.length
      ? round(ranks.reduce((sum, rank) => sum + rank, 0) / ranks.length, 1)
      : null,
    bestRank: ranks.length ? Math.min(...ranks) : null,
    worstRank: ranks.length ? Math.max(...ranks) : null,
  };
}

// What the target's own listing showed while it was being measured. Reported as
// the value seen most often plus every distinct value, because a mid-week review
// landing mid-run is real and must not be averaged into a number nobody saw.
function observedProfileFacts(observations) {
  const tally = (values) => {
    const counts = new Map();
    for (const value of values) {
      if (value === null || value === undefined) continue;
      counts.set(value, (counts.get(value) || 0) + 1);
    }
    const seen = [...counts.entries()]
      .sort((a, b) => b[1] - a[1] || a[0] - b[0])
      .map(([value, points]) => ({ value, points }));
    return { value: seen.length ? seen[0].value : null, seen };
  };
  const reviews = tally(observations.map((observation) => observation.targetReviewsCount));
  const rating = tally(observations.map((observation) => observation.targetRating));
  return {
    reviewsCount: reviews.value,
    reviewsCountSeen: reviews.seen,
    rating: rating.value,
    ratingSeen: rating.seen,
  };
}

function frequentTopThree(observations, limit = TOP_THREE_LEADERS) {
  const byCid = new Map();
  for (const observation of observations) {
    for (const leader of observation.topThree) {
      const key = leader.cid || `title:${leader.title || 'unknown'}`;
      const entry = byCid.get(key) || {
        cid: leader.cid,
        title: leader.title,
        appearances: 0,
        reviewsCount: leader.reviewsCount,
        rating: leader.rating,
        isTarget: leader.isTarget,
      };
      entry.appearances += 1;
      if (entry.reviewsCount === null) entry.reviewsCount = leader.reviewsCount;
      if (entry.rating === null) entry.rating = leader.rating;
      if (!entry.title) entry.title = leader.title;
      byCid.set(key, entry);
    }
  }
  return [...byCid.values()]
    .sort((a, b) => b.appearances - a.appearances
      || (b.reviewsCount ?? -1) - (a.reviewsCount ?? -1)
      || String(a.title).localeCompare(String(b.title)))
    .slice(0, limit);
}

export function buildGridReport(config, collected, observedAt = new Date().toISOString()) {
  const { observations, points, calls, planned, spentUsd } = collected;
  const date = observedAt.slice(0, 10);
  const keywords = config.keywords.map(({ id, keyword }) => {
    const forKeyword = observations.filter((observation) => observation.keywordId === id);
    return {
      id,
      keyword,
      summary: rankSummary(forKeyword),
      cells: forKeyword.map((observation) => ({
        pointId: observation.point.id,
        row: observation.point.row,
        col: observation.point.col,
        lat: observation.point.lat,
        lng: observation.point.lng,
        status: observation.status,
        rank: observation.rank,
        resultsSeen: observation.resultsSeen,
        unmeasuredReason: observation.unmeasuredReason ?? null,
      })),
    };
  });

  return {
    schemaVersion: 1,
    kind: 'frame-slv-google-maps-geo-grid',
    gridId: config.gridId,
    observedAt,
    date,
    market: config.market ?? null,
    service: config.service ?? null,
    provider: {
      name: config.provider,
      mode: config.mode,
      endpoint: MAPS_ENDPOINT,
      languageCode: config.languageCode,
      zoom: config.zoom,
      depth: config.depth,
      costPerCallUsd: costPerCall(config),
      estimatedGridCostUsd: estimatedGridCost(config),
      observedGridCostUsd: round(spentUsd, 4),
      spendCapUsd: config.spendCapUsd,
      callsPlanned: planned,
      callsMade: calls,
    },
    grid: {
      rows: config.grid.rows,
      cols: config.grid.cols,
      latMin: config.grid.latMin,
      latMax: config.grid.latMax,
      lngMin: config.grid.lngMin,
      lngMax: config.grid.lngMax,
      points: points.length,
    },
    target: {
      gbpCid: String(config.target.gbpCid),
      businessName: config.target.businessName ?? null,
      ...observedProfileFacts(observations),
    },
    excludedProfiles: config.excludedProfiles ?? [],
    scopeGuard: config.scopeGuard ?? null,
    summary: rankSummary(observations),
    keywords,
    frequentTopThree: frequentTopThree(observations),
  };
}

function renderCellGrid(report, keyword) {
  const byPoint = new Map(keyword.cells.map((cell) => [`${cell.row}:${cell.col}`, cell]));
  const header = ['  lat \\ lng'];
  for (let col = 1; col <= report.grid.cols; col += 1) {
    const cell = byPoint.get(`1:${col}`);
    header.push(String(cell ? cell.lng.toFixed(3) : `c${col}`).padStart(8));
  }
  const lines = [header.join(' ')];
  for (let row = 1; row <= report.grid.rows; row += 1) {
    const first = byPoint.get(`${row}:1`);
    const cells = [String(first ? first.lat.toFixed(3) : `r${row}`).padStart(10)];
    for (let col = 1; col <= report.grid.cols; col += 1) {
      const cell = byPoint.get(`${row}:${col}`);
      let text = '??';
      if (cell && cell.status === 'measured') text = cell.rank === null ? '--' : String(cell.rank);
      cells.push(text.padStart(8));
    }
    lines.push(cells.join(' '));
  }
  return lines.join('\n');
}

export function markdownGridReport(report) {
  const value = (input) => (input === null || input === undefined ? 'not seen' : String(input));
  const keywordSections = report.keywords.flatMap((keyword) => [
    `### ${keyword.keyword}`,
    '',
    '```',
    renderCellGrid(report, keyword),
    '```',
    '',
    `- Found at ${keyword.summary.found} of ${keyword.summary.points} points `
      + `(top 3: ${keyword.summary.top3}, top 10: ${keyword.summary.top10}, top 20: ${keyword.summary.top20}).`,
    `- Unmeasured points: ${keyword.summary.unmeasured}.`,
    `- Average rank where found: ${value(keyword.summary.averageRankWhereFound)} `
      + `(best ${value(keyword.summary.bestRank)}, worst ${value(keyword.summary.worstRank)}).`,
    '',
  ]);
  const leaderRows = report.frequentTopThree.map((leader) => (
    `| ${leader.title || 'unknown'}${leader.isTarget ? ' (target)' : ''} `
    + `| ${leader.cid || 'unknown'} | ${leader.appearances} | ${value(leader.reviewsCount)} | ${value(leader.rating)} |`
  ));

  return `# Salt Lake Valley Maps geo-grid — ${report.date}\n\n`
    + `- Grid: \`${report.gridId}\`\n`
    + `- Provider: ${report.provider.name} ${report.provider.mode} (depth ${report.provider.depth}, zoom ${report.provider.zoom})\n`
    + `- Lattice: ${report.grid.rows} x ${report.grid.cols} points, `
    + `lat ${report.grid.latMin} to ${report.grid.latMax}, lng ${report.grid.lngMin} to ${report.grid.lngMax}\n`
    + `- Observed: ${report.observedAt}\n`
    + `- Calls: ${report.provider.callsMade} of ${report.provider.callsPlanned} planned; `
    + `cost $${report.provider.observedGridCostUsd.toFixed(4)} against a $${report.provider.spendCapUsd.toFixed(2)} cap\n\n`
    + '## Target profile\n\n'
    + `- Profile cid: \`${report.target.gbpCid}\`${report.target.businessName ? ` (${report.target.businessName})` : ''}\n`
    + `- Reviews as seen: ${value(report.target.reviewsCount)}; rating as seen: ${value(report.target.rating)}\n`
    + `- Found at ${report.summary.found} of ${report.summary.points} measured queries `
    + `(top 3: ${report.summary.top3}, top 10: ${report.summary.top10}, top 20: ${report.summary.top20}); `
    + `unmeasured ${report.summary.unmeasured}\n`
    + `- Average rank where found: ${value(report.summary.averageRankWhereFound)} (best ${value(report.summary.bestRank)})\n\n`
    + '## Rank by viewport\n\n'
    + `${keywordSections.join('\n')}`
    + '## Most frequent top-3 profiles\n\n'
    + '| Business | Profile cid | Top-3 appearances | Reviews | Rating |\n'
    + '|---|---|---:|---:|---:|\n'
    + `${leaderRows.join('\n')}\n\n`
    + '> A rank is what that one map viewport returned at the measured depth. `--` means the profile was '
    + 'not in that viewport\'s results; `??` means the point could not be measured, which is a blind spot '
    + 'and not a ranking claim in either direction.\n'
    + '> Identity is the profile cid only. A second profile carries the same business name in another county '
    + 'and is never scored here.\n';
}

export function latestSummary(report) {
  return {
    schemaVersion: report.schemaVersion,
    kind: report.kind,
    gridId: report.gridId,
    observedAt: report.observedAt,
    date: report.date,
    grid: report.grid,
    provider: report.provider,
    target: report.target,
    summary: report.summary,
    keywords: report.keywords.map(({ id, keyword, summary }) => ({ id, keyword, summary })),
    frequentTopThree: report.frequentTopThree,
    reportPath: `${report.date}.json`,
  };
}

async function atomicWrite(filePath, contents) {
  const tempPath = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tempPath, contents, 'utf8');
  await fs.rename(tempPath, filePath);
}

async function persistReport(report, outputDir) {
  await fs.mkdir(outputDir, { recursive: true });
  await atomicWrite(path.join(outputDir, `${report.date}.json`), `${JSON.stringify(report, null, 2)}\n`);
  await atomicWrite(path.join(outputDir, 'latest.json'), `${JSON.stringify(latestSummary(report), null, 2)}\n`);
  await atomicWrite(path.join(outputDir, 'latest.md'), markdownGridReport(report));
}

function credentials() {
  const login = process.env.DATAFORSEO_LOGIN;
  const password = process.env.DATAFORSEO_PASSWORD;
  if (!login || !password) throw new Error('DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD are required');
  return Buffer.from(`${login}:${password}`).toString('base64');
}

// One attempt only: this endpoint is billed per call, so a retry is a second
// purchase. A failed point is recorded as unmeasured instead.
async function providerCall(auth, body) {
  const response = await fetch(`${API_ROOT}${MAPS_ENDPOINT}`, {
    method: 'POST',
    headers: {
      Authorization: `Basic ${auth}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(90_000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}: ${text.slice(0, 200)}`);
  const json = JSON.parse(text);
  if (json.status_code && json.status_code !== 20000) {
    throw new Error(`${json.status_code} ${json.status_message || 'provider error'}`);
  }
  const task = Array.isArray(json.tasks) ? json.tasks[0] : null;
  if (!task) throw new Error('provider returned no task');
  if (task.status_code && task.status_code !== 20000) {
    throw new Error(`${task.status_code} ${task.status_message || 'task error'}`);
  }
  const result = Array.isArray(task.result) ? task.result[0] : null;
  if (!result) throw new Error('provider returned no result');
  return { result, cost: Number.isFinite(task.cost) ? task.cost : null };
}

function repoPath(relativeOrAbsolute) {
  const resolved = path.resolve(REPO_ROOT, relativeOrAbsolute);
  const relative = path.relative(REPO_ROOT, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Map grid path must stay inside the repository: ${relativeOrAbsolute}`);
  }
  return resolved;
}

function argValue(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return null;
  if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`${name} requires a value`);
  return args[index + 1];
}

async function main(args = process.argv.slice(2)) {
  const dryRun = args.includes('--dry-run');
  const configPath = args.includes('--config') ? repoPath(argValue(args, '--config')) : DEFAULT_CONFIG_PATH;
  const raw = JSON.parse(await fs.readFile(configPath, 'utf8'));
  const capOverride = argValue(args, '--spend-cap');
  if (capOverride !== null) raw.spendCapUsd = Number(capOverride);
  const config = validateGridConfig(raw);
  const outputDir = path.dirname(configPath);
  const points = buildGridPoints(config);
  const planned = points.length * config.keywords.length;

  if (dryRun) {
    console.log(`Validated ${config.gridId}: ${points.length} points x ${config.keywords.length} keyword(s) = ${planned} call(s).`);
    console.log(`Estimated cost: $${estimatedGridCost(config).toFixed(4)} at $${costPerCall(config).toFixed(4)}/call, cap $${config.spendCapUsd.toFixed(2)}.`);
    console.log(`Keywords: ${config.keywords.map(({ keyword }) => keyword).join(', ')}.`);
    console.log(`Target profile cid: ${config.target.gbpCid}. Excluded same-name profiles: ${(config.excludedProfiles || []).map(({ gbpCid }) => gbpCid).join(', ') || 'none'}.`);
    console.log('Points (lat,lng,zoom):');
    for (const point of points) console.log(`  ${point.id} ${point.locationCoordinate}`);
    console.log('Dry run made no provider calls and wrote no files.');
    return;
  }

  console.log(`Measuring ${planned} map viewport(s) for ${config.gridId} (cap $${config.spendCapUsd.toFixed(2)}).`);
  const auth = credentials();
  const collected = await collectGrid(config, {
    call: ({ body }) => providerCall(auth, body),
  });
  const report = buildGridReport(config, collected);
  if (report.summary.measured === 0) {
    throw new Error(`Every one of ${collected.calls} call(s) failed; nothing was measured, so no report was written.`);
  }
  await persistReport(report, outputDir);
  console.log(
    `Wrote ${report.date} ${report.gridId}: found ${report.summary.found}/${report.summary.points} `
    + `(top 3 ${report.summary.top3}, top 10 ${report.summary.top10}, top 20 ${report.summary.top20}), `
    + `unmeasured ${report.summary.unmeasured}, average rank where found ${report.summary.averageRankWhereFound ?? 'n/a'}, `
    + `spent $${report.provider.observedGridCostUsd.toFixed(4)}.`,
  );
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Map grid tracker failed: ${error.message}`);
    process.exitCode = 1;
  });
}
