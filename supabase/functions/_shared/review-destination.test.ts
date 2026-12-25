import { assertEquals } from "jsr:@std/assert@1";
import { isSaltLakeValleyCity, normalizeCity, REVIEW_URL, reviewUrlForCity } from "./review-destination.ts";

Deno.test("Salt Lake Valley cities get the Salt Lake review page", () => {
  for (const city of ["Salt Lake City", "  sandy ", "Millcreek, UT", "West Jordan, Utah 84088", "HOLLADAY", "SLC"]) {
    assertEquals(reviewUrlForCity(city), `${REVIEW_URL}?loc=slc`, city);
  }
});

Deno.test("Heber side, other counties and unknown cities keep the default page", () => {
  for (const city of ["Heber City", "Midway", "Park City", "Provo", "North Salt Lake", "", null, undefined]) {
    assertEquals(reviewUrlForCity(city), REVIEW_URL, String(city));
  }
});

Deno.test("city names are compared without state, zip or extra spaces", () => {
  assertEquals(normalizeCity("  South   Jordan , UT 84095 "), "south jordan");
  assertEquals(isSaltLakeValleyCity("Utah"), false);
});
