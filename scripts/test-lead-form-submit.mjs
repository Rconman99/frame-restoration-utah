#!/usr/bin/env node
/**
 * Rendered regression for the two homepage lead forms.
 *
 * A second catch-all submit listener previously caused every click to POST the
 * same lead twice. This test intercepts the live Edge Function URL and asserts
 * that each form emits exactly one request, without sending customer data.
 */

import assert from "node:assert/strict";
import { createReadStream, existsSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium } from "playwright";

const root = resolve(fileURLToPath(new URL("..", import.meta.url)));
const endpointPath = "/functions/v1/handle-lead";
const mimeTypes = {
  ".css": "text/css; charset=utf-8",
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".webp": "image/webp",
  ".woff2": "font/woff2",
};

function resolveRequestPath(rawUrl) {
  const pathname = decodeURIComponent(new URL(rawUrl, "http://local.test").pathname);
  let relative = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  if (!extname(relative)) relative += ".html";
  const absolute = resolve(root, relative);
  if (absolute !== root && !absolute.startsWith(`${root}${sep}`)) return null;
  return absolute;
}

async function requireOneAdditionalPost(posts, label, submit) {
  const baseline = posts.length;
  await submit();
  const deadline = Date.now() + 5_000;
  while (posts.length === baseline && Date.now() < deadline) {
    await new Promise((resolveWait) => setTimeout(resolveWait, 25));
  }
  assert.equal(
    posts.length,
    baseline + 1,
    `${label} emitted ${posts.length - baseline} new lead POSTs; expected 1`,
  );
  await new Promise((resolveWait) => setTimeout(resolveWait, 500));
  assert.equal(
    posts.length,
    baseline + 1,
    `${label} emitted a delayed duplicate lead POST`,
  );
  return baseline;
}

const server = createServer((request, response) => {
  const path = resolveRequestPath(request.url || "/");
  if (!path || !existsSync(path) || !statSync(path).isFile()) {
    response.writeHead(404, { "content-type": "text/plain; charset=utf-8" });
    response.end("Not found");
    return;
  }
  response.writeHead(200, {
    "content-type": mimeTypes[extname(path)] || "application/octet-stream",
    "cache-control": "no-store",
  });
  createReadStream(path).pipe(response);
});

await new Promise((resolveListen, rejectListen) => {
  server.once("error", rejectListen);
  server.listen(0, "127.0.0.1", resolveListen);
});

const address = server.address();
assert(address && typeof address === "object");
const origin = `http://127.0.0.1:${address.port}`;
const systemChrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const browser = await chromium.launch({
  headless: true,
  ...(existsSync(systemChrome) ? { executablePath: systemChrome } : {}),
});

try {
  for (const fixture of [
    { id: "#heroForm", nativeFallback: true, fields: { name: "Regression Test", phone: "4355550100", zip: "84032" } },
    { id: "#leadForm", nativeFallback: true, fields: { first_name: "Regression Test", phone: "4355550100", zip: "84032" } },
    { id: "#frModalForm", openModal: true, nativeFallback: true, fields: { name: "Regression Test", phone: "4355550100", zip: "84032" } },
  ]) {
    const page = await browser.newPage();
    const posts = [];
    page.on("dialog", (dialog) => dialog.dismiss());
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === endpointPath) {
        posts.push({ method: request.method(), body: request.postDataJSON() });
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ success: false }),
        });
        return;
      }
      if (request.url().startsWith(origin)) {
        await route.continue();
        return;
      }
      await route.abort();
    });

    await page.goto(origin, { waitUntil: "domcontentloaded" });
    if (fixture.openModal) {
      await page.evaluate(() => {
        const trigger = document.createElement('button');
        trigger.className = 'free-inspection-trigger';
        document.body.appendChild(trigger);
        trigger.click();
        trigger.remove();
      });
      await page.waitForFunction(() => Boolean(window.FrameRestorationModal));
      // openModal() focuses the name input on a 100 ms timer. If that focus
      // lands while fill() is typing into phone or ZIP, the text goes into the
      // name field instead, the required field stays empty, native validation
      // blocks the submit, and the test sees 0 POSTs (CI run 39195133592).
      // Wait for the modal's own autofocus before filling.
      await page.waitForFunction(() =>
        document.activeElement?.matches('#frModalForm input[name="name"]'),
      );
    }
    const form = page.locator(fixture.id);
    const honeypot = form.locator('input[name="company_website"]');
    assert.equal(await honeypot.count(), 1, `${fixture.id} must contain one honeypot`);
    assert.equal(await honeypot.inputValue(), "", `${fixture.id} honeypot must start blank`);
    assert.equal(await honeypot.getAttribute("tabindex"), "-1", `${fixture.id} honeypot must stay out of tab order`);
    if (fixture.nativeFallback) {
      assert.equal(await form.getAttribute("method"), "post", `${fixture.id} native fallback must POST`);
      assert.equal(
        new URL(await form.getAttribute("action")).pathname,
        endpointPath,
        `${fixture.id} native fallback must target handle-lead`,
      );
    }
    for (const [name, value] of Object.entries(fixture.fields)) {
      await form.locator(`[name="${name}"]`).fill(value);
    }
    const firstPostIndex = await requireOneAdditionalPost(
      posts,
      `${fixture.id} first submit`,
      () => form.locator('button[type="submit"]').click(),
    );
    assert.equal(posts[firstPostIndex].method, "POST", `${fixture.id} must POST`);
    assert.equal(posts[firstPostIndex].body.source_page, "/", `${fixture.id} must report its source page`);
    assert.equal(posts[firstPostIndex].body.company_website, "", `${fixture.id} must preserve the blank honeypot`);
    assert.equal(posts[firstPostIndex].body.sms_consent, false, `${fixture.id} must preserve optional SMS consent`);
    assert.match(posts[firstPostIndex].body.submission_key, /^[0-9a-f-]{36}$/iu, `${fixture.id} must send an idempotency key`);

    const retryPostIndex = await requireOneAdditionalPost(
      posts,
      `${fixture.id} retry`,
      () => form.locator('button[type="submit"]').click(),
    );
    assert.equal(
      posts[retryPostIndex].body.submission_key,
      posts[firstPostIndex].body.submission_key,
      `${fixture.id} must retain its idempotency key across an ambiguous retry`,
    );
    await page.close();
  }

  const noScriptContext = await browser.newContext({ javaScriptEnabled: false });
  for (const fixture of [
    { id: "#heroForm", fields: { name: "Fallback Test", phone: "4355550100", zip: "84032" } },
    { id: "#leadForm", fields: { first_name: "Fallback Test", phone: "4355550100", zip: "84032" } },
  ]) {
    const page = await noScriptContext.newPage();
    const posts = [];
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === endpointPath) {
        posts.push({
          url,
          method: request.method(),
          contentType: request.headers()["content-type"] || "",
          body: request.postData() || "",
        });
        await route.fulfill({ status: 200, contentType: "text/plain", body: "ok" });
        return;
      }
      if (request.url().startsWith(origin)) {
        await route.continue();
        return;
      }
      await route.abort();
    });

    await page.goto(origin, { waitUntil: "domcontentloaded" });
    // Field focus can start CSS smooth scrolling while JavaScript is disabled.
    // Keep the native-submit check deterministic without bypassing click checks.
    await page.evaluate(() => { document.documentElement.style.scrollBehavior = "auto"; });
    const form = page.locator(fixture.id);
    const honeypot = form.locator('input[name="company_website"]');
    assert.equal(await honeypot.count(), 1, `${fixture.id} fallback honeypot is missing`);
    assert.equal(await honeypot.inputValue(), "", `${fixture.id} fallback honeypot must start blank`);
    for (const [name, value] of Object.entries(fixture.fields)) {
      await form.locator(`[name="${name}"]`).fill(value);
    }
    const fallbackPostIndex = await requireOneAdditionalPost(
      posts,
      `${fixture.id} no-script fallback`,
      () => form.locator('button[type="submit"]').click(),
    );
    assert.equal(posts[fallbackPostIndex].method, "POST", `${fixture.id} no-script fallback must POST`);
    assert.equal(posts[fallbackPostIndex].url.search, "", `${fixture.id} must not put lead PII in the URL`);
    assert.match(
      posts[fallbackPostIndex].contentType,
      /^application\/x-www-form-urlencoded/iu,
      `${fixture.id} fallback encoding changed`,
    );
    const payload = new URLSearchParams(posts[fallbackPostIndex].body);
    assert.equal(payload.get("source_page"), "/", `${fixture.id} fallback source is missing`);
    assert.equal(payload.get("phone"), "4355550100", `${fixture.id} fallback body lost the phone`);
    assert.equal(payload.get("company_website"), "", `${fixture.id} fallback body lost the honeypot`);
    await page.close();
  }
  await noScriptContext.close();
  // Article-to-inquiry journey: all network writes are intercepted. A guide's
  // town is context, never inferred as the homeowner's property location.
  for (const city of ['midway', 'hideout', 'charleston']) {
    for (const id of ['#heroForm', '#leadForm']) {
      const page = await browser.newPage();
      const posts = [];
      await page.route('**/*', async route => {
        const request = route.request();
        if (new URL(request.url()).pathname === endpointPath) {
          posts.push(request.postDataJSON());
          return route.fulfill({ status: 503, contentType: 'application/json', body: '{}' });
        }
        if (request.url().startsWith(origin) && request.method() === 'GET') return route.continue();
        return route.abort();
      });
      const article = `/blog/${city}/hail-roof-inspection-${city}`;
      await page.goto(origin + article + '?utm_source=google&utm_medium=organic&utm_campaign=hail_fixture');
      await page.locator(`[data-cta="${city}-hail-inspection"]`).click();
      assert.equal(new URL(page.url()).search, `?roof_guide=${city}`);
      const form = page.locator(id);
      await form.locator('.hail-guide-context').waitFor();
      await form.locator('[name="name"], [name="first_name"]').fill('Campaign Test');
      await form.locator('[name="phone"]').fill('4355550100');
      await form.locator('[name="zip"]').fill('84032');
      await form.locator('details summary').click();
      if (id === '#heroForm') {
        assert.equal(await form.locator('[name="city"]').inputValue(), '', 'Guide must not guess city');
        await form.locator('[name="city"]').fill('Heber City');
        await form.locator('[name="issue"]').selectOption('leak');
      } else {
        await form.locator('[name="message"]').fill('My roof is in Heber City; no active leak.');
      }
      await requireOneAdditionalPost(posts, `${city} ${id}`, () => form.locator('button[type="submit"]').click());
      const payload = posts[0];
      assert.equal(payload.source_page, `/?roof_guide=${city}`);
      assert.equal(payload.utm_source, 'google');
      assert.equal(payload.utm_campaign, 'hail_fixture');
      assert(payload.landing_page.startsWith(article));
      assert.equal(payload.sms_consent, false);
      if (id === '#heroForm') {
        assert.equal(payload.city, 'Heber City');
        assert.equal(payload.issue, 'leak');
        assert.equal(payload.message, undefined, 'Guide must not change urgent-lead classifier input');
      } else assert.equal(payload.message, 'My roof is in Heber City; no active leak.');
      await requireOneAdditionalPost(posts, `${city} retry`, () => form.locator('button[type="submit"]').click());
      assert.equal(posts[1].message, payload.message, 'Retries must not duplicate annotation');
      assert.equal(posts[1].submission_key, payload.submission_key);
      await page.close();
    }
  }
  for (const query of ['', '?roof_guide=__proto__', '?roof_guide=%3Cscript%3E', '?roof_guide=midway&roof_guide=hideout']) {
    const page = await browser.newPage();
    await page.route('**/*', route => route.request().url().startsWith(origin) && route.request().method() === 'GET' ? route.continue() : route.abort());
    await page.goto(origin + query);
    assert.equal(await page.locator('.hail-guide-context').count(), 0);
    assert.equal(await page.evaluate(() => typeof window.FrameHailGuideContext), 'undefined');
    await page.close();
  }
  // Context is query-based and remains available without browser storage.
  const blockedStorage = await browser.newPage();
  await blockedStorage.addInitScript(() => {
    for (const key of ['localStorage', 'sessionStorage']) Object.defineProperty(window, key, { get() { throw new Error('blocked'); } });
  });
  await blockedStorage.route('**/*', route => route.request().url().startsWith(origin) && route.request().method() === 'GET' ? route.continue() : route.abort());
  await blockedStorage.goto(origin + '/?roof_guide=midway');
  assert.equal(await blockedStorage.locator('.hail-guide-context').count(), 2);
  await blockedStorage.close();

  const VALID_IDEA_ID = "ut-2026q4-hail-inspection-01";
  const OTHER_IDEA_ID = "ut-2027q1-roof-leak-02";
  const ideaQuery =
    `/?utm_source=test&utm_medium=test&utm_campaign=gbp&idea_id=${VALID_IDEA_ID}`;

  async function interceptLeadPosts(page, posts) {
    page.on("dialog", (dialog) => dialog.dismiss());
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === endpointPath) {
        posts.push({ method: request.method(), body: request.postDataJSON() });
        await route.fulfill({
          status: 503,
          contentType: "application/json",
          body: JSON.stringify({ success: false }),
        });
        return;
      }
      if (request.url().startsWith(origin)) {
        await route.continue();
        return;
      }
      await route.abort();
    });
  }

  async function fillAndSubmit(page, fixture) {
    if (fixture.openModal) {
      await page.evaluate(() => {
        const trigger = document.createElement("button");
        trigger.className = "free-inspection-trigger";
        document.body.appendChild(trigger);
        trigger.click();
        trigger.remove();
      });
      await page.waitForFunction(() => Boolean(window.FrameRestorationModal));
      await page.waitForFunction(() =>
        document.activeElement?.matches('#frModalForm input[name="name"]'),
      );
    }
    const form = page.locator(fixture.id);
    for (const [name, value] of Object.entries(fixture.fields)) {
      await form.locator(`[name="${name}"]`).fill(value);
    }
    return form;
  }

  const ideaFixtures = [
    { id: "#heroForm", fields: { name: "Regression Test", phone: "4355550100", zip: "84032" } },
    { id: "#leadForm", fields: { first_name: "Regression Test", phone: "4355550100", zip: "84032" } },
    { id: "#frModalForm", openModal: true, fields: { name: "Regression Test", phone: "4355550100", zip: "84032" } },
  ];

  {
    const page = await browser.newPage();
    const posts = [];
    await interceptLeadPosts(page, posts);
    await page.goto(origin + ideaQuery, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.FrameAttribution));
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem("fru_attr_idea_id")),
      VALID_IDEA_ID,
    );
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem("fru_attr_utm_campaign")),
      "gbp",
    );
    await page.goto(origin + "/pages/contact", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.FrameAttribution));
    assert.equal(
      await page.evaluate(() => window.FrameAttribution.get().idea_id),
      VALID_IDEA_ID,
    );
    for (const fixture of ideaFixtures) {
      await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
      await page.waitForFunction(() => Boolean(window.FrameAttribution));
      const form = await fillAndSubmit(page, fixture);
      const postIndex = await requireOneAdditionalPost(
        posts,
        `${fixture.id} idea_id first-touch submit`,
        () => form.locator('button[type="submit"]').click(),
      );
      assert.equal(posts[postIndex].body.idea_id, VALID_IDEA_ID);
      assert.equal(posts[postIndex].body.utm_campaign, "gbp");
      assert.equal(posts[postIndex].body.utm_source, "test");
    }
    await page.close();
  }

  {
    const page = await browser.newPage();
    const posts = [];
    await interceptLeadPosts(page, posts);
    await page.goto(
      origin + `/blog/midway/hail-roof-inspection-midway?utm_source=google&utm_medium=organic&utm_campaign=hail_fixture&idea_id=${VALID_IDEA_ID}`,
    );
    await page.locator('[data-cta="midway-hail-inspection"]').click();
    assert.equal(new URL(page.url()).search, "?roof_guide=midway");
    const form = page.locator("#heroForm");
    await form.locator(".hail-guide-context").waitFor();
    await form.locator('[name="name"]').fill("Campaign Test");
    await form.locator('[name="phone"]').fill("4355550100");
    await form.locator('[name="zip"]').fill("84032");
    await requireOneAdditionalPost(posts, "hail-guide idea_id journey", () =>
      form.locator('button[type="submit"]').click(),
    );
    assert.equal(posts[0].body.idea_id, VALID_IDEA_ID);
    assert.equal(posts[0].body.utm_campaign, "hail_fixture");
    assert.equal(posts[0].body.source_page, "/?roof_guide=midway");
    await page.close();
  }

  {
    const page = await browser.newPage();
    const posts = [];
    await interceptLeadPosts(page, posts);
    await page.goto(origin + "/?utm_campaign=gbp", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.FrameAttribution));
    const form = await fillAndSubmit(page, ideaFixtures[0]);
    const postIndex = await requireOneAdditionalPost(
      posts,
      "missing idea_id submit",
      () => form.locator('button[type="submit"]').click(),
    );
    assert.equal(posts[postIndex].body.idea_id, undefined);
    assert.equal(posts[postIndex].body.utm_campaign, "gbp");
    await page.close();
  }

  for (const invalid of [
    "UT-2026Q4-hail-inspection-01",
    "<script>",
    "x".repeat(200),
    "ut-2026q4-google-ads-01",
  ]) {
    const page = await browser.newPage();
    const posts = [];
    await interceptLeadPosts(page, posts);
    await page.goto(
      origin + `/?utm_campaign=gbp&idea_id=${encodeURIComponent(invalid)}`,
      { waitUntil: "domcontentloaded" },
    );
    await page.waitForFunction(() => Boolean(window.FrameAttribution));
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem("fru_attr_idea_id")),
      null,
    );
    const form = await fillAndSubmit(page, ideaFixtures[0]);
    const postIndex = await requireOneAdditionalPost(
      posts,
      `invalid idea_id ${invalid.slice(0, 24)}`,
      () => form.locator('button[type="submit"]').click(),
    );
    assert.equal(posts[postIndex].body.idea_id, undefined);
    assert.equal(posts[postIndex].body.utm_campaign, "gbp");
    await page.close();
  }

  {
    const page = await browser.newPage();
    const posts = [];
    await interceptLeadPosts(page, posts);
    await page.goto(
      origin +
        `/?idea_id=${VALID_IDEA_ID}&idea_id=${OTHER_IDEA_ID}&utm_campaign=gbp`,
      { waitUntil: "domcontentloaded" },
    );
    await page.waitForFunction(() => Boolean(window.FrameAttribution));
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem("fru_attr_idea_id")),
      null,
    );
    const form = await fillAndSubmit(page, ideaFixtures[0]);
    const postIndex = await requireOneAdditionalPost(
      posts,
      "duplicate idea_id params",
      () => form.locator('button[type="submit"]').click(),
    );
    assert.equal(posts[postIndex].body.idea_id, undefined);
    await page.close();
  }

  {
    const page = await browser.newPage();
    const posts = [];
    await interceptLeadPosts(page, posts);
    await page.goto(origin + ideaQuery, { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.FrameAttribution));
    await page.goto(
      origin + `/pages/contact?idea_id=${OTHER_IDEA_ID}`,
      { waitUntil: "domcontentloaded" },
    );
    await page.waitForFunction(() => Boolean(window.FrameAttribution));
    assert.equal(
      await page.evaluate(() => sessionStorage.getItem("fru_attr_idea_id")),
      VALID_IDEA_ID,
    );
    await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => Boolean(window.FrameAttribution));
    const form = await fillAndSubmit(page, ideaFixtures[0]);
    const postIndex = await requireOneAdditionalPost(
      posts,
      "second-page idea_id keeps first touch",
      () => form.locator('button[type="submit"]').click(),
    );
    assert.equal(posts[postIndex].body.idea_id, VALID_IDEA_ID);
    await page.close();
  }

  {
    const page = await browser.newPage();
    const posts = [];
    await page.addInitScript(() => {
      for (const key of ["localStorage", "sessionStorage"]) {
        Object.defineProperty(window, key, {
          get() {
            throw new Error("blocked");
          },
        });
      }
    });
    await interceptLeadPosts(page, posts);
    await page.goto(origin + ideaQuery, { waitUntil: "domcontentloaded" });
    const form = await fillAndSubmit(page, ideaFixtures[0]);
    const postIndex = await requireOneAdditionalPost(
      posts,
      "blocked storage idea_id submit",
      () => form.locator('button[type="submit"]').click(),
    );
    assert.equal(posts[postIndex].body.idea_id, undefined);
    await page.close();
  }

  {
    const noScriptIdea = await browser.newContext({ javaScriptEnabled: false });
    const page = await noScriptIdea.newPage();
    const posts = [];
    await page.route("**/*", async (route) => {
      const request = route.request();
      const url = new URL(request.url());
      if (url.pathname === endpointPath) {
        posts.push({
          method: request.method(),
          body: request.postData() || "",
        });
        await route.fulfill({ status: 200, contentType: "text/plain", body: "ok" });
        return;
      }
      if (request.url().startsWith(origin)) {
        await route.continue();
        return;
      }
      await route.abort();
    });
    await page.goto(origin + ideaQuery, { waitUntil: "domcontentloaded" });
    await page.evaluate(() => {
      document.documentElement.style.scrollBehavior = "auto";
    });
    const form = page.locator("#heroForm");
    await form.locator('[name="name"]').fill("Fallback Test");
    await form.locator('[name="phone"]').fill("4355550100");
    await form.locator('[name="zip"]').fill("84032");
    const fallbackPostIndex = await requireOneAdditionalPost(
      posts,
      "no-script idea_id fallback",
      () => form.locator('button[type="submit"]').click(),
    );
    const payload = new URLSearchParams(posts[fallbackPostIndex].body);
    assert.equal(payload.get("idea_id"), null);
    await page.close();
    await noScriptIdea.close();
  }

  {
    const { readFileSync } = await import("node:fs");
    const leadsHtml = readFileSync(resolve(root, "leads.html"), "utf8");
    const match = leadsHtml.match(/function leadSource\(r\)\{[\s\S]*?return"direct"\}/);
    assert(match, "leads.html leadSource() is missing");
    const leadSource = new Function(`${match[0]}; return leadSource;`)();
    const fixtures = [
      [{ utm_campaign: "gbp" }, "direct"],
      [{ utm_campaign: "heber_valley_hail" }, "direct"],
      [{ utm_source: "google", utm_medium: "organic" }, "organic_google"],
      [{ utm_source: "google", utm_medium: "cpc" }, "google_ads"],
      [{ gclid: "abc" }, "google_ads"],
      [{ utm_source: "bing" }, "bing"],
      [{ utm_source: "facebook" }, "social"],
      [{ fbclid: "xyz" }, "social"],
      [{ utm_medium: "manual" }, "manual"],
      [{ utm_campaign: "gbp", idea_id: VALID_IDEA_ID }, "direct"],
    ];
    for (const [row, expected] of fixtures) {
      assert.equal(leadSource(row), expected, `leadSource changed for ${JSON.stringify(row)}`);
    }
  }

  console.log(
    "Lead form contract passed: one JSON POST per click, honeypots, retry keys, native fallback; six article-to-form journeys preserve guide, UTMs, actual city, consent and homeowner text; invalid context rejected; idea_id first-touch capture holds and invalid values are dropped.",
  );
} finally {
  await browser.close();
  await new Promise((resolveClose) => server.close(resolveClose));
}
