import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  buildReport,
  buildTaskMatrix,
  buildTasks,
  estimatedPanelCost,
  extractRank,
  isRetryableTaskError,
  markdownReport,
  validateConfig,
  validateRegistry,
} from './dataforseo-rank-tracker.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

const config = validateConfig({
  schemaVersion: 1,
  panelId: 'test-panel',
  city: 'Salt Lake City',
  market: 'utah',
  service: 'roofing-contractor-salt-lake-city',
  provider: 'DataForSEO',
  mode: 'task-queue',
  locationName: 'Salt Lake City,Utah,United States',
  languageCode: 'en',
  device: 'mobile',
  os: 'android',
  depth: 30,
  loadAsyncAiOverview: true,
  target: {
    domain: 'framerestorationutah.com',
    businessName: 'Frame Restoration Utah LLC',
    gbpCid: '5689850818145735734',
    phone: '435-292-8802',
  },
  keywords: [{ id: 'slc-repair', keyword: 'roof repair salt lake city' }],
});

const fixture = {
  items: [
    {
      type: 'ai_overview',
      references: [
        { url: 'https://competitor.example/slc', title: 'Competitor guide' },
        { url: 'https://www.framerestorationutah.com/locations/salt-lake-city', title: 'Frame SLC' },
      ],
    },
    {
      type: 'local_pack',
      rank_group: 1,
      cid: '111',
      title: 'Competitor Roofing',
      domain: 'competitor.example',
      is_paid: true,
    },
    {
      type: 'local_pack',
      rank_group: 2,
      cid: '5689850818145735734',
      title: 'Frame Restoration Utah LLC.',
      domain: 'framerestorationutah.com',
    },
    {
      type: 'organic',
      rank_group: 1,
      domain: 'competitor.example',
      url: 'https://competitor.example/slc',
      title: 'Competitor roofing page',
    },
    {
      type: 'organic',
      rank_group: 7,
      domain: 'www.framerestorationutah.com',
      url: 'https://www.framerestorationutah.com/locations/salt-lake-city',
    },
  ],
};

const reading = extractRank(fixture, config.target);
assert.equal(reading.organicRank, 7);
assert.equal(reading.mapPackPresent, true);
assert.equal(reading.mapPackRank, 1);
assert.equal(reading.aiOverviewPresent, true);
assert.equal(reading.aiOverviewCited, true);
assert.deepEqual(reading.organicLeaders, [{
  rank: 1,
  domain: 'competitor.example',
  url: 'https://competitor.example/slc',
  title: 'Competitor roofing page',
  isTarget: false,
}]);
assert.deepEqual(reading.mapPackLeaders.map(({ rank, name, cid, isTarget }) => ({ rank, name, cid, isTarget })), [
  { rank: 1, name: 'Frame Restoration Utah LLC.', cid: '5689850818145735734', isTarget: true },
]);
assert.deepEqual(reading.paidMapPackLeaders.map(({ rank, name, cid, isTarget }) => ({ rank, name, cid, isTarget })), [
  { rank: 1, name: 'Competitor Roofing', cid: '111', isTarget: false },
]);
assert.deepEqual(reading.aiOverviewSources.map(({ domain, isTarget }) => ({ domain, isTarget })), [
  { domain: 'competitor.example', isTarget: false },
  { domain: 'framerestorationutah.com', isTarget: true },
]);
assert.deepEqual(reading.serpFeatures, ['ai_overview', 'local_pack']);

assert.equal(extractRank(null, config.target).organicRank, null);
assert.equal(extractRank({ items: [{}] }, config.target).mapPackRank, null);
assert.equal(extractRank(fixture, { ...config.target, gbpCid: 'missing' }).mapPackRank, null);

const tasks = buildTasks(config);
assert.equal(tasks[0].location_name, 'Salt Lake City,Utah,United States');
assert.equal(tasks[0].device, 'mobile');
assert.equal(tasks[0].depth, 30);
assert.equal(tasks[0].tag, 'slc-repair');
assert.equal(tasks[0].priority, 2, 'tasks must be posted at high priority so the panel lands inside the poll window');
assert.equal(tasks[0].resolve_goto_urls, true, 'priority 2 defaults this to false, which blinded the panel for five weeks');
assert.equal(buildTaskMatrix([config]).length, 1);
assert.throws(() => buildTaskMatrix([config, config]), /Duplicate keyword id across rank panels/);
assert.equal(estimatedPanelCost(config), 0.0048); // priority 2 = 2x

const report = buildReport(config, new Map([['slc-repair', fixture]]), '2026-08-11T20:04:27.000Z');
assert.equal(report.date, '2026-08-11');
assert.equal(report.city, 'Salt Lake City');
assert.equal(report.summary.organicRanked, 1);
assert.equal(report.summary.mapPackMatched, 1);
assert.equal(report.summary.aiOverviewCitations, 1);
assert.equal(report.results[0].rankingUrl, 'https://www.framerestorationutah.com/locations/salt-lake-city');
assert.match(markdownReport(report), /^# Salt Lake City Google rank tracker — 2026-08-11/m);
assert.match(markdownReport(report), /## Displacement targets/);
assert.match(markdownReport(report), /Organic top 3: #1 competitor\.example/);
assert.match(markdownReport(report), /Map-pack top 3: #1 Frame Restoration Utah LLC\. \[CID 5689850818145735734\] \(Frame\)/);
assert.match(markdownReport(report), /Paid local placements \(excluded from Maps rank\): #1 Competitor Roofing \[CID 111\]/);
assert.match(markdownReport(report), /fixed top-30 mobile panel/);

const nestedLocalPack = extractRank({
  items: [{
    type: 'local_pack',
    items: [
      { title: 'One Roofing', cid: 'one' },
      { title: 'Two Roofing', cid: '5689850818145735734' },
      { title: 'Three Roofing', cid: 'three' },
      { title: 'Four Roofing', cid: 'four' },
    ],
  }],
}, config.target);
assert.equal(nestedLocalPack.mapPackRank, 2);
assert.deepEqual(nestedLocalPack.mapPackLeaders.map(({ rank, name }) => ({ rank, name })), [
  { rank: 1, name: 'One Roofing' },
  { rank: 2, name: 'Two Roofing' },
  { rank: 3, name: 'Three Roofing' },
]);

const paidOnlyLocalPack = extractRank({ items: [{
  type: 'local_pack', title: 'Paid Roofer', cid: '5689850818145735734', is_paid: true,
}] }, config.target);
assert.equal(paidOnlyLocalPack.mapPackPresent, false);
assert.equal(paidOnlyLocalPack.mapPackRank, null, 'paid target placement must never satisfy the organic Maps goal');
assert.equal(paidOnlyLocalPack.paidMapPackPresent, true);
assert.equal(paidOnlyLocalPack.paidMapPackLeaders[0].isTarget, true);

const urlOnlyTarget = extractRank({ items: [{
  type: 'organic', rank_group: 1, url: 'https://www.framerestorationutah.com/locations/salt-lake-city', title: 'Frame',
}] }, config.target);
assert.equal(urlOnlyTarget.organicRank, 1);
assert.equal(urlOnlyTarget.organicLeaders[0].isTarget, true);

// Google wrapped every organic link behind https://google.com/goto from
// 2026-11-02. Observed shape: domain "google.com", an opaque payload, and the
// real destination left only in the breadcrumb Google rendered.
const GOTO = 'https://google.com/goto?url=CAESdAHEIkXXopaquepayload&gsessionid=opaque';

const wrappedResolvable = extractRank({
  items: [
    { type: 'organic', rank_group: 1, domain: 'google.com', url: GOTO, breadcrumb: 'https://www.competitor.example', website_name: 'Competitor', title: 'Competitor roofing page' },
    { type: 'organic', rank_group: 9, domain: 'google.com', url: GOTO, breadcrumb: 'https://www.framerestorationutah.com', website_name: 'Frame Restoration Utah', title: 'Frame' },
  ],
}, config.target);
assert.equal(wrappedResolvable.organicRank, 9, 'the breadcrumb host must still find the target behind a wrapper');
assert.equal(wrappedResolvable.rankingUrl, null, 'a wrapper hides the path, so no page URL may be claimed');
assert.equal(wrappedResolvable.organicStatus, 'measured');
assert.equal(wrappedResolvable.unresolvedOrganicItems, 0);
assert.deepEqual(wrappedResolvable.organicLeaders, [{
  rank: 1,
  domain: 'competitor.example',
  url: null,
  title: 'Competitor roofing page',
  isTarget: false,
}]);

// Social and video results print engagement text where the display URL goes, so
// a wrapped one of those leaves nothing to resolve.
const wrappedBlind = extractRank({
  items: [
    { type: 'organic', rank_group: 1, domain: 'google.com', url: GOTO, breadcrumb: '480+ followers', website_name: 'Facebook · A Roofing Group', title: 'A Roofing Group' },
    { type: 'organic', rank_group: 2, domain: 'google.com', url: GOTO, breadcrumb: 'https://www.competitor.example', title: 'Competitor roofing page' },
  ],
}, config.target);
assert.equal(wrappedBlind.organicRank, null);
assert.equal(wrappedBlind.unresolvedOrganicItems, 1);
assert.equal(wrappedBlind.organicStatus, 'unmeasured', 'an unreadable result makes a missing rank unmeasured, never unranked');
assert.equal(wrappedBlind.organicLeaders[0].domain, null);

// A readable SERP without the target is a real miss and must stay a real miss.
const readableMiss = extractRank({
  items: [{ type: 'organic', rank_group: 1, domain: 'competitor.example', url: 'https://competitor.example/slc', title: 'Competitor' }],
}, config.target);
assert.equal(readableMiss.organicRank, null);
assert.equal(readableMiss.organicStatus, 'measured', 'null must still mean not-in-depth when every destination was readable');
assert.equal(readableMiss.unresolvedOrganicItems, 0);

// The pre-wrapper shape still has to parse exactly as it did before.
const plainUrlShape = extractRank(fixture, config.target);
assert.equal(plainUrlShape.organicRank, 7);
assert.equal(plainUrlShape.rankingUrl, 'https://www.framerestorationutah.com/locations/salt-lake-city');
assert.equal(plainUrlShape.organicStatus, 'measured');
assert.equal(plainUrlShape.unresolvedOrganicItems, 0);
assert.equal(plainUrlShape.aiOverviewCitationStatus, 'measured');

// An AI Overview whose references are wrapped cannot prove the target is absent.
const wrappedOverview = extractRank({
  items: [{
    type: 'ai_overview',
    references: [
      { url: GOTO, domain: 'google.com', source: 'Reddit', title: 'Roofer recommendation' },
      { url: 'https://competitor.example/slc', domain: 'competitor.example', source: 'competitor.example', title: 'Competitor' },
    ],
  }],
}, config.target);
assert.equal(wrappedOverview.aiOverviewCited, false);
assert.equal(wrappedOverview.unresolvedAiOverviewSources, 1);
assert.equal(wrappedOverview.aiOverviewCitationStatus, 'unmeasured');
assert.deepEqual(wrappedOverview.aiOverviewSources.map(({ domain }) => domain), ['competitor.example']);

// A wrapped reference whose source names the real host is still measurable.
const wrappedOverviewBySource = extractRank({
  items: [{
    type: 'ai_overview',
    references: [{ url: GOTO, domain: 'google.com', source: 'www.framerestorationutah.com', title: 'Frame' }],
  }],
}, config.target);
assert.equal(wrappedOverviewBySource.aiOverviewCited, true);
assert.equal(wrappedOverviewBySource.unresolvedAiOverviewSources, 0);
assert.equal(wrappedOverviewBySource.aiOverviewCitationStatus, 'measured');

const blindReport = buildReport(config, new Map([['slc-repair', {
  items: [{ type: 'organic', rank_group: 1, domain: 'google.com', url: GOTO, breadcrumb: '480+ followers', title: 'A Roofing Group' }],
}]]), '2026-11-30T09:16:00.000Z');
assert.equal(blindReport.summary.organicRanked, 0);
assert.equal(blindReport.summary.organicUnmeasured, 1);
assert.match(markdownReport(blindReport), /Unmeasured \(1 unreadable result\(s\)\)/);
assert.match(markdownReport(blindReport), /Unmeasured is not a ranking claim/);

assert.throws(
  () => validateConfig({ ...config, keywords: [{ id: 'same', keyword: 'one' }, { id: 'same', keyword: 'two' }] }),
  /duplicate keyword id/,
);
assert.throws(() => buildReport(config, new Map()), /No complete provider result/);

const registryPath = path.join(REPO_ROOT, 'data', 'rank-tracker', 'panels.json');
const registry = validateRegistry(JSON.parse(fs.readFileSync(registryPath, 'utf8')));
const activePanels = registry.panels.filter((panel) => panel.status !== 'paused');
const expansionCities = new Set(registry.expansionCandidates.map((candidate) => candidate.city));
assert.equal(expansionCities.size, 12);
for (const candidate of registry.expansionCandidates) {
  assert.equal(candidate.status, 'pending-current-profile-service-area-verification');
  assert.ok(fs.existsSync(path.join(REPO_ROOT, `${candidate.route}.html`)), `missing expansion route: ${candidate.route}`);
}
const registryConfigs = activePanels.map((panel) => {
  const panelConfig = validateConfig(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, panel.configPath), 'utf8')));
  assert.equal(panelConfig.panelId, panel.id);
  assert.equal(panelConfig.target.gbpCid, registry.sourceOfTruth.profileCid);
  return panelConfig;
});
assert.equal(registryConfigs.length, 6);
assert.equal(registryConfigs.reduce((sum, panelConfig) => sum + panelConfig.keywords.length, 0), 24);
assert.equal(buildTaskMatrix(registryConfigs).length, 24);
assert.ok(Math.abs(registryConfigs.reduce((sum, panelConfig) => sum + estimatedPanelCost(panelConfig), 0) - 0.1152) < Number.EPSILON);
assert.deepEqual(new Set(registryConfigs.map((panelConfig) => panelConfig.city)).size, 6);
assert.throws(
  () => validateRegistry({ ...registry, panels: [...registry.panels, registry.panels[0]] }),
  /duplicate panel id/,
);

const expansionRegistryPath = path.join(REPO_ROOT, 'data', 'rank-tracker', 'expansion-panels.json');
const expansionRegistry = validateRegistry(JSON.parse(fs.readFileSync(expansionRegistryPath, 'utf8')));
const expansionConfigs = expansionRegistry.panels.map((panel) => {
  const panelConfig = validateConfig(JSON.parse(fs.readFileSync(path.join(REPO_ROOT, panel.configPath), 'utf8')));
  assert.equal(panelConfig.panelId, panel.id);
  assert.equal(panelConfig.target.gbpCid, registry.sourceOfTruth.profileCid);
  return panelConfig;
});
assert.equal(expansionConfigs.length, 12);
assert.equal(expansionConfigs.reduce((sum, panelConfig) => sum + panelConfig.keywords.length, 0), 48);
assert.equal(buildTaskMatrix(expansionConfigs).length, 48);
assert.ok(Math.abs(expansionConfigs.reduce((sum, panelConfig) => sum + estimatedPanelCost(panelConfig), 0) - 0.2304) < Number.EPSILON);
assert.equal(new Set(expansionConfigs.map((panelConfig) => panelConfig.city)).size, 12);

// A single provider-side hiccup must be re-postable rather than discarding the
// whole paid matrix. Observed in production 2026-08-17: "40101 Internal SE
// Server Error" on 1 of 24 tasks killed the other 23.
assert.equal(isRetryableTaskError('Internal SE Server Error.'), true);
assert.equal(isRetryableTaskError('Internal Error'), true);
assert.equal(isRetryableTaskError('Task Timeout'), true);
assert.equal(isRetryableTaskError('Service Temporarily Unavailable'), true);

// Permanent/verdict errors must still fail closed -- retrying these would burn
// spend and could mask a genuinely broken query.
assert.equal(isRetryableTaskError('Invalid Field: location_name'), false);
assert.equal(isRetryableTaskError('Not Enough Money on Account'), false);
assert.equal(isRetryableTaskError('You are not authorized to access this resource.'), false);
assert.equal(isRetryableTaskError(''), false);
assert.equal(isRetryableTaskError(null), false);

console.log('dataforseo rank tracker: all assertions passed');
