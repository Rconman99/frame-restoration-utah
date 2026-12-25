#!/usr/bin/env node

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import {
  AWAITING_STATUS,
  MEASURED_STATUS,
  OWNER_EVIDENCE_MAX_AGE_DAYS,
  latestCoreGooglePanelObservedAt,
  ownerEvidenceIsCurrentAt,
  validateOwnerEvidenceReceipt,
} from "./lib/slv-gbp-owner-evidence.mjs";

const root = process.cwd();
const receiptPath = "data/rank-tracker/evidence/SLV-GBP-OWNER-VIEW-LATEST.json";
const requestPath = "data/authority/SLV-SERVICE-AREA-EVIDENCE-REQUEST-2026-08-12.json";
const profileRequestPath = "data/authority/SLV-GBP-OWNER-AUDIT-REQUEST-2026-08-12.json";
const read = (file) => JSON.parse(fs.readFileSync(path.join(root, file), "utf8"));
const serviceAreaRequest = read(requestPath);
const profileRequest = read(profileRequestPath);
const receipt = read(receiptPath);
const expectedCities = [
  ...serviceAreaRequest.alreadyVerified.map(({ city }) => city),
  ...serviceAreaRequest.citiesRequiringCurrentEvidence,
];

validateOwnerEvidenceReceipt(receipt, { expectedCities });
assert.equal(receipt.targetProfile.cid, serviceAreaRequest.targetProfile.cid);
assert.equal(receipt.targetProfile.cid, profileRequest.targetProfile.cid);
assert.equal(receipt.targetProfile.requiredOwnerAccount, serviceAreaRequest.targetProfile.requiredOwnerAccount);
assert.equal(receipt.targetProfile.requiredOwnerAccount, profileRequest.targetProfile.requiredOwnerAccount);
assert.equal(profileRequest.delivery.externalSendAuthorized, false);
assert.equal(serviceAreaRequest.delivery.externalSendAuthorized, false);
assert.ok([AWAITING_STATUS, MEASURED_STATUS].includes(receipt.status));

// The stored receipt only has to be well formed here. Whether the ledgers may still rely on it
// is judged against the latest weekly panel, and an aged-out receipt is not a failure.
const reliedOn = receipt.status === MEASURED_STATUS
  ? ownerEvidenceIsCurrentAt(receipt, latestCoreGooglePanelObservedAt(root))
    ? "current for the latest weekly panel"
    : `more than ${OWNER_EVIDENCE_MAX_AGE_DAYS} days older than the latest weekly panel, so the ledgers read it as awaiting; import a fresh readout to rely on it again`
  : "no readout registered";

console.log(`PASS SLV owner-view evidence receipt: ${receipt.status} (${reliedOn}), ${receipt.summary.citiesMeasured}/${receipt.summary.citiesExpected} city states measured, no private source retained`);
