import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import {
  MARKET,
  DEFAULT_SITE,
  HISTORY_START,
  buildReport,
  comparisonWindows,
  plannedRequests,
  writeReport,
} from "./gsc-ai-clicks.mjs";

const { privateKey } = generateKeyPairSync("rsa", {
  modulusLength: 2048,
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

const SA = JSON.stringify({
  client_email: "fixture@example.iam.gserviceaccount.com",
  private_key: privateKey,
  token_uri: "https://oauth2.example/token",
});

const here = path.dirname(fileURLToPath(import.meta.url));
const script = path.join(here, "gsc-ai-clicks.mjs");

function fakeGsc(handler) {
  const calls = [];
  const fetchImpl = async (url, opts) => {
    if (String(url).includes("oauth2")) {
      return { ok: true, json: async () => ({ access_token: "t", expires_in: 3600 }) };
    }
    const body = JSON.parse(opts.body);
    calls.push({ url: String(url), body });
    const response = handler(body);
    if (response?.httpError) {
      return { ok: false, status: response.httpError, json: async () => ({ error: { message: response.message || "bad" } }) };
    }
    return { ok: true, json: async () => response };
  };
  return { fetchImpl, calls };
}

test("market and default property stay inside this repo", () => {
  assert.equal(MARKET, "utah");
  assert.equal(DEFAULT_SITE, "https://www.framerestorationutah.com/");
  const source = fs.readFileSync(script, "utf8");
  for (const other of ["sc-domain:framerestoration.com","framerestorationidaho.com"]) {
    assert.equal(source.includes(other), false, `must not reference another market property: ${other}`);
  }
});

test("planned requests use scope generativeAi and never the query dimension", () => {
  const windows = comparisonWindows(new Date("2027-01-01T18:00:00Z"));
  const reqs = plannedRequests(windows);
  assert.equal(reqs.length, 4);
  for (const req of reqs) {
    assert.equal(req.body.scope, "generativeAi");
    assert.equal(req.body.type, "web");
    assert.equal((req.body.dimensions || []).includes("query"), false);
  }
  assert.equal(HISTORY_START, "2026-05-18");
  assert.equal(windows.current.endDate, "2026-12-29");
  assert.equal(windows.current.startDate, "2026-12-02");
  assert.equal(windows.prior.endDate, "2026-12-01");
  assert.equal(windows.prior.startDate, "2026-11-04");
});

test("rows become clicks, impressions and ctr, and position is dropped", async () => {
  const { fetchImpl, calls } = fakeGsc((body) => {
    const dims = (body.dimensions || []).join("+");
    if (dims === "date") return { rows: [{ keys: ["2026-12-03"], clicks: 2, impressions: 40, ctr: 0.05, position: 3 }] };
    if (dims === "page") return { rows: [{ keys: ["https://example.com/a"], clicks: 4, impressions: 80, ctr: 0.05 }] };
    if (body.startDate === "2026-11-04") return { rows: [{ clicks: 6, impressions: 90, ctr: 0.0667 }] };
    return { rows: [{ clicks: 9, impressions: 120, ctr: 0.075 }] };
  });
  const report = await buildReport({
    env: { GSC_SERVICE_ACCOUNT_JSON: SA },
    fetchImpl,
    now: new Date("2027-01-01T18:00:00Z"),
    date: "2027-01-01",
  });
  assert.equal(report.status, "ok");
  assert.equal(report.available, true);
  assert.equal(report.has_generative_ai_data, true);
  assert.deepEqual(report.current, { clicks: 9, impressions: 120, ctr: 0.075 });
  assert.deepEqual(report.prior, { clicks: 6, impressions: 90, ctr: 0.0667 });
  assert.equal(report.by_page[0].page, "https://example.com/a");
  assert.equal(report.by_date[0].date, "2026-12-03");
  assert.equal("position" in report.by_date[0], false);
  assert.equal(report.alerts, "not_evaluated_here");
  assert.equal(calls.length, 4);
  assert.equal(calls.every((c) => c.body.scope === "generativeAi"), true);
  assert.equal(calls.some((c) => String(c.url).includes(encodeURIComponent(DEFAULT_SITE))), true);
});

test("no rows is no_generative_ai_data, not zero clicks", async () => {
  const { fetchImpl } = fakeGsc(() => ({}));
  const report = await buildReport({
    env: { GSC_SERVICE_ACCOUNT_JSON: SA },
    fetchImpl,
    now: new Date("2027-01-01T18:00:00Z"),
    date: "2027-01-01",
  });
  assert.equal(report.status, "no_generative_ai_data");
  assert.equal(report.available, true);
  assert.equal(report.has_generative_ai_data, false);
  assert.equal(report.current, null);
  assert.equal(report.prior, null);
});

test("missing credentials are not_configured and do not call the API", async () => {
  let called = false;
  const report = await buildReport({
    env: {},
    fetchImpl: async () => {
      called = true;
      throw new Error("should not fetch");
    },
    now: new Date("2027-01-01T18:00:00Z"),
    date: "2027-01-01",
  });
  assert.equal(called, false);
  assert.equal(report.status, "not_configured");
  assert.equal(report.available, false);
  assert.equal(report.current, null);
});

test("API errors are recorded and do not throw", async () => {
  const { fetchImpl } = fakeGsc(() => ({ httpError: 403, message: "forbidden" }));
  const report = await buildReport({
    env: { GSC_SERVICE_ACCOUNT_JSON: SA },
    fetchImpl,
    now: new Date("2027-01-01T18:00:00Z"),
    date: "2027-01-01",
  });
  assert.equal(report.status, "api_error");
  assert.equal(report.available, false);
  assert.match(report.reason, /403/);
  assert.equal(report.current, null);
});

test("fixture mode and dry-run write nothing", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gsc-ai-"));
  const fixture = path.join(dir, "fixture.json");
  fs.writeFileSync(fixture, JSON.stringify({
    current_totals: { rows: [{ clicks: 3, impressions: 30, ctr: 0.1 }] },
    prior_totals: {},
    current_by_date: { rows: [] },
    current_by_page: { rows: [] },
  }));
  const out = path.join(dir, "out");
  const result = spawnSync(process.execPath, [script, "--dry-run", "--fixture", fixture, "--date", "2027-01-01", "--out-dir", out], {
    encoding: "utf8",
    env: { ...process.env, GSC_SERVICE_ACCOUNT_JSON: "" },
  });
  assert.equal(result.status, 0, result.stderr);
  const printed = JSON.parse(result.stdout);
  assert.equal(printed.dry_run, true);
  assert.equal(printed.wrote, false);
  assert.equal(printed.report.status, "ok");
  assert.equal(printed.report.current.clicks, 3);
  assert.equal(printed.report.prior, null);
  assert.equal(printed.report.prior_status, "no_generative_ai_data");
  assert.equal(fs.existsSync(out), false);
});

test("write mode stores dated, latest json and markdown under the output dir", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "gsc-ai-write-"));
  const report = {
    schema: "frame.gsc-generative-ai.v1",
    market: MARKET,
    site: DEFAULT_SITE,
    report_date: "2027-01-01",
    status: "no_generative_ai_data",
    reason: "none",
    source: { scope: "generativeAi", type: "web" },
    windows: {
      current: { startDate: "2026-12-02", endDate: "2026-12-29" },
      prior: { startDate: "2026-11-04", endDate: "2026-12-01" },
    },
    current: null,
    prior: null,
    by_page: [],
  };
  writeReport(report, dir);
  assert.equal(fs.existsSync(path.join(dir, "2027-01-01.json")), true);
  assert.equal(fs.existsSync(path.join(dir, "latest.json")), true);
  const md = fs.readFileSync(path.join(dir, "latest.md"), "utf8");
  assert.match(md, /not measured/);
  assert.match(md, /not evaluated by this pull/);
});
