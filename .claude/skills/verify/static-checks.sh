#!/usr/bin/env bash
# Fast checks for the verify skill. No install, no network, no writes to the repository.
# These are scripts this repository already runs on GitHub, minus the ones that need a browser, Deno
# or installed packages. Run from anywhere inside the repository.
set -u
cd "$(git rev-parse --show-toplevel)" || exit 2
out="$(mktemp -d)"
trap 'rm -rf -- "$out"' EXIT

checks=(
  "scripts/frame-guards.mjs"
  "scripts/audit-links.mjs --strict"
  "scripts/audit-cta-integrity.mjs --strict"
  "scripts/audit-booking-links.mjs"
  "scripts/audit-jsonld.mjs"
  "scripts/audit-compliance-words.mjs"
  "scripts/audit-claim-registry.mjs"
  "scripts/repair-faq-visibility.mjs --check"
  "scripts/audit-entity-consistency.mjs --strict"
  "scripts/audit-review-integrity.mjs --strict"
  "scripts/audit-doc-isolation.mjs --strict"
  "scripts/audit-static-assets.mjs"
  "scripts/audit-csp-contract.mjs"
  "scripts/audit-repository-security.mjs"
  "scripts/validate-mobile-ui-contract.mjs"
  "scripts/validate-mobile-contact-corpus.mjs"
  "scripts/sync-shared-asset-versions.mjs --check"
  "scripts/sync-sitemap-images.mjs --check"
  "--test scripts/no-published-prices.test.mjs"
  "--test scripts/roof-cost-calculator.test.mjs"
)

run_one() { # index, node arguments
  # shellcheck disable=SC2086
  if node $2 >"$out/$1.log" 2>&1; then echo ok >"$out/$1.result"; else echo FAIL >"$out/$1.result"; fi
}

i=0
for check in "${checks[@]}"; do
  run_one "$i" "$check" &
  i=$((i + 1))
  if (( i % 4 == 0 )); then wait; fi
done
wait

failed=0
for n in "${!checks[@]}"; do
  result="$(cat "$out/$n.result" 2>/dev/null || echo FAIL)"
  printf '%-4s  %s\n' "$result" "${checks[$n]}"
  if [ "$result" != ok ]; then
    failed=$((failed + 1))
    tail -n 15 "$out/$n.log" | sed 's/^/        /'
  fi
done
echo
echo "$((${#checks[@]} - failed)) of ${#checks[@]} passed. Not covered here: anything in a browser, Deno tests, real texts and calls."
[ "$failed" -eq 0 ]
