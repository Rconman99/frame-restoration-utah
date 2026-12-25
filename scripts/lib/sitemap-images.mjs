/**
 * Extraction rules behind the Google image-sitemap entries in sitemap.xml.
 *
 * Google's image extension exists so a crawler can find the photos a page
 * actually shows. Frame's real job photos (project/city galleries, crew shots,
 * service photos, the owner headshot) live under /images/ and were invisible to
 * image search because sitemap.xml carried page URLs only.
 *
 * What counts as a content photo, and why the rules are this narrow:
 *   - Only the page's own <img src>. A <picture> block's <source srcset> lists
 *     the SAME photo at other widths/formats, so taking the <img> the browser
 *     falls back to gives exactly one URL per photo without us having to guess
 *     which srcset variant is "the" image. Preload <link imagesrcset>, og:image
 *     and JSON-LD "image" are metadata, not something the page shows, so they
 *     are not read here.
 *   - Only this site's own /images/ tree, and only the content subtrees. Brand
 *     marks, badges, icons and the social-share card are not job photos and
 *     Google asks for the images a page is about.
 *   - Only raster formats. Every brand mark in this repo that is not caught by
 *     name is an .svg.
 *   - Never a data: URI, a blob:, or another host.
 *
 * Deliberately NOT emitted by the writer: image:caption, image:title,
 * image:geo_location and image:license. Google deprecated all four, and
 * geo_location in particular would publish a claim about where a photo was
 * taken — the same claim scripts/audit-static-assets.mjs strips out of the
 * image files themselves (NO-IMAGE-LOCATION).
 */

export const PRODUCTION_ORIGIN = "https://www.framerestorationutah.com";
const PRODUCTION_HOSTS = new Set(["www.framerestorationutah.com", "framerestorationutah.com"]);

/** Raster formats Google indexes. .svg is excluded: in this repo every .svg is a brand mark. */
const RASTER_EXTENSIONS = /\.(?:jpe?g|png|webp|avif|gif)$/iu;

/** Subtrees that hold real photographs of Frame's work. */
const CONTENT_ROOTS = ["images/photos/", "images/projects/", "images/services/"];

/** Team/owner portraits live at the top of images/ rather than in a subtree. */
const CONTENT_FILE_PATTERN = /^images\/[a-z0-9-]*headshot[a-z0-9-]*\.[a-z0-9]+$/iu;

/**
 * Brand marks, chrome and share cards. Matched against any path segment so a
 * file moved into a content subtree is still excluded.
 */
const NON_CONTENT_PATTERN =
  /(?:^|[/-])(?:logo|wordmark|monogram|diamond|favicon|icon|apple-touch|sprite|badge|og-image|pixel|placeholder)(?:[/.-]|$)/iu;

/**
 * Size/format variant suffixes. Collapsing these is what keeps one photo that a
 * page shows twice at two widths (hero at 1600, card at 1200) to a single entry.
 *
 * A bare run of digits is a width only when it is plausibly a pixel width and is
 * not a year: `-1200` is a width, `-2026` is the year in
 * salt-lake-city-residential-reroof-2026, and `-1`/`-2` are the distinct photos
 * in sandy-storm-damage-reroof-1 / -2.
 */
const VARIANT_SUFFIX = /-(?:\d{2,4}w|sm|md|lg|xl|thumb)$/iu;
const BARE_WIDTH_SUFFIX = /-(\d{3,4})$/u;

function isPlausibleWidth(value) {
  const width = Number(value);
  if (!Number.isInteger(width) || width < 240 || width > 4096) return false;
  return !/^(?:19|20)\d\d$/u.test(value);
}

/** Identity of the photograph behind a file path, ignoring format and width. */
export function photoKey(rel) {
  let base = String(rel).replace(/\.[a-z0-9]+$/iu, "");
  for (;;) {
    if (VARIANT_SUFFIX.test(base)) {
      base = base.replace(VARIANT_SUFFIX, "");
      continue;
    }
    const bare = BARE_WIDTH_SUFFIX.exec(base);
    if (bare && isPlausibleWidth(bare[1])) {
      base = base.slice(0, -bare[0].length);
      continue;
    }
    return base;
  }
}

/**
 * Resolve one `src` token to a repo-relative path, or null when it is not an
 * image on this site. `pageRel` is the page the token came from, so relative
 * tokens resolve the way a browser would.
 */
export function resolveSiteImage(rawToken, pageRel) {
  const token = String(rawToken || "").trim().replaceAll("&amp;", "&");
  if (!token || /^(?:data:|blob:|mailto:|tel:|sms:|javascript:|#)/iu.test(token)) return null;

  let pathname;
  if (/^(?:[a-z][a-z0-9+.-]*:)?\/\//iu.test(token)) {
    let url;
    try {
      url = new URL(token, PRODUCTION_ORIGIN);
    } catch {
      return null;
    }
    if (url.protocol !== "https:" && url.protocol !== "http:") return null;
    if (!PRODUCTION_HOSTS.has(url.hostname.toLowerCase())) return null;
    pathname = url.pathname;
  } else {
    const withoutSuffix = token.split(/[?#]/u, 1)[0];
    if (!withoutSuffix) return null;
    if (withoutSuffix.startsWith("/")) {
      pathname = withoutSuffix;
    } else {
      const dir = String(pageRel || "").split("/").slice(0, -1).join("/");
      const segments = [];
      for (const segment of `${dir ? `${dir}/` : ""}${withoutSuffix}`.split("/")) {
        if (!segment || segment === ".") continue;
        if (segment === "..") segments.pop();
        else segments.push(segment);
      }
      pathname = `/${segments.join("/")}`;
    }
  }

  let rel;
  try {
    rel = decodeURIComponent(pathname).replace(/^\/+/u, "");
  } catch {
    return null;
  }
  if (!rel || rel.includes("..")) return null;
  return rel;
}

/** Is this repo-relative path one of Frame's own content photographs? */
export function isContentImage(rel) {
  if (!rel || !RASTER_EXTENSIONS.test(rel)) return false;
  if (NON_CONTENT_PATTERN.test(rel)) return false;
  if (CONTENT_FILE_PATTERN.test(rel)) return true;
  return CONTENT_ROOTS.some((prefix) => rel.startsWith(prefix));
}

/** Every `<img>` tag's `src`, in document order. Comments are skipped. */
export function imgSrcTokens(html) {
  const text = String(html).replace(/<!--[\s\S]*?-->/gu, "");
  const tokens = [];
  for (const tag of text.matchAll(/<img\b[^>]*>/giu)) {
    const src = /\bsrc\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+))/iu.exec(tag[0]);
    if (src) tokens.push(src[1] ?? src[2] ?? src[3]);
  }
  return tokens;
}

/**
 * The content photographs one page shows, in document order, one entry per
 * distinct photograph. The first URL the page uses for a photograph wins, which
 * is its main `src`.
 */
export function contentImagesForPage(html, pageRel) {
  const byKey = new Map();
  for (const token of imgSrcTokens(html)) {
    const rel = resolveSiteImage(token, pageRel);
    if (!rel || !isContentImage(rel)) continue;
    const key = photoKey(rel);
    if (byKey.has(key)) continue;
    byKey.set(key, rel);
  }
  return [...byKey.values()];
}

/** Absolute canonical URL for a repo-relative image path. */
export function absoluteImageUrl(rel) {
  return `${PRODUCTION_ORIGIN}/${String(rel).split("/").map(encodeURIComponent).join("/")}`;
}

/** `User-agent: *` Disallow prefixes from robots.txt. */
export function robotsDisallowRules(robotsText) {
  const rules = [];
  let inStar = false;
  for (const raw of String(robotsText).split(/\r?\n/u)) {
    const line = raw.replace(/#.*$/u, "").trim();
    if (!line) continue;
    const match = /^([A-Za-z-]+)\s*:\s*(.*)$/u.exec(line);
    if (!match) continue;
    const field = match[1].toLowerCase();
    const value = match[2].trim();
    if (field === "user-agent") {
      inStar = value === "*";
      continue;
    }
    if (inStar && field === "disallow" && value) rules.push(value);
  }
  return rules;
}

/** Would robots.txt keep a crawler out of this path? */
export function robotsBlocks(rules, pathname) {
  return rules.some((rule) => {
    if (rule === "/") return true;
    const literal = rule.replace(/\*+$/u, "");
    return pathname.startsWith(literal);
  });
}
