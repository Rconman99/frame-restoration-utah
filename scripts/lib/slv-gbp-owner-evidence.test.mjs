import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  OWNER_EVIDENCE_MAX_AGE_DAYS,
  baselineServiceAreaStatus,
  effectiveOwnerEvidence,
  latestCoreGooglePanelObservedAt,
  ownerEvidenceIsCurrentAt,
  sanitizeOwnerEvidenceInput,
  serviceAreaStatusFromReceipt,
  validateOwnerEvidenceReceipt,
} from "./slv-gbp-owner-evidence.mjs";

const cities = ["Salt Lake City", "Millcreek", "Sandy"];
const now = new Date("2026-08-12T23:00:00Z");

function validInput() {
  return {
    schemaVersion: 1,
    observedAt: "2026-08-12T22:45:00Z",
    observerAccount: "ryan@framerestorations.com",
    profile: {
      business: "Frame Restoration Utah LLC",
      cid: "5689850818145735734",
      exactCidVisible: true,
      verificationState: "verified",
      businessType: "service-area",
      addressVisibility: "hidden",
      primaryCategory: "Roofing contractor",
      secondaryCategories: ["General contractor"],
      configuredRoofingServices: ["Roof repair"],
      regularHoursState: "configured",
      specialHoursState: "current",
      mostRecentOwnerPhotoDate: "2026-08-10",
      googleRating: 5,
      googleReviewCount: 4,
      reviewResponseCoverageState: "all-responded",
    },
    serviceAreas: [
      { city: "Salt Lake City", savedState: "saved" },
      { city: "Millcreek", savedState: "saved" },
      { city: "Sandy", savedState: "unknown" },
    ],
    attestation: {
      currentOwnerView: true,
      readOnly: true,
      privateAddressOmitted: true,
      credentialsOmitted: true,
      reviewerIdentitiesOmitted: true,
      profileEditsPerformed: false,
    },
  };
}

test("current exact-CID owner-view input produces only a sanitized receipt", () => {
  const receipt = sanitizeOwnerEvidenceInput(validInput(), { expectedCities: cities, now });
  assert.equal(receipt.status, "MEASURED_EXACT_CID_OWNER_VIEW");
  assert.deepEqual(receipt.summary, {
    citiesExpected: 3,
    citiesMeasured: 2,
    saved: 2,
    notSaved: 0,
    unknown: 1,
    knownProfileFields: 12,
  });
  assert.doesNotThrow(() => validateOwnerEvidenceReceipt(receipt, { expectedCities: cities, now }));
  assert.equal(JSON.stringify(receipt).includes("attestation"), false);
});

test("wrong account, wrong CID, edit activity, and stale evidence fail closed", () => {
  const wrongAccount = validInput();
  wrongAccount.observerAccount = "ryanconwell99@gmail.com";
  assert.throws(() => sanitizeOwnerEvidenceInput(wrongAccount, { expectedCities: cities, now }));

  const wrongCid = validInput();
  wrongCid.profile.cid = "8458659884566588108";
  assert.throws(() => sanitizeOwnerEvidenceInput(wrongCid, { expectedCities: cities, now }));

  const edited = validInput();
  edited.attestation.profileEditsPerformed = true;
  assert.throws(() => sanitizeOwnerEvidenceInput(edited, { expectedCities: cities, now }));

  const stale = validInput();
  stale.observedAt = "2026-07-01T12:00:00Z";
  assert.throws(() => sanitizeOwnerEvidenceInput(stale, { expectedCities: cities, now }));

  // Exactly at the limit is still importable; one second past it is not.
  const atLimit = validInput();
  atLimit.observedAt = "2026-07-29T23:00:00Z";
  assert.doesNotThrow(() => sanitizeOwnerEvidenceInput(atLimit, { expectedCities: cities, now }));
  const pastLimit = validInput();
  pastLimit.observedAt = "2026-07-29T22:59:59Z";
  assert.throws(() => sanitizeOwnerEvidenceInput(pastLimit, { expectedCities: cities, now }), /no more than 14 days old/u);
});

test("a stored receipt may age without failing and is read as awaiting once out of date for the panel", () => {
  assert.equal(OWNER_EVIDENCE_MAX_AGE_DAYS, 14);
  const receipt = sanitizeOwnerEvidenceInput(validInput(), { expectedCities: cities, now });
  const muchLater = new Date("2026-12-31T00:00:00Z");

  // The structure check no longer depends on how old the stored receipt is. This is the check
  // that used to throw inside the weekly tracker once a receipt passed 14 days.
  assert.doesNotThrow(() => validateOwnerEvidenceReceipt(receipt, { expectedCities: cities, now: muchLater }));

  // Current: a panel taken before the readout, on the same day, and exactly 14 days after it.
  for (const asOf of ["2026-08-10T09:00:00.000Z", "2026-08-12T23:00:00.000Z", "2026-08-26T22:45:00.000Z"]) {
    assert.equal(ownerEvidenceIsCurrentAt(receipt, asOf), true, asOf);
    assert.equal(effectiveOwnerEvidence(receipt, { expectedCities: cities, asOf, now: muchLater }), receipt, asOf);
  }

  // Aged out: one second past the window, and a panel months later.
  for (const asOf of ["2026-08-26T22:45:01.000Z", "2026-12-21T09:16:00.514Z"]) {
    assert.equal(ownerEvidenceIsCurrentAt(receipt, asOf), false, asOf);
    const effective = effectiveOwnerEvidence(receipt, { expectedCities: cities, asOf, now: muchLater });
    assert.notEqual(effective, receipt);
    assert.equal(effective.status, "AWAITING_CURRENT_OWNER_VIEW_EVIDENCE");
    assert.equal(effective.observedAt, null);
    assert.equal(effective.observerAccount, null);
    assert.equal(effective.profile, null);
    assert.deepEqual(effective.serviceAreas, []);
    assert.deepEqual(effective.summary, {
      citiesExpected: 3,
      citiesMeasured: 0,
      saved: 0,
      notSaved: 0,
      unknown: 3,
      knownProfileFields: 0,
    });
    // The stand-in is itself a well-formed awaiting receipt.
    assert.doesNotThrow(() => validateOwnerEvidenceReceipt(effective, { expectedCities: cities, now: muchLater }));
  }

  // Reading it as awaiting never rewrites the stored receipt.
  assert.equal(receipt.status, "MEASURED_EXACT_CID_OWNER_VIEW");
  assert.equal(receipt.serviceAreas.length, 3);
});

test("an aged-out receipt sends derived city states back to their baseline", () => {
  const receipt = sanitizeOwnerEvidenceInput(validInput(), { expectedCities: cities, now });
  const stateFor = (goal, asOf) => {
    const effective = effectiveOwnerEvidence(receipt, { expectedCities: cities, asOf, now: new Date("2026-12-31T00:00:00Z") });
    const row = new Map(effective.serviceAreas.map((area) => [area.city, area])).get(goal.city);
    return serviceAreaStatusFromReceipt(baselineServiceAreaStatus(goal), row);
  };
  const millcreek = { city: "Millcreek", identityEvidence: "verified-profile-saved-service-area" };
  const saltLakeCity = { city: "Salt Lake City", identityEvidence: "verified-profile-identity-city" };

  const whileCurrent = "2026-08-17T09:00:00.000Z";
  assert.equal(stateFor(millcreek, whileCurrent), "saved-current-profile-service-area-observed");
  assert.equal(stateFor(saltLakeCity, whileCurrent), "verified-profile-identity-city");

  const afterExpiry = "2026-09-07T09:00:00.000Z";
  assert.equal(stateFor(millcreek, afterExpiry), "saved-service-area-observed");
  assert.equal(stateFor(saltLakeCity, afterExpiry), "verified-profile-identity-city");
});

test("awaiting receipts pass through, and bad receipts or a missing panel time still fail closed", () => {
  const receipt = sanitizeOwnerEvidenceInput(validInput(), { expectedCities: cities, now });
  const awaiting = effectiveOwnerEvidence(receipt, { expectedCities: cities, asOf: "2026-12-21T09:16:00.514Z", now: new Date("2026-12-31T00:00:00Z") });
  assert.equal(ownerEvidenceIsCurrentAt(awaiting, "2026-08-12T23:00:00.000Z"), false);
  assert.equal(effectiveOwnerEvidence(awaiting, { expectedCities: cities, asOf: "2026-08-12T23:00:00.000Z", now }), awaiting);

  // A stored receipt dated after "now" is still rejected.
  assert.throws(
    () => validateOwnerEvidenceReceipt(receipt, { expectedCities: cities, now: new Date("2026-08-01T00:00:00Z") }),
    /cannot be dated in the future/u,
  );
  // Without a usable panel time there is nothing to judge a measured receipt against.
  assert.throws(() => effectiveOwnerEvidence(receipt, { expectedCities: cities, asOf: undefined, now }), /weekly panel observation time/u);
  assert.throws(() => effectiveOwnerEvidence(receipt, { expectedCities: cities, asOf: "not a date", now }), /weekly panel observation time/u);
  // Age tolerance does not loosen the structure checks.
  const inconsistent = structuredClone(receipt);
  inconsistent.summary.saved = 99;
  assert.throws(() => effectiveOwnerEvidence(inconsistent, { expectedCities: cities, asOf: "2026-08-12T23:00:00.000Z", now }));
  const wrongCid = structuredClone(receipt);
  wrongCid.targetProfile.cid = "8458659884566588108";
  assert.throws(() => effectiveOwnerEvidence(wrongCid, { expectedCities: cities, asOf: "2026-12-21T09:16:00.514Z", now }));
});

test("the panel time is the newest report in the core registry", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "slv-core-panel-"));
  try {
    const writeJson = (file, value) => {
      fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true });
      fs.writeFileSync(path.join(dir, file), JSON.stringify(value));
    };
    writeJson("panels.json", { panels: [{ id: "a", configPath: "a/config.json" }, { id: "b", configPath: "b/config.json" }] });
    writeJson("a/latest.json", { observedAt: "2026-11-23T09:16:00.514Z" });
    writeJson("b/latest.json", { observedAt: "2026-11-30T09:16:00.514Z" });
    assert.equal(latestCoreGooglePanelObservedAt(dir, "panels.json"), "2026-11-30T09:16:00.514Z");

    // Compared as instants, not strings: "…:00Z" sorts after "…:00.584Z" as text but is earlier.
    writeJson("a/latest.json", { observedAt: "2026-11-30T09:16:00Z" });
    writeJson("b/latest.json", { observedAt: "2026-11-30T09:16:00.584Z" });
    assert.equal(latestCoreGooglePanelObservedAt(dir, "panels.json"), "2026-11-30T09:16:00.584Z");

    // A timestamp without an explicit UTC marker would be read in the machine's own time zone.
    writeJson("b/latest.json", { observedAt: "2026-11-30T09:16:00" });
    assert.throws(() => latestCoreGooglePanelObservedAt(dir, "panels.json"), /must be UTC ISO-8601/u);
    writeJson("b/latest.json", { observedAt: "not a date" });
    assert.throws(() => latestCoreGooglePanelObservedAt(dir, "panels.json"), /must be UTC ISO-8601/u);

    writeJson("panels.json", { panels: [] });
    assert.throws(() => latestCoreGooglePanelObservedAt(dir, "panels.json"), /no panels/u);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test("the panel time given to the freshness check must be explicit UTC", () => {
  const receipt = sanitizeOwnerEvidenceInput(validInput(), { expectedCities: cities, now });
  assert.throws(() => ownerEvidenceIsCurrentAt(receipt, "2026-08-12T23:00:00"), /in UTC/u);
  assert.throws(() => ownerEvidenceIsCurrentAt(receipt, Date.parse("2026-08-12T23:00:00Z")), /in UTC/u);
  assert.equal(ownerEvidenceIsCurrentAt(receipt, "2026-08-12T23:00:00Z"), true);
});

test("whatever the importer writes stays valid for good", () => {
  const later = [now, new Date("2026-08-12T23:00:01Z"), new Date("2027-03-01T00:00:00Z")];

  // Observed at the very instant of import: the receipt's sanitizedAt equals its observedAt.
  const sameInstant = validInput();
  sameInstant.observedAt = "2026-08-12T23:00:00Z";
  const receipt = sanitizeOwnerEvidenceInput(sameInstant, { expectedCities: cities, now });
  assert.ok(Date.parse(receipt.sanitizedAt) >= Date.parse(receipt.observedAt));
  for (const when of later) {
    assert.doesNotThrow(() => validateOwnerEvidenceReceipt(receipt, { expectedCities: cities, now: when }));
  }

  // One second ahead of the import clock used to be accepted, and produced a receipt whose
  // sanitizedAt predated its observedAt: invalid on every later validation, inside the weekly run.
  const ahead = validInput();
  ahead.observedAt = "2026-08-12T23:00:01Z";
  assert.throws(() => sanitizeOwnerEvidenceInput(ahead, { expectedCities: cities, now }), /cannot be dated after the import time/u);
});

test("every script that reads the stored receipt goes through effectiveOwnerEvidence", () => {
  const scriptsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
  // The importer writes the receipt and the standalone validator reports on the stored file
  // itself; the import CLI test only drives the importer. Everything else must read the
  // effective view, or an aged receipt would be treated as current by that one script.
  const allowed = new Set([
    "import-slv-gbp-owner-evidence.mjs",
    "validate-slv-gbp-owner-evidence.mjs",
    "test-import-slv-gbp-owner-evidence.mjs",
    "slv-gbp-owner-evidence.test.mjs",
  ]);
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    if (entry.isDirectory()) return entry.name === "node_modules" ? [] : walk(path.join(dir, entry.name));
    return entry.name.endsWith(".mjs") ? [path.join(dir, entry.name)] : [];
  });
  // Judge code, not prose: a comment that only names the receipt is not a reader, and a comment
  // that mentions the function is not a call. This is a tripwire for an honest mistake, not a
  // proof; a reader that builds the path at run time would get past it.
  // Line comments are dropped wherever they start, except after a colon so a URL in a string survives.
  const code = (file) => fs.readFileSync(file, "utf8").replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|[^:])\/\/.*$/gmu, "$1");
  const readers = walk(scriptsDir)
    .filter((file) => !allowed.has(path.basename(file)))
    .filter((file) => /SLV-GBP-OWNER-VIEW-LATEST|ownerViewGbpEvidence|ownerViewEvidence/u.test(code(file)));
  assert.ok(readers.length >= 7, `expected the known receipt readers, found ${readers.length}`);
  for (const file of readers) {
    assert.match(code(file), /effectiveOwnerEvidence\(/u, `${path.relative(scriptsDir, file)} reads the owner-view receipt without effectiveOwnerEvidence`);
  }
});

test("incomplete or duplicate city matrices fail closed", () => {
  const incomplete = validInput();
  incomplete.serviceAreas.pop();
  assert.throws(() => sanitizeOwnerEvidenceInput(incomplete, { expectedCities: cities, now }));

  const duplicate = validInput();
  duplicate.serviceAreas[2].city = "Millcreek";
  assert.throws(() => sanitizeOwnerEvidenceInput(duplicate, { expectedCities: cities, now }));

  const inconsistentReceipt = sanitizeOwnerEvidenceInput(validInput(), { expectedCities: cities, now });
  inconsistentReceipt.summary.knownProfileFields = 0;
  assert.throws(() => validateOwnerEvidenceReceipt(inconsistentReceipt, { expectedCities: cities, now }));
});

test("private addresses, emails, phone numbers, URLs, and blank templates fail closed", () => {
  for (const unsafeValue of [
    "123 Private Street",
    "person@example.com",
    "801-555-1234",
    "https://example.com/private",
    "API key value",
  ]) {
    const unsafe = validInput();
    unsafe.profile.configuredRoofingServices = [unsafeValue];
    assert.throws(() => sanitizeOwnerEvidenceInput(unsafe, { expectedCities: cities, now }));
  }

  const blank = validInput();
  blank.profile.verificationState = "unknown";
  blank.profile.businessType = "unknown";
  blank.profile.addressVisibility = "unknown";
  blank.profile.primaryCategory = null;
  blank.profile.secondaryCategories = null;
  blank.profile.configuredRoofingServices = null;
  blank.profile.regularHoursState = "unknown";
  blank.profile.specialHoursState = "unknown";
  blank.profile.mostRecentOwnerPhotoDate = null;
  blank.profile.googleRating = null;
  blank.profile.googleReviewCount = null;
  blank.profile.reviewResponseCoverageState = "unknown";
  blank.serviceAreas = blank.serviceAreas.map((row) => ({ ...row, savedState: "unknown" }));
  assert.throws(() => sanitizeOwnerEvidenceInput(blank, { expectedCities: cities, now }));
});

test("sanitized saved-state evidence advances only previously pending city status", () => {
  assert.equal(
    serviceAreaStatusFromReceipt("pending-current-profile-service-area-verification", { city: "Sandy", savedState: "saved" }),
    "saved-current-profile-service-area-observed",
  );
  assert.equal(
    serviceAreaStatusFromReceipt("pending-current-profile-service-area-verification", { city: "Sandy", savedState: "not-saved" }),
    "not-saved-current-profile-service-area",
  );
  assert.equal(
    serviceAreaStatusFromReceipt("pending-current-profile-service-area-verification", { city: "Sandy", savedState: "unknown" }),
    "pending-current-profile-service-area-verification",
  );
  assert.equal(
    serviceAreaStatusFromReceipt("verified-profile-identity-city", { city: "Salt Lake City", savedState: "not-saved" }),
    "verified-profile-identity-city",
  );
  assert.equal(
    serviceAreaStatusFromReceipt("saved-service-area-observed", { city: "Millcreek", savedState: "not-saved" }),
    "not-saved-current-profile-service-area",
  );
  assert.equal(
    serviceAreaStatusFromReceipt("saved-service-area-observed", { city: "Millcreek", savedState: "unknown" }),
    "saved-service-area-observed",
  );
  assert.equal(
    serviceAreaStatusFromReceipt("saved-current-profile-service-area-observed", undefined),
    "pending-current-profile-service-area-verification",
  );
  assert.equal(
    serviceAreaStatusFromReceipt("not-saved-current-profile-service-area", undefined),
    "pending-current-profile-service-area-verification",
  );
});

test("generated service-area states always restart from immutable identity evidence", () => {
  const millcreekBaseline = baselineServiceAreaStatus({
    city: "Millcreek",
    identityEvidence: "verified-profile-saved-service-area",
    serviceAreaStatus: "saved-current-profile-service-area-observed",
  });
  assert.equal(millcreekBaseline, "saved-service-area-observed");
  assert.equal(
    serviceAreaStatusFromReceipt(millcreekBaseline, { city: "Millcreek", savedState: "saved" }),
    "saved-current-profile-service-area-observed",
  );
  assert.equal(serviceAreaStatusFromReceipt(millcreekBaseline, undefined), "saved-service-area-observed");

  assert.equal(
    baselineServiceAreaStatus({
      city: "Sandy",
      identityEvidence: "documented-slv-target-measurement-only",
      serviceAreaStatus: "not-saved-current-profile-service-area",
    }),
    "pending-current-profile-service-area-verification",
  );
});

test("owner evidence captured after the Workspace rename is accepted", () => {
  const renamed = validInput();
  renamed.observerAccount = "ryan@framerestoration.com";
  const receipt = sanitizeOwnerEvidenceInput(renamed, { expectedCities: cities, now });
  assert.equal(receipt.observerAccount, "ryan@framerestoration.com");
  assert.doesNotThrow(() => validateOwnerEvidenceReceipt(receipt, { expectedCities: cities, now }));

  const lookalike = validInput();
  lookalike.observerAccount = "ryan@framerestoration.co";
  assert.throws(() => sanitizeOwnerEvidenceInput(lookalike, { expectedCities: cities, now }));
});
