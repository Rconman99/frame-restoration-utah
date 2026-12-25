// Which review page a customer is sent to.
//
// Utah has two verified Google profiles: Heber City and Salt Lake Valley. A
// review only helps the profile it lands on, and until 2026-12-01 every ask
// went to Heber, so Salt Lake Valley customers were building the wrong one.
// The lead's city decides; anything unknown keeps the Heber default.

export const REVIEW_URL = "https://www.framerestorationutah.com/review";

// Salt Lake County cities served from the Salt Lake Valley profile. Lower-case,
// compared after trimming and dropping a trailing ", UT" / state suffix.
export const SALT_LAKE_VALLEY_CITIES: ReadonlySet<string> = new Set([
  "salt lake city", "slc", "south salt lake", "millcreek", "holladay", "murray",
  "cottonwood heights", "midvale", "sandy", "draper", "south jordan",
  "west jordan", "riverton", "herriman", "bluffdale", "taylorsville",
  "west valley city", "west valley", "kearns", "magna",
]);

export function normalizeCity(city: string | null | undefined): string {
  return (city || "")
    .toLowerCase()
    .replace(/,?\s*(ut|utah)\.?\s*(\d{5})?\s*$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function isSaltLakeValleyCity(city: string | null | undefined): boolean {
  return SALT_LAKE_VALLEY_CITIES.has(normalizeCity(city));
}

// review.html reads ?loc=slc and swaps its Google button to the Salt Lake
// Valley profile. No customer data goes in the link.
export function reviewUrlForCity(city: string | null | undefined): string {
  return isSaltLakeValleyCity(city) ? `${REVIEW_URL}?loc=slc` : REVIEW_URL;
}
