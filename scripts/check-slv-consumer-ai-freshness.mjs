#!/usr/bin/env node

// The import job passes when there is nothing to import, so a dead source looks
// healthy. This reports which scheduled cities have no recent reading, and the
// workflow turns that into one issue for the owner.
import fs from "node:fs";
import path from "node:path";
import process from "node:process";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

// Readings are weekly. Ten days leaves room for one late run.
export const MAX_AGE_DAYS = 10;

export function overdueReadings(ledger, now = new Date()) {
  const scheduled = ledger.cities.filter((city) => city.scheduled);
  if (scheduled.length === 0) throw new Error("no scheduled city in the consumer-AI ledger");
  return scheduled.flatMap(({ city, latest }) => {
    if (!latest) return [{ city, lastReading: null, ageDays: null }];
    const ageDays = Math.floor((now.getTime() - Date.parse(`${latest.date}T00:00:00Z`)) / 86_400_000);
    if (!Number.isFinite(ageDays)) throw new Error(`invalid reading date for ${city}: ${latest.date}`);
    return ageDays > MAX_AGE_DAYS ? [{ city, lastReading: latest.date, ageDays }] : [];
  });
}

export function describeOverdue(overdue) {
  return overdue
    .map(({ city, lastReading, ageDays }) => lastReading
      ? `${city}: last reading ${lastReading}, ${ageDays} days ago`
      : `${city}: no reading has ever arrived`)
    .join("; ");
}

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { values } = parseArgs({ options: { ledger: { type: "string" } }, strict: true });
  const file = values.ledger || path.join(root, "data/rank-tracker/SLV-CONSUMER-AI-LATEST.json");
  // Prints one line when a reading is overdue and nothing when all is well.
  const summary = describeOverdue(overdueReadings(JSON.parse(fs.readFileSync(file, "utf8"))));
  if (summary) console.log(summary);
}
