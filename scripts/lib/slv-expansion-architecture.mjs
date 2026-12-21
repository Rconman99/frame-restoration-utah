import assert from "node:assert/strict";

export const isPublishedCityBlogRoute = (file, slug) =>
  typeof file === "string"
  && typeof slug === "string"
  && slug.length > 0
  && file.startsWith(`blog/${slug}/`)
  && file.endsWith(".html");

export function resolveCityRouteInventory({
  city,
  slug,
  mainFile,
  protectedRelatedRoutes,
  discoveredRoutes,
}) {
  assert.equal(typeof city, "string", "city is required");
  assert.equal(typeof slug, "string", "slug is required");
  assert.equal(typeof mainFile, "string", "mainFile is required");
  assert.ok(Array.isArray(protectedRelatedRoutes), `protectedRelatedRoutes must be an array: ${city}`);
  assert.ok(Array.isArray(discoveredRoutes), `discoveredRoutes must be an array: ${city}`);

  const expectedRoutes = [mainFile, ...protectedRelatedRoutes].sort();
  const discovered = [...discoveredRoutes].sort();
  const expectedSet = new Set(expectedRoutes);
  const discoveredSet = new Set(discovered);

  const missing = expectedRoutes.filter((file) => !discoveredSet.has(file));
  assert.deepEqual(missing, [], `route inventory drift: ${city} missing ${missing.join(", ")}`);

  const extra = discovered.filter((file) => !expectedSet.has(file));
  const unexpected = extra.filter((file) => !isPublishedCityBlogRoute(file, slug));
  assert.deepEqual(
    unexpected,
    [],
    `route inventory drift: ${city} unexpected route ${unexpected.join(", ")}`,
  );

  return discovered;
}
