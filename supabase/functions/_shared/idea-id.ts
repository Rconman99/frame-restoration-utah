// Frame Utah marketing idea IDs. One ID names one idea across the ad, the
// landing-page capture, the form payload, and public.leads.idea_id.
//
// Invalid, missing, or reserved-word values are dropped (null). They never
// reject a lead and they are never truncated into a stored value.

export const IDEA_ID_MAX_LENGTH = 40;
export const IDEA_ID_PATTERN =
  /^ut-[0-9]{4}q[1-4]-[a-z0-9]+(-[a-z0-9]+)*-[0-9]{2}$/;

// Substring match: leads.html leadSource() and directory bucketing look for
// these words inside campaign-like strings, so an idea_id must not contain them.
export const IDEA_ID_RESERVED_WORDS = [
  "google",
  "bing",
  "facebook",
  "instagram",
  "cpc",
  "manual",
  "ads",
  "yelp",
  "birdeye",
  "bbb",
  "homeadvisor",
  "angi",
  "thumbtack",
  "nextdoor",
] as const;

export function ideaIdContainsReservedWord(value: string): boolean {
  return IDEA_ID_RESERVED_WORDS.some((word) => value.includes(word));
}

export function normalizeIdeaId(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > IDEA_ID_MAX_LENGTH) return null;
  if (!IDEA_ID_PATTERN.test(trimmed)) return null;
  if (ideaIdContainsReservedWord(trimmed)) return null;
  return trimmed;
}
