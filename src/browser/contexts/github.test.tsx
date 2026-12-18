import { fileDiffs } from "../lib/diff";
import { expect, test } from "bun:test";
import { Octokit } from "@octokit/core";
import { createGitHubStore, nextPRListRefresh } from "./github";

test("checks stop after the last subscriber leaves, even with a pending request", async () => {
  const client = new Octokit();
  const reply = Promise.withResolvers<void>();
  const requests: string[] = [];
  client.hook.wrap("request", async (_, options) => {
    requests.push(options.url);
    if (options.url !== "/user") await reply.promise;
    return {
      status: 200,
      headers: {},
      url: options.url,
      data: { login: "user", head: { sha: "head" } },
    };
  });
  const store = createGitHubStore(() => client);
  store.initialize("test");
  const leave = store.watchPRChecks("o", "r", 1);
  const leaveAgain = store.watchPRChecks("o", "r", 1);
  const pending = store.fetchPRChecks("o", "r", 1);
  leave();
  expect(store.getState().prChecks.size).toBe(1);
  leaveAgain();
  reply.resolve();
  await pending;
  expect(store.getState().prChecks.size).toBe(0);
  expect(requests.filter((url) => url !== "/user")).toEqual([
    "/repos/{owner}/{repo}/pulls/{pull_number}",
  ]);
});

test("closing a review releases only its own files and parsed diffs", async () => {
  const client = new Octokit();
  const requests: string[] = [];
  client.hook.wrap("request", async (_, options) => {
    const path = String(options.path);
    if (options.url !== "/user") requests.push(path);
    return {
      status: 200,
      headers: {},
      url: options.url,
      data: options.url === "/user" ? { login: "user" } : path,
    };
  });
  const store = createGitHubStore(() => client);
  store.initialize("test");
  const first = store.reviewMemory("o", "r", 1);
  const second = store.reviewMemory("o", "r", 12);
  const file = (memory: typeof first, path: string) =>
    store.getFileContent(memory, "o", "r", path, "main");
  await file(first, "shared");
  await file(first, "unique");
  await file(second, "shared");
  const key = first.track("diff:test");
  fileDiffs.set(key, { hunks: [] });
  expect(store.reviewMemory("o", "r", 1)).toBe(first);
  store.releaseReview("o", "r", 1);
  expect(fileDiffs.has(key)).toBe(false);
  expect(first.signal.aborted).toBe(true);
  expect(second.signal.aborted).toBe(false);
  await file(second, "shared");
  await file(second, "unique");
  expect(requests).toEqual(["shared", "unique", "unique"]);
  store.releaseReview("o", "r", 12);
  const reopened = store.reviewMemory("o", "r", 1);
  await file(reopened, "shared");
  expect(requests).toHaveLength(4);
});

test("closing the last user aborts a file request without affecting a reopened review", async () => {
  const client = new Octokit();
  const started = Promise.withResolvers<AbortSignal>();
  const finish = Promise.withResolvers<void>();
  let calls = 0;
  client.hook.wrap("request", async (_, options) => {
    let data: unknown = { login: "user" };
    if (options.url !== "/user") {
      if (++calls === 1) {
        started.resolve(options.request!.signal as AbortSignal);
        await finish.promise;
        data = "old";
      } else data = "new";
    }
    return { status: 200, headers: {}, url: options.url, data };
  });
  const store = createGitHubStore(() => client);
  store.initialize("test");
  const read = (number: number) =>
    store.getFileContent(
      store.reviewMemory("o", "r", number),
      "o",
      "r",
      "a.ts",
      "main"
    );
  const first = read(1);
  const signal = await started.promise;
  const second = read(2);
  store.releaseReview("o", "r", 1);
  expect(signal.aborted).toBe(false);
  store.releaseReview("o", "r", 2);
  expect(signal.aborted).toBe(true);
  expect(await read(1)).toBe("new");
  finish.resolve();
  const results = await Promise.allSettled([first, second]);
  expect(results.map((r) => r.status)).toEqual(["rejected", "rejected"]);
  expect(await read(1)).toBe("new");
  expect(calls).toBe(2);
});

test("Home pauses list polling during reviews and resumes only when due", () => {
  const list = {
    loading: false,
    refreshing: false,
    error: null,
    lastFetchedAt: 1000,
  };
  expect(nextPRListRefresh(false, list, 90000)).toBeNull();
  expect(nextPRListRefresh(true, list, 90000)).toBe(0);
  expect(nextPRListRefresh(true, list, 51000)).toBe(10000);
  expect(
    nextPRListRefresh(true, { ...list, refreshing: true }, 90000)
  ).toBeNull();
  expect(nextPRListRefresh(true, { ...list, error: "offline" }, 90000)).toBe(
    60000
  );
});
