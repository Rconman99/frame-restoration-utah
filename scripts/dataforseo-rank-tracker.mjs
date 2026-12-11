#!/usr/bin/env node

import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { assertNoNewerRankReports, collectRankTasks, retryableRankTask, withRankCheckpointLock } from './lib/rank-task-recovery.mjs';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');
const DEFAULT_CONFIG_PATH = path.join(REPO_ROOT, 'data', 'rank-tracker', 'config.json');
const API_ROOT = 'https://api.dataforseo.com/v3';
// DataForSEO priority 2 = high. Without it every task sits in the default queue,
// which is slow enough that the complete panel does not land inside the poll
// window: the first scheduled run (Mon 2026-08-17 09:00 UTC) collected 19 of 24
// and threw away all 19, because this tracker is deliberately all-or-nothing.
// Each panel also sets load_async_ai_overview, which adds provider-side latency
// on top. Priority 2 doubles the per-task cost -- roughly $0.058 -> $0.115 for
// the whole weekly 24-task matrix, which is noise against the account balance
// and far cheaper than losing the week's measurement.
const PROVIDER_PRIORITY = 2;

const normalizeDomain = (value) => String(value || '')
  .toLowerCase()
  .replace(/^https?:\/\//, '')
  .replace(/^www\./, '')
  .split('/')[0];

const normalizePhone = (value) => String(value || '').replace(/\D/g, '').slice(-10);

const cleanText = (value) => String(value || '').replace(/\s+/g, ' ').trim() || null;

function itemDomain(item) {
  if (item?.domain) return normalizeDomain(item.domain) || null;
  if (!item?.url) return null;
  try {
    return normalizeDomain(new URL(item.url).hostname) || null;
  } catch {
    return null;
  }
}

function sameDomain(candidate, target) {
  const actual = normalizeDomain(candidate);
  const expected = normalizeDomain(target);
  return Boolean(actual && expected && (actual === expected || actual.endsWith(`.${expected}`)));
}

// Google serves result links as https://google.com/goto?url=<opaque> wrappers.
// DataForSEO resolves them provider-side, but resolve_goto_urls defaults to
// false for the priority 2 tasks this tracker posts, and from 2026-11-02 Google
// rate-limited goto resolution per SERP page. Wrapped items arrive with
// domain "google.com", no destination path, and an encrypted payload that
// cannot be decoded locally -- so 2026-11-02 through 2026-11-30 reported
// "not ranked" for every query while seeing no real domain at all.
const GOTO_WRAPPER = /^https?:\/\/(?:www\.)?google\.com\/goto\b/i;
const HOSTNAME = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+$/;

// The display URL Google renders survives the wrapper and carries the
// destination origin. For social and video results Google prints engagement
// text there instead ("480+ followers"), which is not a host and must not be
// mistaken for one.
function displayHost(value) {
  const head = String(value || '')
    .trim()
    .replace(/^https?:\/\//i, '')
    .split(/[›>/]/)[0]
    .trim()
    .toLowerCase()
    .replace(/^www\./, '');
  return HOSTNAME.test(head) ? head : null;
}

// Resolved per item so a report can tell "target absent from a readable SERP"
// apart from "SERP unreadable", which must never be published as a rank of null.
function resolveDestination(item) {
  if (!GOTO_WRAPPER.test(String(item?.url || ''))) {
    const domain = itemDomain(item);
    return { domain, url: item?.url || null, resolved: Boolean(domain) };
  }
  // A wrapper hides the path, so only the origin is recoverable. The wrapper URL
  // is dropped rather than stored: it names google.com, not the result, and
  // carries a throwaway SERP session id.
  const origin = displayHost(item?.breadcrumb)
    || displayHost(item?.website_name)
    || displayHost(item?.source);
  const domain = origin && origin !== 'google.com' ? origin : null;
  return { domain, url: null, resolved: Boolean(domain) };
}

function referenceMatches(reference, domain) {
  return sameDomain(resolveDestination(reference).domain, domain);
}

function sameBusiness(item, target) {
  if (target.gbpCid) return String(item?.cid || '') === String(target.gbpCid);
  const expectedPhone = normalizePhone(target.phone);
  return Boolean(expectedPhone) && normalizePhone(item?.phone) === expectedPhone;
}

export function extractRank(result, target) {
  const items = Array.isArray(result?.items) ? result.items : [];
  const features = new Set();
  const reading = {
    organicRank: null,
    rankingUrl: null,
    organicStatus: 'measured',
    unresolvedOrganicItems: 0,
    mapPackPresent: false,
    mapPackRank: null,
    paidMapPackPresent: false,
    aiOverviewPresent: false,
    aiOverviewCited: false,
    aiOverviewCitationStatus: 'measured',
    unresolvedAiOverviewSources: 0,
    organicLeaders: [],
    mapPackLeaders: [],
    paidMapPackLeaders: [],
    aiOverviewSources: [],
    serpFeatures: [],
  };
  let mapPosition = 0;
  let paidMapPosition = 0;
  const aiSourceKeys = new Set();

  for (const item of items) {
    if (item?.type) features.add(item.type);

    if (item?.type === 'organic') {
      const destination = resolveDestination(item);
      if (!destination.resolved) reading.unresolvedOrganicItems += 1;
      const isTarget = sameDomain(destination.domain, target.domain);
      const rank = item.rank_group ?? item.rank_absolute ?? null;
      if (reading.organicRank === null && isTarget) {
        reading.organicRank = rank;
        // Null when the destination came from a wrapper: the origin is known,
        // the page path is not, and guessing one would misreport URL selection.
        reading.rankingUrl = destination.url;
      }
      if (Number.isInteger(rank) && rank >= 1 && rank <= 3) {
        reading.organicLeaders.push({
          rank,
          domain: destination.domain,
          url: destination.url,
          title: cleanText(item.title),
          isTarget,
        });
      }
    }

    if (item?.type === 'local_pack') {
      const members = Array.isArray(item.items) && item.items.length ? item.items : [item];
      for (const member of members) {
        const isPaid = member?.is_paid === true || (member?.is_paid == null && item?.is_paid === true);
        if (isPaid) {
          reading.paidMapPackPresent = true;
          paidMapPosition += 1;
          if (paidMapPosition <= 3) {
            reading.paidMapPackLeaders.push({
              rank: paidMapPosition,
              name: cleanText(member.title || member.name),
              cid: member.cid ? String(member.cid) : null,
              domain: itemDomain(member),
              url: member.url || null,
              isTarget: sameBusiness(member, target),
            });
          }
          continue;
        }

        reading.mapPackPresent = true;
        mapPosition += 1;
        // The goal is organic Maps rank. Provider rank_group can count a paid
        // local placement ahead of the organic pack, so use the sequential
        // non-paid position after filtering is_paid=true.
        const rank = mapPosition;
        const isTarget = sameBusiness(member, target);
        if (reading.mapPackRank === null && isTarget) {
          reading.mapPackRank = rank;
        }
        if (Number.isInteger(rank) && rank >= 1 && rank <= 3) {
          reading.mapPackLeaders.push({
            rank,
            name: cleanText(member.title || member.name),
            cid: member.cid ? String(member.cid) : null,
            domain: itemDomain(member),
            url: member.url || null,
            isTarget,
          });
        }
      }
    }

    if (item?.type === 'ai_overview') {
      reading.aiOverviewPresent = true;
      const nestedItems = Array.isArray(item.items) ? item.items : [];
      const references = [
        ...(Array.isArray(item.references) ? item.references : []),
        ...nestedItems.flatMap((nested) => Array.isArray(nested.references) ? nested.references : []),
      ];
      reading.aiOverviewCited ||= references.some((reference) => referenceMatches(reference, target.domain));
      for (const reference of references) {
        const destination = resolveDestination(reference);
        // Counted before the dedupe and the 10-source cap, so the count covers
        // every reference the overview carried, not just the stored sample.
        if (!destination.resolved) reading.unresolvedAiOverviewSources += 1;
        const { domain, url } = destination;
        const key = `${domain || ''}\n${url || ''}`;
        if ((!domain && !url) || aiSourceKeys.has(key) || reading.aiOverviewSources.length >= 10) continue;
        aiSourceKeys.add(key);
        reading.aiOverviewSources.push({
          domain,
          url,
          title: cleanText(reference.title),
          isTarget: sameDomain(domain, target.domain),
        });
      }
    }
  }

  // A missing rank is only "outside the measured depth" when every organic
  // destination inside that depth was readable. With an unreadable item the
  // target may have been one of them, so the query is unmeasured, not unranked.
  if (reading.organicRank === null && reading.unresolvedOrganicItems > 0) reading.organicStatus = 'unmeasured';
  if (reading.aiOverviewPresent && !reading.aiOverviewCited && reading.unresolvedAiOverviewSources > 0) {
    reading.aiOverviewCitationStatus = 'unmeasured';
  }

  reading.organicLeaders.sort((a, b) => a.rank - b.rank);
  reading.organicLeaders = reading.organicLeaders.slice(0, 3);
  reading.mapPackLeaders.sort((a, b) => a.rank - b.rank);
  reading.mapPackLeaders = reading.mapPackLeaders.slice(0, 3);
  reading.paidMapPackLeaders.sort((a, b) => a.rank - b.rank);
  reading.serpFeatures = [...features].filter((type) => type !== 'organic').sort();
  return reading;
}

export function validateConfig(config) {
  const errors = [];
  if (config?.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (!config?.panelId) errors.push('panelId is required');
  if (!config?.locationName) errors.push('locationName is required');
  if (!Number.isInteger(config?.depth) || config.depth < 10) errors.push('depth must be an integer of at least 10');
  if (!config?.target?.domain) errors.push('target.domain is required');
  if (!config?.target?.gbpCid && !config?.target?.phone) errors.push('target.gbpCid or target.phone is required for exact map-pack attribution');
  if (!Array.isArray(config?.keywords) || config.keywords.length === 0) errors.push('at least one keyword is required');
  const ids = new Set();
  for (const keyword of config?.keywords || []) {
    if (!keyword?.id || !keyword?.keyword) errors.push('every keyword needs id and keyword');
    if (ids.has(keyword?.id)) errors.push(`duplicate keyword id: ${keyword.id}`);
    ids.add(keyword?.id);
  }
  if (errors.length) throw new Error(`Invalid rank tracker config:\n- ${errors.join('\n- ')}`);
  return config;
}

export function validateRegistry(registry) {
  const errors = [];
  if (registry?.schemaVersion !== 1) errors.push('schemaVersion must be 1');
  if (!registry?.registryId) errors.push('registryId is required');
  if (!Array.isArray(registry?.panels) || registry.panels.length === 0) errors.push('at least one panel is required');
  const ids = new Set();
  const paths = new Set();
  for (const panel of registry?.panels || []) {
    if (!panel?.id || !panel?.configPath) errors.push('every panel needs id and configPath');
    if (panel?.status && !['active', 'paused'].includes(panel.status)) errors.push(`invalid status for ${panel.id || 'panel'}: ${panel.status}`);
    if (ids.has(panel?.id)) errors.push(`duplicate panel id: ${panel.id}`);
    if (paths.has(panel?.configPath)) errors.push(`duplicate panel configPath: ${panel.configPath}`);
    ids.add(panel?.id);
    paths.add(panel?.configPath);
  }
  if (!(registry?.panels || []).some((panel) => panel.status !== 'paused')) errors.push('at least one panel must be active');
  if (errors.length) throw new Error(`Invalid rank tracker registry:\n- ${errors.join('\n- ')}`);
  return registry;
}

export function buildTasks(config) {
  return config.keywords.map(({ id, keyword }) => ({
    keyword,
    location_name: config.locationName,
    language_code: config.languageCode,
    device: config.device,
    os: config.os,
    depth: config.depth,
    load_async_ai_overview: Boolean(config.loadAsyncAiOverview),
    priority: PROVIDER_PRIORITY,
    // Documented default is true for priority 1 and false for priority 2, which
    // is why this high-priority panel went blind. It adds up to 40s turnaround
    // (260s provider cap) at no extra charge -- well inside the 24-minute poll.
    resolve_goto_urls: true,
    tag: id,
  }));
}

export function buildTaskMatrix(configs) {
  const tasks = configs.flatMap((config) => buildTasks(config));
  const tags = new Set();
  for (const task of tasks) {
    if (tags.has(task.tag)) throw new Error(`Duplicate keyword id across rank panels: ${task.tag}`);
    tags.add(task.tag);
  }
  return tasks;
}

export function estimatedPanelCost(config) {
  const queueBase = 0.0006;
  const depthCost = queueBase * Math.max(1, Math.ceil(config.depth / 10));
  const asyncAiCost = config.loadAsyncAiOverview ? queueBase : 0;
  // Multiplied by PROVIDER_PRIORITY so the dry-run estimate stays truthful about
  // what a run actually spends -- high priority is billed at the higher rate.
  return Number(((depthCost + asyncAiCost) * config.keywords.length * PROVIDER_PRIORITY).toFixed(4));
}

export function buildReport(config, rawResults, observedAt = new Date().toISOString()) {
  const results = config.keywords.map(({ id, keyword }) => {
    if (!rawResults.has(id)) throw new Error(`No complete provider result for ${id}`);
    return { id, keyword, ...extractRank(rawResults.get(id), config.target) };
  });
  const date = observedAt.slice(0, 10);
  return {
    schemaVersion: 1,
    kind: config.reportKind || 'frame-slc-google-rank-baseline',
    panelId: config.panelId,
    observedAt,
    date,
    city: config.city || null,
    market: config.market,
    service: config.service,
    provider: {
      name: config.provider,
      mode: config.mode,
      device: config.device,
      os: config.os,
      depth: config.depth,
      locationName: config.locationName,
      estimatedPanelCostUsd: estimatedPanelCost(config),
    },
    target: { ...config.target },
    summary: {
      queries: results.length,
      organicRanked: results.filter((result) => result.organicRank !== null).length,
      // Queries whose organic miss is not evidence of a miss. A non-zero count
      // means the panel was partly blind; it must not be read as "not ranking".
      organicUnmeasured: results.filter((result) => result.organicStatus === 'unmeasured').length,
      mapPackMatched: results.filter((result) => result.mapPackRank !== null).length,
      aiOverviewsPresent: results.filter((result) => result.aiOverviewPresent).length,
      aiOverviewCitations: results.filter((result) => result.aiOverviewCited).length,
      aiOverviewCitationsUnmeasured: results.filter((result) => result.aiOverviewCitationStatus === 'unmeasured').length,
    },
    results,
  };
}

export function markdownReport(report) {
  const rank = (value) => value === null ? `Not found in top ${report.provider.depth}` : `#${value}`;
  const organic = (result) => result.organicStatus === 'unmeasured'
    ? `Unmeasured (${result.unresolvedOrganicItems} unreadable result(s))`
    : rank(result.organicRank);
  const cited = (result) => result.aiOverviewCitationStatus === 'unmeasured'
    ? 'Unmeasured'
    : (result.aiOverviewCited ? 'Yes' : 'No');
  const rows = report.results.map((result) => (
    `| ${result.keyword} | ${organic(result)} | ${rank(result.mapPackRank)} | ${result.aiOverviewPresent ? 'Yes' : 'No'} | ${cited(result)} |`
  ));
  const title = report.city ? `${report.city} Google rank tracker` : 'Salt Lake City Google rank tracker';
  const leaderLines = report.results.flatMap((result) => {
    const organic = result.organicLeaders.length
      ? result.organicLeaders.map((leader) => `#${leader.rank} ${leader.domain || leader.title || 'unknown'}${leader.isTarget ? ' (Frame)' : ''}`).join('; ')
      : 'not returned';
    const maps = result.mapPackLeaders.length
      ? result.mapPackLeaders.map((leader) => `#${leader.rank} ${leader.name || leader.domain || 'unknown'}${leader.cid ? ` [CID ${leader.cid}]` : ''}${leader.isTarget ? ' (Frame)' : ''}`).join('; ')
      : (result.mapPackPresent ? 'present, leaders not returned' : 'no local pack');
    const paidMaps = result.paidMapPackLeaders.length
      ? result.paidMapPackLeaders.map((leader) => `#${leader.rank} ${leader.name || leader.domain || 'unknown'}${leader.cid ? ` [CID ${leader.cid}]` : ''}${leader.isTarget ? ' (Frame)' : ''}`).join('; ')
      : 'none';
    const aio = result.aiOverviewSources.length
      ? result.aiOverviewSources.map((source) => `${source.domain || source.title || 'unknown'}${source.isTarget ? ' (Frame)' : ''}`).join('; ')
      : (result.aiOverviewPresent ? 'present, sources not returned' : 'no AI Overview');
    return [
      `### ${result.keyword}`,
      `- Organic top 3: ${organic}.`,
      `- Map-pack top 3: ${maps}.`,
      `- Paid local placements (excluded from Maps rank): ${paidMaps}.`,
      `- AI Overview sources: ${aio}.`,
      '',
    ];
  });
  return `# ${title} — ${report.date}\n\n`
    + `- Panel: \`${report.panelId}\`\n`
    + `- Provider: ${report.provider.name} ${report.provider.mode}\n`
    + `- Location: ${report.provider.locationName}\n`
    + `- Device/depth: ${report.provider.device} / top ${report.provider.depth}\n`
    + `- Observed: ${report.observedAt}\n`
    + `- Estimated panel cost: $${report.provider.estimatedPanelCostUsd.toFixed(4)}\n\n`
    + '| Query | Organic | Exact-CID map pack | AI Overview | Frame cited in AI Overview |\n'
    + '|---|---:|---:|---:|---:|\n'
    + `${rows.join('\n')}\n\n`
    + '## Displacement targets\n\n'
    + `${leaderLines.join('\n')}`
    + `> A missing rank means the exact target was not found within this fixed top-${report.provider.depth} mobile panel. It is not proof of visibility outside the measured depth or location.\n`
    + '> An unmeasured row means at least one result in that depth did not expose its destination, so the panel could not see whether the target was there. Unmeasured is not a ranking claim in either direction.\n';
}

async function atomicWrite(filePath, contents) {
  const tempPath = `${filePath}.${process.pid}.tmp`;
  await fs.writeFile(tempPath, contents, 'utf8');
  await fs.rename(tempPath, filePath);
}

async function persistReport(report, outputDir) {
  const json = `${JSON.stringify(report, null, 2)}\n`;
  await fs.mkdir(outputDir, { recursive: true });
  await atomicWrite(path.join(outputDir, `${report.date}.json`), json);
  await atomicWrite(path.join(outputDir, 'latest.json'), json);
  await atomicWrite(path.join(outputDir, 'latest.md'), markdownReport(report));
}

function credentials() {
  const login = process.env.DATAFORSEO_LOGIN;
  const password = process.env.DATAFORSEO_PASSWORD;
  if (!login || !password) throw new Error('DATAFORSEO_LOGIN and DATAFORSEO_PASSWORD are required');
  return Buffer.from(`${login}:${password}`).toString('base64');
}

async function providerCall(endpoint, auth, options = {}) {
  let lastError;
  const attempts = options.method === 'POST' ? 1 : 3;
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const response = await fetch(`${API_ROOT}${endpoint}`, {
        method: options.method || 'GET',
        headers: {
          Authorization: `Basic ${auth}`,
          'Content-Type': 'application/json',
        },
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(60_000),
      });
      const body = await response.text();
      if (!response.ok) throw new Error(`HTTP ${response.status} ${response.statusText}: ${body.slice(0, 300)}`);
      const json = JSON.parse(body);
      if (json.status_code && json.status_code !== 20000) {
        throw new Error(`${json.status_code} ${json.status_message || 'provider error'}`);
      }
      return json;
    } catch (error) {
      lastError = error;
      if (attempt < attempts) await new Promise((resolve) => setTimeout(resolve, attempt * 2_000));
    }
  }
  throw new Error(`DataForSEO ${endpoint} failed after ${attempts} attempt(s): ${lastError.message}`);
}

export function isRetryableTaskError(statusMessage) {
  return retryableRankTask(null, statusMessage);
}

function repoPath(relativeOrAbsolute) {
  const resolved = path.resolve(REPO_ROOT, relativeOrAbsolute);
  const relative = path.relative(REPO_ROOT, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative)) {
    throw new Error(`Rank tracker path must stay inside the repository: ${relativeOrAbsolute}`);
  }
  return resolved;
}

async function readConfig(configPath = DEFAULT_CONFIG_PATH) {
  return validateConfig(JSON.parse(await fs.readFile(configPath, 'utf8')));
}

function argValue(args, name) {
  const index = args.indexOf(name);
  if (index === -1) return null;
  if (!args[index + 1] || args[index + 1].startsWith('--')) throw new Error(`${name} requires a value`);
  return args[index + 1];
}

async function registryEntries(registryPath) {
  const registry = validateRegistry(JSON.parse(await fs.readFile(registryPath, 'utf8')));
  const entries = [];
  for (const panel of registry.panels.filter((candidate) => candidate.status !== 'paused')) {
    const configPath = repoPath(panel.configPath);
    const config = await readConfig(configPath);
    if (config.panelId !== panel.id) {
      throw new Error(`Registry id ${panel.id} does not match config panelId ${config.panelId}`);
    }
    entries.push({ config, configPath, outputDir: path.dirname(configPath) });
  }
  return { registry, entries };
}

async function main(args = process.argv.slice(2)) {
  const dryRun = args.includes('--dry-run');
  const registryArg = argValue(args, '--registry');
  const configArg = argValue(args, '--config');
  const resumeArg = argValue(args, '--resume');
  const checkpointArg = argValue(args, '--checkpoint');
  if (resumeArg && checkpointArg) throw new Error('Use --resume or --checkpoint, not both');
  if (registryArg && configArg) throw new Error('Use either --registry or --config, not both');

  let entries;
  let label;
  if (registryArg) {
    const registryPath = repoPath(registryArg);
    const loaded = await registryEntries(registryPath);
    entries = loaded.entries;
    label = loaded.registry.registryId;
  } else {
    const configPath = configArg ? repoPath(configArg) : DEFAULT_CONFIG_PATH;
    entries = [{ config: await readConfig(configPath), configPath, outputDir: path.dirname(configPath) }];
    label = entries[0].config.panelId;
  }

  const queryCount = entries.reduce((sum, entry) => sum + entry.config.keywords.length, 0);
  const cost = entries.reduce((sum, entry) => sum + estimatedPanelCost(entry.config), 0);
  if (dryRun) {
    console.log(`Validated ${entries.length} panel(s) and ${queryCount} queries for ${label}.`);
    console.log(`Estimated complete-matrix cost: $${cost.toFixed(4)}.`);
    return;
  }

  // Checkpoints survive failures; only complete matrices replace weekly reports.
  console.log(`${resumeArg ? 'Recovering' : 'Measuring'} ${entries.length} panel(s) and ${queryCount} queries.`);
  const checkpointPath = repoPath(resumeArg || checkpointArg || 'data/rank-tracker/recovery/checkpoint.json');
  await fs.mkdir(path.dirname(checkpointPath), { recursive: true });
  await withRankCheckpointLock(checkpointPath, async () => {
  let checkpoint = null;
  if (resumeArg) checkpoint = JSON.parse(await fs.readFile(checkpointPath, 'utf8'));
  else {
    try {
      await fs.access(checkpointPath);
      throw new Error('Checkpoint already exists. Use --resume or a new --checkpoint path; do not buy a duplicate batch.');
    } catch (error) { if (error.code !== 'ENOENT') throw error; }
  }
  const auth = credentials();
  const { rawResults: rawMatrix, observedAt } = await collectRankTasks(buildTaskMatrix(entries.map((entry) => entry.config)), {
    checkpoint,
    call: (endpoint, options) => providerCall(endpoint, auth, options),
    save: (state) => atomicWrite(checkpointPath, `${JSON.stringify(state)}\n`),
  });
  const reports = entries.map((entry) => ({
    report: buildReport(entry.config, rawMatrix, observedAt),
    outputDir: entry.outputDir,
  }));
  const promotionLock = path.join(REPO_ROOT, 'data/rank-tracker/recovery/report-promotion');
  await fs.mkdir(path.dirname(promotionLock), { recursive: true });
  await withRankCheckpointLock(promotionLock, async () => {
    await assertNoNewerRankReports(reports);
    for (const { report, outputDir } of reports) await persistReport(report, outputDir);
  });
  for (const { report } of reports) {
    console.log(`Wrote complete ${report.date} ${report.panelId}: organic ${report.summary.organicRanked}/${report.summary.queries} (unmeasured ${report.summary.organicUnmeasured}), exact-CID map pack ${report.summary.mapPackMatched}/${report.summary.queries}, AIO citations ${report.summary.aiOverviewCitations}/${report.summary.queries} (unmeasured ${report.summary.aiOverviewCitationsUnmeasured}).`);
  }
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Rank tracker failed: ${error.message}`);
    process.exitCode = 1;
  });
}
