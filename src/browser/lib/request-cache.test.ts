import { expect, test } from "bun:test";
import { MemoryPersistentStore } from "./persistent-cache";
import { RequestCache, cacheKeyMatches } from "./request-cache";

test("cacheKeyMatches covers nested keys but not sibling PR numbers", () => {
  expect(cacheKeyMatches("pr:o/r/1", "pr:o/r/1")).toBe(true);
  expect(cacheKeyMatches("pr:o/r/1:files", "pr:o/r/1")).toBe(true);
  expect(cacheKeyMatches("workflow-runs:o/r/abc", "workflow-runs:o/r")).toBe(
    true
  );
  expect(cacheKeyMatches("pr:o/r/12", "pr:o/r/1")).toBe(false);
  expect(cacheKeyMatches("pr:o/r/10:files", "pr:o/r/1")).toBe(false);
});

test("peek returns durable entries with their original age", async () => {
  const persistent = new MemoryPersistentStore();
  persistent.set("pr:o/r/1", { data: { title: "old" }, timestamp: 1 });
  const cache = new RequestCache(persistent);

  expect(cache.get("pr:o/r/1")).toBeNull();
  expect(await cache.peek("pr:o/r/1")).toEqual({
    data: { title: "old" },
    timestamp: 1,
  });
  // Promoted to memory, but still too old to skip revalidation
  expect(cache.getStale("pr:o/r/1")).toEqual({
    data: { title: "old" },
    isStale: true,
  });
});

test("invalidate removes durable copies for the pattern only", async () => {
  const persistent = new MemoryPersistentStore();
  const cache = new RequestCache(persistent);
  cache.set("pr:o/r/1:comments", ["a"], true);
  cache.set("pr:o/r/12:comments", ["b"], true);

  cache.invalidate("pr:o/r/1");

  expect(await persistent.get("pr:o/r/1:comments")).toBeUndefined();
  expect(await cache.peek("pr:o/r/12:comments")).not.toBeNull();
});

test("memory pressure evicts cold entries and bounds durable promotions", async () => {
  const cache = new RequestCache(new MemoryPersistentStore(), 256 * 1024);
  cache.set("a", "first");
  cache.set("b", "second", true);
  expect(cache.getStale("a")?.data).toBe("first");
  cache.set("c", "third");
  expect(cache.get("b")).toBeNull();
  expect((await cache.peek("b"))?.data).toBe("second");
  expect(cache.get("a")).toBeNull();
  expect(cache.get<string>("c")).toBe("third");

  cache.set("b", "x".repeat(120_000));
  expect(cache.get("c")).toBeNull();
  cache.set("b", "short");
  cache.set(
    "tree",
    new Map(Array.from({ length: 1000 }, (_, i) => [i, "sha"]))
  );
  expect(cache.get("tree")).toBeNull();
  expect(cache.get<string>("b")).toBe("short");
});

test("closing a review suppresses late writes and promotions without deleting durable data", async () => {
  const persistent = new MemoryPersistentStore();
  const cache = new RequestCache(persistent);
  const key = "pr:o/r/1";
  persistent.set(key, { data: "old", timestamp: 1 });
  const read = cache.peek(key);
  const write = Promise.resolve().then(() => cache.set(key, "fresh", true));
  cache.setPending(key, write);
  cache.release((k) => k === key);
  await Promise.all([read, write]);
  expect(cache.getStale(key)).toBeNull();
  expect((await cache.peek(key))?.data).toBe("fresh");
});
