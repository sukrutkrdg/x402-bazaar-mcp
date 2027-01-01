import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { formatRows, listCatalogServices, serviceId, serviceText } from "../src/catalog-list.mjs";

// Shape published by https://402.com.tr/api/catalog: the short text is
// `description`, and there is no `tagline` field.
const catalog = [
  {
    id: "sellability",
    name: "Sellability Check",
    description: "Can you SELL it back, or is it a honeypot?",
    category: "Onchain",
    price: "$0.08",
    input: { address: { type: "string", required: true }, sizeUsd: { type: "string" } },
  },
  { id: "token-age", name: "Token Age", description: "How old is this token, and is it a fresh rug risk?", category: "Onchain", price: "$0.01" },
  { id: "weather", name: "Weather Forecast", description: "Forecast for a city.", category: "Data", price: "$0.002" },
  { id: "legacy", name: "Legacy Row", tagline: "Older catalogs used tagline.", category: "Data", price: "$0.01" },
];
const ids = (opts) => listCatalogServices(catalog, opts).map((r) => r.id);

describe("listCatalogServices", () => {
  it("returns the catalog description as tagline", () => {
    const rows = listCatalogServices(catalog);
    assert.equal(rows.length, 4);
    assert.equal(rows[0].tagline, "Can you SELL it back, or is it a honeypot?");
    assert.equal(rows[3].tagline, "Older catalogs used tagline.");
  });
  it("matches a query against the description, id and name", () => {
    assert.deepEqual(ids({ query: "rug" }), ["token-age"]);
    assert.deepEqual(ids({ query: "weather" }), ["weather"]);
  });
  it("matches all words in any order", () => {
    assert.deepEqual(ids({ query: " Honeypot  check " }), ["sellability"]);
    assert.deepEqual(ids({ query: "honeypot weather" }), []);
  });
  it("filters by category", () => {
    assert.deepEqual(ids({ category: "data" }), ["weather", "legacy"]);
  });
  it("names the inputs and which are required", () => {
    const rows = listCatalogServices(catalog);
    assert.deepEqual(rows[0].inputs, ["address (required)", "sizeUsd"]);
    assert.deepEqual(rows[2].inputs, []);
  });
  it("prefers description when both fields exist", () => {
    assert.equal(serviceText({ description: "from catalog", tagline: "old" }), "from catalog");
  });
  it("returns an empty list when services is not an array", () => {
    assert.deepEqual(listCatalogServices(null), []);
  });
});

describe("formatRows", () => {
  it("is valid JSON, also when empty", () => {
    const rows = listCatalogServices(catalog);
    assert.deepEqual(JSON.parse(formatRows(rows)), { count: 4, services: rows });
    assert.deepEqual(JSON.parse(formatRows([])), { count: 0, services: [] });
  });
});

describe("serviceId", () => {
  it("accepts the tool-name spelling and strips anything else", () => {
    assert.equal(serviceId("token_risk"), "token-risk");
    assert.equal(serviceId(" token-risk "), "token-risk");
    assert.equal(serviceId("../x?y"), "xy");
    assert.equal(serviceId(undefined), "");
  });
});
