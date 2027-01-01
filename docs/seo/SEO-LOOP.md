# SEO Loop (Utah) — live crawl, GSC, fixed ranks, regression-first diff

**Added 2026-08-07.** Ported from the sibling market's implementation. Method originally from the
[seo-god skill](https://github.com/AKCodez/seo-god), implemented natively: no Docker, no container,
**zero npm dependencies**, plain Node.

Canonical cross-market reference (method, honesty rules, porting checklist):
`~/projects/agentic-context-hub/shared/SEO-LOOP-METHOD.md`.

## Why here

The existing `audit-*` scripts are static scans of HTML on disk. None sees what production serves.
This adds real status codes, redirect chains, noindex / thin-content / canonical drift on **rendered**
output, orphan pages by live link graph, Search Console ingestion, the committed Salt Lake Valley
DataForSEO matrix, and a regression-first daily readout with a 48h crawl deadman plus rank freshness.

Run: `node scripts/seo-snapshot.mjs && node scripts/seo-diff.mjs`
Tests: `node --test scripts/seo-diff.test.mjs scripts/seo-crawl.test.mjs scripts/lib/gsc.test.mjs scripts/seo-snapshot.test.mjs`
Schedule: daily ~06:37 Denver (`12:37` UTC), staggered off the sibling market's window so the two
never contend. Also `workflow_dispatch`.

## GSC: this market uses the URL-PREFIX property, not sc-domain

`DEFAULT_SITE` is `https://www.framerestorationutah.com/` — **with the trailing slash**. The
`sc-domain:` form is inaccessible for this property and the sibling market's Google account is
denied, so the sibling's default would have failed here. Repo variable `GSC_SITE_URL` can override.
Until `GSC_SERVICE_ACCOUNT_JSON` is set the loop runs crawl-only and GSC reads "not measured".

## Honesty rules (non-negotiable)

- **`available: false` / `measured: false` mean NOT MEASURED — never zero.** A rank row with
  `position: null`, `measured: true`, and `outsideTop: 30` means measured outside the top 30.
- **A failed crawl writes no snapshot** — a fabricated `pages: 0, issues: []` would read as "every
  issue resolved" in tomorrow's diff.
- **First snapshot reports absolutes only** — no delta against zero.
- **Sort before capping** so truncation can never invent a "new" item in a diff.

## It will never edit pages

seo-god's `act` phase is deliberately not ported — its hard laws don't know this market's compliance
gates. Fixes stay human decisions.

`.vercelignore` excludes `data/seo/`, so committed Search Console query data is never served.

## Verified 2026-08-07 — first live production crawl

**151 URLs, all HTTP 200, 148 indexable.** 18/18 unit tests green.

Findings:

| Severity | Issue | Detail |
| --- | --- | --- |
| warn | `noindex-page` (1) | `/review` — verify this is intentional |
| info | `orphan-page` (2) | `/blog/utah/utah-roof-ventilation-guide`, `/pages/general-contracting` |

The orphans are the useful part: both are in the sitemap but **nothing on the live site links to
them**, so they earn little internal crawl equity. Neither the on-disk audits nor Search Console
would have surfaced that — it needs the live link graph. Fixing is a normal reviewed content change
behind the compliance gate, not automation.

## Fixed Salt Lake Valley ranks — integrated 2026-08-12

The weekly DataForSEO workflow owns the six-city, 24-query mobile matrix in
`data/rank-tracker/panels.json`. The daily loop reads each active panel's committed `latest.json`;
it does not make another provider call and does not duplicate the keyword list in
`data/seo/keywords.json`.

Each readout now includes:

- all six cities in fixed contractor / repair / replacement / roofer order;
- exact organic ranks or the honest `>30` bound;
- exact-CID Maps #1 coverage and Google AI Overview citation coverage;
- per-city GSC main-page demand, strongest child route, and the retained roofing-query floor;
- aggregate progress toward organic #1 and Maps #1 across all 24 query rows;
- a stale warning when the newest weekly panel is more than eight days old.

The GSC client also issues a targeted, exact-regex query+page request for every
keyword in that fixed panel. The broad Search Analytics response is
clicks-sorted and bounded, so it can omit a zero-click commercial query even
when a city child page has substantial aggregate impressions. The targeted
rows are stored in `gsc.tracked_query_pages` (all returned URLs retained) and
the readout reports main-page, child-page, other-page, and multi-URL counts.
An empty targeted response is written as “no rows returned / unknown demand,”
never as zero impressions or proof that a page does not rank.

The weekly rank artifacts also retain the organic top three, local-pack top
three (including public CID attribution), and AI Overview source domains for
every fixed query. These are displacement evidence, not an instruction to copy
competitor pages or listings. They show which entity/page must be surpassed and
which third-party sources already earn citations before a bounded experiment is
chosen.

DataForSEO marks paid local placements with `is_paid`. Those businesses are
retained in a separate evidence list but excluded from `mapPackRank`, the
organic map-pack top three, and Maps #1 goal coverage. A paid local ad can never
satisfy or displace the exact-CID organic Maps goal.

`data/rank-tracker/SLV-MAPS-READINESS-2026-08-12.json` converts those exact-CID
observations into separate relevance, distance, and prominence lanes. Relevance
requires current owner evidence; distance is measured and is never treated as
permission to create a fake location or duplicate profile; prominence combines
the exact-CID review baseline with earned web authority. The ledger is read-only
and cannot authorize a GBP, review, service-area, page, schema, directory, or
other public mutation.

The loader fails closed per panel. A missing, corrupt, incomplete, or mismatched report produces
explicitly unmeasured rows plus a named source issue; it cannot silently reuse partial results as a
complete weekly matrix.

## 2026-08-07 — ported from the shared loop method: page dimension + honest query coverage

Ported wholesale. Nothing changed but the host and the Search Console property; the portable
method lives in `shared/SEO-LOOP-METHOD.md`.

**`gsc.top_pages` (added 2026-08-07)** is the `page` dimension pulled on its own: which URLs earn
impressions and where they rank. The loop already fetched `query+page` but kept only a
`query → page` string map, discarding every metric — so nothing downstream could answer "is this
page invisible?". Summing the query rows by page is **not** a substitute even after the query
storage fix below: those rows are still a bounded slice of the query set (≤400 of up to 5,000), and
per-query positions cannot be averaged into a page position. The page dimension is the only source
that answers the question directly. Snapshots written before this key exists report the page
sections as **not measured**, not as zero.

### Added honesty rules

- **A cap counts as truncation wherever it happens.** `gsc.truncated` reports rows dropped by the
  storage cap as well as by the fetch `rowLimit`. Until 2026-08-07 it tested only
  `queryRows.length >= 1000`, so a 400-row pull stored 200 and still reported `truncated: false` —
  the readout then implied full coverage over half the data. Where counts exist the caveat names
  them ("showing 200 of 400"); a maxed-out fetch says "at least", because the true total is unknown.
- **Coverage is reported as an impression share, not a row count.** "200 of 1000 queries" sounds
  like most of the picture; the same slice covering **2.5% of impressions** does not. The caveat
  rides the GSC totals line so it shows on a first snapshot too, where the new-queries section
  cannot render.
- **A clicks-ordered sample is not a sample.** The Search Analytics API only ever returns rows
  clicks-desc and offers no sort control, so on a low-click site every zero-click query sinks below
  every 1-click query no matter how many impressions it carries. `top_queries` therefore stores the
  **union of the top 200 by clicks and the top 200 by impressions** (≤400 rows, impressions-desc):
  clicks answer "what is working", impressions answer "what is invisible", and either ordering alone
  loses one. The fetch also reaches `rowLimit: 5000`, because that zero-click volume lives in the
  tail — at 1000 Utah's stored slice covered 2.5% of its impressions.

**Two porting slips fixed here at the same time:** the workflow's concurrency group read
`seo-loop-texas`, and CI never ran the unit tests in this repo either — so a green PR said
nothing about whether the loop still worked.

## Weekly close-to-page-one queue

`.github/workflows/close-to-page-one.yml` runs Monday ~08:47 Denver. It is the
review half of this loop, not a second crawl.

What it measures, and only this:

- The lagged 28-day Search Console window already defined in `scripts/lib/gsc.mjs`.
- Query + page rows whose average position is from 5 through 15, inclusive.
- Clicks, impressions, and the ranking page from those rows. Missing metrics are
  dropped. Nothing in the report is an estimated search volume or an estimated position.

What it writes:

- The top 3 pages by the sum of those qualifying impressions, after dropping any
  file whose latest git commit is less than 60 days old, and any URL that is not
  a file in this repo.
- `data/seo/topic-queue/close-to-page-one.json` and a matching markdown file, on a
  **draft** PR (`cursor/close-to-page-one-weekly`). The daily loop does not commit
  this queue to `main`.
- Page-refresh tasks with `status: needs-review`. If one query ranks on more than
  one page, the note says to improve the stronger page and not to add a post.
- A candidate topic only when the measured rows contain no ranking page for that
  query. The blog prioritizer will not draft it until `status` is `approved`,
  `draftable` is true, `city_slug` is set, and `rankingPages` is empty.

Proposal sentences can be added with the blog lane's Claude plan
(`CLAUDE_CODE_OAUTH_TOKEN`, model `claude-sonnet-5-5`). If that secret is absent
the measured-query instructions stay as they are. There is no OpenRouter call.

Search Console credentials are the existing daily-loop secret
`GSC_SERVICE_ACCOUNT_JSON`. Optional repository variable: `GSC_SITE_URL`
(default `https://www.framerestorationutah.com/`). If the secret is unset, the
measure step prints a skip notice and exits 0. It does not print the secret and
it does not invent a query list.

PR #509 is not a pull request in this repository. The approval path is the draft
PR above, then the needs-review queue the blog prioritizer reads after merge.

`scripts/check-published-sitemap.mjs` fails the weekly job, the blog publish
step, and Compliance Gate when the newest indexable page added under `blog/`,
`locations/`, `pages/`, or `index.html` is absent from `sitemap.xml`. A shallow
clone fails that check instead of skipping it. `blog-publish.py` also refuses
to finish if the URL it just inserted is not in the sitemap.

## Generative AI clicks (Utah, report only)

Added as a draft. `scripts/gsc-ai-clicks.mjs` pulls this market's Search Console generative-AI performance with the same `GSC_SERVICE_ACCOUNT_JSON` secret and optional `GSC_SITE_URL` variable the SEO loop already uses. No new secret.

Google's Search Analytics API accepts `scope: "generativeAi"` on `searchanalytics.query` (documented 2026-12-09). With `type: "web"` it returns clicks, impressions and CTR from generative AI features only. Data starts 2026-05-18. Average position and query breakdowns are not returned. If the property has no generative AI impressions in the window, the response has no rows; this script records `no_generative_ai_data` and leaves clicks null rather than writing zero.

Output, committed with the rest of `data/seo/`:

- `data/seo/gsc-ai/<YYYY-MM-DD>.json`
- `data/seo/gsc-ai/latest.json`
- `data/seo/gsc-ai/latest.md`

The file stores the current 28-day window and the previous 28-day window so a later click-drop alert can compare them. This script does not evaluate alerts, and `scripts/seo-diff.mjs` is unchanged.

Dry run (writes nothing): `node scripts/gsc-ai-clicks.mjs --dry-run`
Offline fixture: `node scripts/gsc-ai-clicks.mjs --dry-run --fixture path.json`

