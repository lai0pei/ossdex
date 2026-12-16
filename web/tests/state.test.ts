import { test } from "node:test";
import assert from "node:assert/strict";
import { DEFAULTS, facetFilters, parse, serialize, type ListState } from "../src/state.ts";

const filled: ListState = {
  ...DEFAULTS,
  view: "list",
  q: "vector db",
  within: ["rust", "wasm"],
  readme: true,
  sort: "stars",
  page: 3,
  languages: ["Rust", "Go"],
  topics: ["ai"],
  licenses: ["mit"],
  min_stars: "1000",
  with_readme: true,
  min_gain: "50",
  gain_days: "7",
  repo: "owner/name",
};

test("page URL round-trips every filter", () => {
  assert.deepEqual(parse(serialize(filled, true).toString()), filled);
});

test("view is inferred from params when absent", () => {
  assert.equal(parse("").view, "discover");
  assert.equal(parse("?q=x").view, "list");
  assert.equal(parse("?view=trending").view, "trending");
  assert.equal(parse("?view=bogus").view, "discover");
});

test("API params: real booleans, UI-only keys dropped, gain window always sent", () => {
  const p = serialize(filled, false);
  assert.equal(p.get("readme"), "true");
  assert.equal(p.get("with_readme"), "true");
  for (const k of ["repo", "view", "page"]) assert.equal(p.has(k), false);
  assert.equal(p.get("gain_days"), "7");
  assert.equal(serialize({ ...DEFAULTS, min_gain: "5" }, false).get("gain_days"), "1");
});

test("readme flag is dropped without a search query", () => {
  assert.equal(serialize({ ...DEFAULTS, readme: true }, false).has("readme"), false);
});

test("facet filters ignore search-only keys", () => {
  const p = facetFilters(filled);
  for (const k of ["q", "within", "readme", "sort"]) assert.equal(p.has(k), false);
  assert.deepEqual(p.getAll("languages"), ["Rust", "Go"]);
});

test("repo param must be exactly owner/name", () => {
  assert.equal(parse("?repo=a/b").repo, "a/b");
  for (const bad of ["a", "a/b/similar", "/b", "a/"]) assert.equal(parse(`?repo=${bad}`).repo, "");
});

test("within is trimmed and capped", () => {
  const many = Array.from({ length: 12 }, (_, i) => `within=w${i}`).join("&");
  assert.equal(parse(`?${many}&within=%20`).within.length, 8);
});
