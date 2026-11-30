import assert from "node:assert/strict";
import test from "node:test";
import { BlocketUnofficialClient } from "./client";
import { BlocketUnofficialImporter } from "./importer";

test("imports the public Blocket feed with the original publication time", async () => {
  const listingUrl = "https://www.blocket.se/mobility/item/123";
  const published = new Date("2026-11-30T02:15:00Z");
  const client = new BlocketUnofficialClient(null, async (input) => {
    const url = new URL(String(input));
    if (url.href === listingUrl) return new Response("<html></html>");
    assert.equal(url.origin, "https://www.blocket.se");
    assert.equal(url.pathname, "/mobility/search/api/search/SEARCH_ID_CAR_USED");
    assert.equal(url.searchParams.get("sort"), "PUBLISHED_DESC");
    assert.equal(url.searchParams.get("page"), "2");
    assert.equal(url.searchParams.get("year_from"), "2020");
    return Response.json({
      docs: [{
        id: "123", heading: "Audi Q3", canonical_url: listingUrl,
        location: "Täby", price: { amount: 329900 }, year: 2022, make: "Audi",
        model: "Q3", timestamp: published.valueOf(),
      }],
      metadata: { result_size: { match_count: 75 }, paging: { current: 2, last: 2 } },
    });
  });
  const importer = new BlocketUnofficialImporter(client);
  const result = await importer.fetchPage(
    { page: 2, sortOrder: "PUBLISHED_DESC", partition: {
      yearFrom: 2020, yearTo: 2024, priceFrom: 0, priceTo: 400000, mileageFrom: 0, mileageTo: 50000,
    } },
    async ({ error }) => { throw error; },
  );
  assert.equal(result.currentPage, 2);
  assert.equal(result.lastPage, 2);
  assert.deepEqual(result.listings[0].source.publishedAt, published);
});

test("recovers a gallery from the listing page and reuses it while the search feed is empty", async () => {
  const listingUrl = "https://www.blocket.se/mobility/item/123";
  const cdn = "https://images.blocketcdn.se/dynamic";
  const fetches: string[] = [];
  let detailCache = new Map<string, unknown>();
  let searchImages: string[] = [];

  const client = new BlocketUnofficialClient("https://blocket-api.se", async (input) => {
    const url = new URL(String(input));
    fetches.push(url.pathname);
    if (url.pathname === "/v1/search/car") {
      return Response.json({
        docs: [{
          id: "123", heading: "Audi Q3", canonical_url: listingUrl,
          location: "Täby", price: { amount: 329900 }, year: 2022, make: "Audi",
          model: "Q3", image_urls: searchImages,
        }],
        metadata: { result_size: { match_count: 1 }, paging: { current: 1, last: 1 } },
      });
    }
    if (url.pathname === "/v1/ad/car") {
      return Response.json({ description: "Seller text", specifications: { Biltyp: "SUV", Effekt: "190 hk" } });
    }
    return new Response(`<img src="${cdn}/640w/item/123/front"><img src="${cdn}/320w/item/123/side">`);
  });

  const importer = new BlocketUnofficialImporter(client, async () => detailCache);
  const fetchPage = async () => {
    const result = await importer.fetchPage({ page: 1, sortOrder: "PUBLISHED_DESC" }, async ({ error }) => { throw error; });
    return result.listings[0];
  };
  const imported = await fetchPage();
  const gallery = [`${cdn}/default/item/123/front`, `${cdn}/default/item/123/side`];
  assert.deepEqual(imported.listing.images.map(({ url }) => url), gallery);
  const raw = imported.rawPayload as { detail: unknown };
  detailCache = new Map([["123", raw.detail]]);

  fetches.length = 0;
  assert.deepEqual((await fetchPage()).listing.images.map(({ url }) => url), gallery);
  assert.deepEqual(fetches, ["/v1/search/car"]);

  searchImages = [`${cdn}/default/item/123/new-front`];
  assert.deepEqual((await fetchPage()).listing.images.map(({ url }) => url), searchImages);
});
