import test from "node:test";
import assert from "node:assert/strict";
import { describeOverdue, overdueReadings } from "../check-slv-consumer-ai-freshness.mjs";

const now = new Date("2027-01-15T13:15:00Z");
const ledger = (...cities) => ({ cities });
const city = (name, date, scheduled = true) => ({ city: name, scheduled, latest: date ? { date } : null });

test("a scheduled city that never had a reading is overdue", () => {
  const overdue = overdueReadings(ledger(city("Millcreek", null)), now);
  assert.equal(describeOverdue(overdue), "Millcreek: no reading has ever arrived");
});

test("a weekly reading may be ten days old, not eleven", () => {
  assert.deepEqual(overdueReadings(ledger(city("Millcreek", "2027-01-05")), now), []);
  const overdue = overdueReadings(ledger(city("Millcreek", "2027-01-04")), now);
  assert.equal(describeOverdue(overdue), "Millcreek: last reading 2027-01-04, 11 days ago");
});

test("one fresh city does not hide a city that stopped", () => {
  const overdue = overdueReadings(ledger(city("Salt Lake City", "2027-01-11"), city("Millcreek", "2026-12-14")), now);
  assert.deepEqual(overdue.map((item) => item.city), ["Millcreek"]);
});

test("unscheduled cities are never overdue, and an empty schedule is an error", () => {
  assert.deepEqual(overdueReadings(ledger(city("Sandy", null, false), city("Millcreek", "2027-01-11")), now), []);
  assert.throws(() => overdueReadings(ledger(city("Sandy", null, false)), now), /no scheduled city/);
});

test("a broken date is an error, not a fresh reading", () => {
  assert.throws(() => overdueReadings(ledger(city("Millcreek", "soon")), now), /invalid reading date/);
});
