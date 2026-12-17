import { test, expect } from "bun:test";
import type { PullRequestFile } from "@/api/types";
import {
  deriveViewed,
  mergeRemoteViewed,
  parseViewedRecords,
  recordView,
} from "./viewed-files";
import type { RemoteViewedState, ViewedRecord } from "./viewed-files";

const file = (sha: string, patch?: string) =>
  ({ filename: "a.ts", sha, patch }) as PullRequestFile;

test("deriveViewed keeps a file viewed only while its blob or patch matches", () => {
  const records = {
    "a.ts": recordView(file("s1", "+x"), "h1"),
    "gone.ts": recordView(undefined, "h1"),
  };

  const same = deriveViewed(records, [file("s1", "+x")]);
  expect([...same.viewedFiles].sort()).toEqual(["a.ts", "gone.ts"]);

  // Rebuilt or rebased: one fingerprint still matches
  expect(deriveViewed(records, [file("s1")]).viewedFiles.has("a.ts")).toBe(
    true
  );
  expect(
    deriveViewed(records, [file("s2", "+x")]).viewedFiles.has("a.ts")
  ).toBe(true);

  const changed = deriveViewed(records, [file("s2", "+y")]);
  expect(changed.viewedFiles.has("a.ts")).toBe(false);
  expect(changed.changedSinceViewed.get("a.ts")).toBe("h1");
});

test("parseViewedRecords reads legacy arrays and ignores garbage", () => {
  const legacy = parseViewedRecords(JSON.stringify(["a.ts"]));
  expect(legacy).toEqual({ "a.ts": {} });
  expect(deriveViewed(legacy, [file("s9", "+z")]).viewedFiles.has("a.ts")).toBe(
    true
  );
  expect(parseViewedRecords("not json")).toEqual({});
  expect(parseViewedRecords(null)).toEqual({});
});

test("mergeRemoteViewed follows GitHub but keeps marks it never received", () => {
  const f = file("s2", "+y");
  const current = recordView(f, "h2");
  const old = recordView(file("s1", "+x"), "h1");
  const merge = (
    record: ViewedRecord | undefined,
    state: RemoteViewedState,
    skip: string[] = []
  ) => {
    const { records, toPush } = mergeRemoteViewed(
      record ? { "a.ts": record } : {},
      new Map([["a.ts", state]]),
      [f],
      "h2",
      new Set(skip)
    );
    const { viewedFiles, changedSinceViewed } = deriveViewed(records, [f]);
    return {
      viewed: viewedFiles.has("a.ts"),
      changed: changedSinceViewed.has("a.ts"),
      pushed: toPush.length > 0,
      at: records["a.ts"]?.at,
    };
  };
  const viewed = { viewed: true, changed: false, pushed: false, at: "h2" };
  const unviewed = { ...viewed, viewed: false, at: undefined };

  expect(merge(undefined, "VIEWED")).toEqual(viewed);
  expect(merge(old, "VIEWED")).toEqual(viewed);

  // Unmarked on GitHub, versus never sent there
  expect(merge({ ...current, synced: true }, "UNVIEWED")).toEqual(unviewed);
  expect(merge(current, "UNVIEWED")).toEqual({ ...viewed, pushed: true });
  expect(merge({ ...current, synced: true }, "UNVIEWED", ["a.ts"])).toEqual(
    viewed
  );

  // Changed since viewed, with and without knowing the viewed version
  const changed = { ...unviewed, changed: true };
  expect(merge(undefined, "DISMISSED")).toEqual(changed);
  expect(merge({}, "DISMISSED")).toEqual(changed);
  expect(merge({ ...old, synced: true }, "DISMISSED")).toEqual({
    ...changed,
    at: "h1",
  });
  // Rebased without changing the file's patch
  expect(merge({ ...current, synced: true }, "DISMISSED")).toEqual(viewed);
});
