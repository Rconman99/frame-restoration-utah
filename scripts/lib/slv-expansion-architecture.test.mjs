import test from "node:test";
import assert from "node:assert/strict";
import { isPublishedCityBlogRoute, resolveCityRouteInventory } from "./slv-expansion-architecture.mjs";

const murrayExpected = [
  "locations/murray.html",
  "locations/murray/storm-damage.html",
  "blog/murray/signs-you-need-new-roof.html",
  "blog/murray/storm-damage-roofing-murray-utah.html",
];

test("published city blog routes are recognized only under that city slug", () => {
  assert.equal(isPublishedCityBlogRoute("blog/murray/reroof-permit-murray.html", "murray"), true);
  assert.equal(isPublishedCityBlogRoute("blog/herriman/reroof-permit-herriman.html", "herriman"), true);
  assert.equal(isPublishedCityBlogRoute("blog/murray/reroof-permit-murray.html", "herriman"), false);
  assert.equal(isPublishedCityBlogRoute("locations/murray/storm-damage.html", "murray"), false);
  assert.equal(isPublishedCityBlogRoute("blog/murray/notes.txt", "murray"), false);
});

test("an exact inventory match stays pinned", () => {
  const pinned = resolveCityRouteInventory({
    city: "Murray",
    slug: "murray",
    mainFile: "locations/murray.html",
    protectedRelatedRoutes: murrayExpected.slice(1),
    discoveredRoutes: [...murrayExpected].reverse(),
  });
  assert.deepEqual(pinned, [...murrayExpected].sort());
});

test("additive published Murray and Herriman blog routes are pinned without failing the inventory", () => {
  const murray = resolveCityRouteInventory({
    city: "Murray",
    slug: "murray",
    mainFile: "locations/murray.html",
    protectedRelatedRoutes: murrayExpected.slice(1),
    discoveredRoutes: [...murrayExpected, "blog/murray/reroof-permit-murray.html"],
  });
  assert.ok(murray.includes("blog/murray/reroof-permit-murray.html"));
  assert.equal(murray.length, 5);

  const herriman = resolveCityRouteInventory({
    city: "Herriman",
    slug: "herriman",
    mainFile: "locations/herriman.html",
    protectedRelatedRoutes: ["blog/herriman/hail-damage-new-homes.html"],
    discoveredRoutes: [
      "locations/herriman.html",
      "blog/herriman/hail-damage-new-homes.html",
      "blog/herriman/reroof-permit-herriman.html",
    ],
  });
  assert.ok(herriman.includes("blog/herriman/reroof-permit-herriman.html"));
  assert.equal(herriman.length, 3);
});

test("removed protected routes still fail closed", () => {
  assert.throws(
    () => resolveCityRouteInventory({
      city: "Murray",
      slug: "murray",
      mainFile: "locations/murray.html",
      protectedRelatedRoutes: murrayExpected.slice(1),
      discoveredRoutes: murrayExpected.filter((file) => file !== "blog/murray/signs-you-need-new-roof.html"),
    }),
    /route inventory drift: Murray missing blog\/murray\/signs-you-need-new-roof\.html/,
  );
});

test("unexpected non-blog route drift still fails closed", () => {
  assert.throws(
    () => resolveCityRouteInventory({
      city: "Murray",
      slug: "murray",
      mainFile: "locations/murray.html",
      protectedRelatedRoutes: murrayExpected.slice(1),
      discoveredRoutes: [...murrayExpected, "locations/murray/new-service.html"],
    }),
    /route inventory drift: Murray unexpected route locations\/murray\/new-service\.html/,
  );
});

test("a blog route from another city is not treated as additive inventory", () => {
  assert.throws(
    () => resolveCityRouteInventory({
      city: "Murray",
      slug: "murray",
      mainFile: "locations/murray.html",
      protectedRelatedRoutes: murrayExpected.slice(1),
      discoveredRoutes: [...murrayExpected, "blog/herriman/reroof-permit-herriman.html"],
    }),
    /route inventory drift: Murray unexpected route blog\/herriman\/reroof-permit-herriman\.html/,
  );
});
