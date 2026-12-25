@AGENTS.md

# Claude-only notes (Frame Restoration Utah)

AGENTS.md is canonical for commands, lanes and protected paths. The full prior CLAUDE.md
(session log, refresh history, site/SEO narrative, ~1.8 MB) moved unchanged to
`docs/history/CLAUDE-context-archive-2026-10-28.md`; read it only when you need history.

## Critical rules (read before any edit)
- Never invent certifications, awards or memberships. Not true: any BBB letter grade,
  NRCA member, GAF Master Elite / OC Preferred. If unsure, ask; don't guess.
- True and usable: Licensed & Insured in Utah, Free Roof Inspections, 24/7 Storm Response,
  Financing Available, 10-Year Workmanship Warranty, BBB Accredited.
- Do not re-add things that were previously removed.
- Phone: Utah has ONE public number, the Twilio line ending 8802 (display, tel:, sms:, schema,
  GBP, directories, consent/privacy/terms copy). The owner's cell (ending 4422) is internal-only
  as the `LANDON_PHONE` forwarding constant in supabase/functions/handle-{call,lead,sms}; it must
  never appear on a public surface. The SLC tracking DIDs (ending 0526, 8978) are orphaned; do
  not republish them (owner decision pending).
- No drone inspection as a marketed service (drone photography is fine).
- Heber Valley is one market (Heber City, Midway, Wallsburg, Charleston, Daniel); don't fragment.
- "The valley" = Salt Lake Valley premium ZIPs, not Heber Valley.
- Every GBP post needs a photo. NEVER auto-publish to Google Business Profile: owner-manual only.
- Hours: Mon–Sun 8AM–6PM (sitewide since #359, 2026-10-30; matches `index.html` openingHoursSpecification and the footer).

## Git
- Draft PRs only; push to `main` auto-deploys to Vercel, so never push to main directly.
- Use a fresh worktree; the local primary clone may be dirty/stale, don't pull over it.

## Blog approval PRs: never hand-merge blog/index.html or sitemap.xml

Every blog approval PR adds its card at the top of the `.blog-list` grid in `blog/index.html` and its `<url>` just before `</urlset>` in `sitemap.xml`, so two open approval PRs conflict on those two files as soon as one merges. Do not resolve that by keeping both sides and deleting markers: git leaves the card's read-more span and `</div></a>` (and the first `<url>`'s tail) outside the markers, and a hand splice drops them. That is what broke PRs #436, #434 and #419 on 2026-12-11.

When "Merge main into <approval branch>" conflicts on those files:

1. Run `node scripts/resolve-blog-merge.mjs` inside the conflicted merge. It takes main's version of each file whole and re-adds only this branch's own card and `<url>`, whole.
2. If it exits 2 (the branch changed more than its own entry), stop. Abort the merge, label the PR `needs-human`, and leave it. Do not splice.
3. Run `node scripts/check-blog-integrity.mjs` before committing the merge. The **Blog integrity** CI check runs the same script on every PR and on main.
