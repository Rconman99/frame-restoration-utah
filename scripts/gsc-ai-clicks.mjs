#!/usr/bin/env node
/**
 * Utah Search Console generative-AI performance pull.
 *
 * Adds the generative-AI slice of this market's Search Console data to the
 * SEO loop's report folder. It does NOT change scripts/seo-diff.mjs or any
 * click-drop alert. Click-drop alerts stay with their current owner.
 *
 * API (Google, documented 2026-12-09):
 *   POST https://www.googleapis.com/webmasters/v3/sites/{siteUrl}/searchAnalytics/query
 *   body.scope = "generativeAi"  -> clicks, impressions, CTR from generative AI
 *   features only (AI Overviews and AI Mode combined). Supported for type
 *   "web", "webMultimodal" and "discover". Data starts 2026-05-18.
 *   Average position and query-level breakdowns are not returned for this scope.
 *   No generative AI impressions in the period -> the response has no rows.
 *
 * Auth: the same service account the SEO loop already uses.
 *   secret name GSC_SERVICE_ACCOUNT_JSON (raw JSON or base64)
 *   optional variable GSC_SITE_URL (default https://www.framerestorationutah.com/)
 * No new secret is required.
 *
 * Output (existing report location, data/seo/):
 *   data/seo/gsc-ai/<YYYY-MM-DD>.json
 *   data/seo/gsc-ai/latest.json
 *   data/seo/gsc-ai/latest.md
 *
 * Usage:
 *   node scripts/gsc-ai-clicks.mjs                 pull and write
 *   node scripts/gsc-ai-clicks.mjs --dry-run       build the report and print it; write nothing
 *   node scripts/gsc-ai-clicks.mjs --fixture f.json  offline, reads canned API responses
 *   node scripts/gsc-ai-clicks.mjs --date YYYY-MM-DD report date (default: today in America/Denver)
 *
 * Fail-safe: a missing credential, an API error, or a property with no
 * generative-AI rows is recorded as a status. Missing rows are never stored
 * as zero clicks. The process exits 0 for those recorded states so the daily
 * SEO loop is not failed by this optional pull. Exit 2 only for bad arguments.
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  getAccessToken,
  last28Window,
  querySearchAnalytics,
  readServiceAccount,
} from "./lib/gsc.mjs";

export const MARKET = "utah";
export const SCHEMA = "frame.gsc-generative-ai.v1";
export const DEFAULT_SITE = "https://www.framerestorationutah.com/";
export const HISTORY_START = "2026-05-18";
export const SCOPE = "generativeAi";
export const SEARCH_TYPE = "web";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export function todayInDenver(now = new Date()) {
  return new Intl.DateTimeFormat("en-CA", { timeZone: "America/Denver" }).format(now);
}

function shiftDays(iso, days) {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Current 28-day GSC window and the 28 days immediately before it. */
export function comparisonWindows(now = new Date()) {
  const current = last28Window(now, 3);
  const priorEnd = shiftDays(current.startDate, -1);
  const priorStart = shiftDays(priorEnd, -27);
  return {
    current,
    prior: { startDate: priorStart, endDate: priorEnd },
  };
}

function clampWindow(window) {
  if (window.endDate < HISTORY_START) {
    return { ...window, usable: false, clamped: false, reason: "window_ends_before_generative_ai_history" };
  }
  if (window.startDate < HISTORY_START) {
    return { ...window, startDate: HISTORY_START, usable: true, clamped: true };
  }
  return { ...window, usable: true, clamped: false };
}

function metricRow(row) {
  if (!row) return null;
  return {
    clicks: Number(row.clicks) || 0,
    impressions: Number(row.impressions) || 0,
    ctr: typeof row.ctr === "number" ? row.ctr : null,
  };
}

function pageRows(rows) {
  return (rows || []).map((row) => ({
    page: row.keys?.[0] ?? null,
    clicks: Number(row.clicks) || 0,
    impressions: Number(row.impressions) || 0,
    ctr: typeof row.ctr === "number" ? row.ctr : null,
  }));
}

function dateRows(rows) {
  return (rows || [])
    .map((row) => ({
      date: row.keys?.[0] ?? null,
      clicks: Number(row.clicks) || 0,
      impressions: Number(row.impressions) || 0,
      ctr: typeof row.ctr === "number" ? row.ctr : null,
    }))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)));
}

export function plannedRequests(windows) {
  const base = { type: SEARCH_TYPE, scope: SCOPE, dataState: "final" };
  return [
    { name: "current_totals", body: { ...base, startDate: windows.current.startDate, endDate: windows.current.endDate, dimensions: [] } },
    { name: "prior_totals", body: { ...base, startDate: windows.prior.startDate, endDate: windows.prior.endDate, dimensions: [] } },
    { name: "current_by_date", body: { ...base, startDate: windows.current.startDate, endDate: windows.current.endDate, dimensions: ["date"], rowLimit: 40 } },
    { name: "current_by_page", body: { ...base, startDate: windows.current.startDate, endDate: windows.current.endDate, dimensions: ["page"], rowLimit: 1000 } },
  ];
}

const SOURCE = {
  api: "searchconsole.searchanalytics.query",
  scope: SCOPE,
  type: SEARCH_TYPE,
  history_available_from: HISTORY_START,
  metrics: ["clicks", "impressions", "ctr"],
  not_returned: ["position", "query"],
  note: "scope=generativeAi is generative AI features only. scope=overall (the default used by the existing SEO snapshot) includes generative AI inside overall Search.",
};

function emptyReport({ date, site, status, reason, windows }) {
  return {
    schema: SCHEMA,
    market: MARKET,
    site,
    report_date: date,
    generated_at: new Date().toISOString(),
    source: SOURCE,
    status,
    available: false,
    has_generative_ai_data: null,
    reason,
    windows,
    current: null,
    prior: null,
    prior_status: status,
    by_date: [],
    by_page: [],
    alerts: "not_evaluated_here",
  };
}

/**
 * Build the report. fetchImpl is the Search Console HTTP seam.
 * fixture, when set, is { current_totals, prior_totals, current_by_date, current_by_page }
 * where each value is an API response object ({ rows?: [...] }).
 */
export async function buildReport({
  env = process.env,
  fetchImpl = fetch,
  now = new Date(),
  date = todayInDenver(now),
  fixture = null,
} = {}) {
  const site = env.GSC_SITE_URL || DEFAULT_SITE;
  const rawWindows = comparisonWindows(now);
  const windows = {
    current: clampWindow(rawWindows.current),
    prior: clampWindow(rawWindows.prior),
  };

  if (!windows.current.usable) {
    return emptyReport({
      date,
      site,
      status: "before_generative_ai_history",
      reason: "requested window ends before 2026-05-18, when generative AI API data starts",
      windows,
    });
  }

  const requests = plannedRequests(windows);
  let responses;
  try {
    if (fixture) {
      responses = fixture;
    } else {
      let sa;
      try {
        sa = readServiceAccount(env);
      } catch (err) {
        return emptyReport({
          date,
          site,
          status: "not_configured",
          reason: "GSC_SERVICE_ACCOUNT_JSON could not be parsed",
          windows,
        });
      }
      if (!sa) {
        return emptyReport({
          date,
          site,
          status: "not_configured",
          reason: "GSC_SERVICE_ACCOUNT_JSON is not set",
          windows,
        });
      }
      const token = await getAccessToken(sa, { fetchImpl });
      responses = {};
      for (const req of requests) {
        if (req.name === "prior_totals" && !windows.prior.usable) {
          responses[req.name] = { skipped: true };
          continue;
        }
        const rows = await querySearchAnalytics(token, site, req.body, { fetchImpl });
        responses[req.name] = { rows };
      }
    }
  } catch (err) {
    return emptyReport({
      date,
      site,
      status: "api_error",
      reason: String(err?.message || err).slice(0, 300),
      windows,
    });
  }

  const currentRows = responses.current_totals?.rows;
  const currentHasRows = Array.isArray(currentRows) && currentRows.length > 0;
  const priorSkipped = !windows.prior.usable || responses.prior_totals?.skipped === true;
  const priorRows = responses.prior_totals?.rows;
  const priorHasRows = Array.isArray(priorRows) && priorRows.length > 0;

  return {
    schema: SCHEMA,
    market: MARKET,
    site,
    report_date: date,
    generated_at: new Date().toISOString(),
    source: SOURCE,
    status: currentHasRows ? "ok" : "no_generative_ai_data",
    available: true,
    has_generative_ai_data: currentHasRows,
    reason: currentHasRows
      ? null
      : "Search Console returned no rows for scope=generativeAi in the current window. This is not stored as zero clicks.",
    windows,
    current: currentHasRows ? metricRow(currentRows[0]) : null,
    prior: priorSkipped ? null : priorHasRows ? metricRow(priorRows[0]) : null,
    prior_status: priorSkipped
      ? "before_generative_ai_history"
      : priorHasRows
        ? "ok"
        : "no_generative_ai_data",
    by_date: dateRows(responses.current_by_date?.rows),
    by_page: pageRows(responses.current_by_page?.rows),
    alerts: "not_evaluated_here",
  };
}

export function renderMarkdown(report) {
  const lines = [
    `# Utah Search Console generative AI — ${report.report_date}`,
    "",
    `- Status: ${report.status}`,
    `- Property: ${report.site}`,
    `- Scope: ${report.source.scope} (type ${report.source.type})`,
    `- Current window: ${report.windows.current.startDate} to ${report.windows.current.endDate}`,
    `- Prior window: ${report.windows.prior.startDate} to ${report.windows.prior.endDate}`,
  ];
  if (report.current) {
    lines.push(`- Current clicks: ${report.current.clicks}`);
    lines.push(`- Current impressions: ${report.current.impressions}`);
    lines.push(`- Current CTR: ${report.current.ctr}`);
  } else {
    lines.push(`- Current clicks: not measured (${report.reason || report.status})`);
  }
  if (report.prior) {
    lines.push(`- Prior clicks: ${report.prior.clicks}`);
    lines.push(`- Prior impressions: ${report.prior.impressions}`);
  } else {
    lines.push(`- Prior clicks: not measured (${report.prior_status || report.status})`);
  }
  lines.push(`- Pages returned: ${report.by_page.length}`);
  lines.push("- Click-drop alerts: not evaluated by this pull.");
  lines.push("");
  return lines.join("\n");
}

function parseArgs(argv) {
  const args = { dryRun: false, fixture: null, date: null, outDir: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === "--dry-run") args.dryRun = true;
    else if (a === "--fixture") args.fixture = argv[++i];
    else if (a === "--date") args.date = argv[++i];
    else if (a === "--out-dir") args.outDir = argv[++i];
    else if (a === "--help" || a === "-h") args.help = true;
    else throw new Error(`unknown argument: ${a}`);
  }
  if (args.date && !/^\d{4}-\d{2}-\d{2}$/.test(args.date)) throw new Error("--date must be YYYY-MM-DD");
  return args;
}

export function writeReport(report, outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  const json = `${JSON.stringify(report, null, 2)}\n`;
  fs.writeFileSync(path.join(outDir, `${report.report_date}.json`), json);
  fs.writeFileSync(path.join(outDir, "latest.json"), json);
  fs.writeFileSync(path.join(outDir, "latest.md"), renderMarkdown(report));
}

function readServiceAccountSafe() {
  try {
    return readServiceAccount(process.env);
  } catch {
    return null;
  }
}

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[gsc-ai-clicks] ${err.message}`);
    process.exit(2);
  }
  if (args.help) {
    console.log("node scripts/gsc-ai-clicks.mjs [--dry-run] [--fixture file.json] [--date YYYY-MM-DD] [--out-dir dir]");
    return;
  }

  const now = args.date ? new Date(`${args.date}T18:00:00Z`) : new Date();
  const date = args.date || todayInDenver(now);
  const fixture = args.fixture ? JSON.parse(fs.readFileSync(args.fixture, "utf8")) : null;

  if (args.dryRun && !fixture && !readServiceAccountSafe()) {
    const windows = comparisonWindows(now);
    console.log(JSON.stringify({
      dry_run: true,
      wrote: false,
      market: MARKET,
      site: process.env.GSC_SITE_URL || DEFAULT_SITE,
      status: "not_configured",
      planned_requests: plannedRequests(windows),
    }, null, 2));
    return;
  }

  const report = await buildReport({ now, date, fixture });
  if (args.dryRun) {
    console.log(JSON.stringify({ dry_run: true, wrote: false, report }, null, 2));
    return;
  }
  const outDir = args.outDir || path.join(root, "data", "seo", "gsc-ai");
  writeReport(report, outDir);
  console.log(`[gsc-ai-clicks] ${MARKET} ${report.status} -> ${path.relative(root, outDir)}/${report.report_date}.json`);
}

const invokedDirectly = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (invokedDirectly) {
  main().catch((err) => {
    console.error(`[gsc-ai-clicks] ${err.message}`);
    process.exit(1);
  });
}
