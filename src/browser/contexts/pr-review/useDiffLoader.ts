import { useEffect } from "react";
import type { RangeFile } from "@/browser/lib/rebase-range";
import type { ReviewMemory } from "@/browser/lib/review-memory";
import { diffService, fileDiffs as diffCache } from "@/browser/lib/diff";
import { useGitHub } from "@/browser/contexts/github";
import { usePRReviewStore, usePRReviewSelector, type ParsedDiff } from ".";

const pendingByReview = new WeakMap<
  ReviewMemory,
  Map<string, Promise<ParsedDiff>>
>();
// Holds patch-only and full-content parses side by side.
const MAX_CACHE_SIZE = 200;
// Shared so identity checks against the store's loaded diff stay stable.
const EMPTY_DIFF: ParsedDiff = { hunks: [] };

// Check if a diff is already cached with full syntax highlighting (sync check).
// Keyed by base ref as well as blob sha: the same head blob has a different
// patch when the diff is narrowed to "changes since" an intermediate commit.
function getFullDiffFromCache(
  memory: ReviewMemory,
  file: RangeFile,
  baseRef: string
): ParsedDiff | null {
  if (!file.patch || !file.sha) return EMPTY_DIFF;
  // Only return if we have the full content version with proper syntax highlighting
  return (
    diffCache.get(
      memory.track(`diff:${baseKey(file, baseRef)}:${file.sha}:full`)
    ) ?? null
  );
}

// A rebased range file's old side is synthesized content, not `baseRef`.
function baseKey(file: RangeFile, baseRef: string | undefined) {
  return file.rebased_base?.key ?? baseRef ?? "";
}

// Diffs parsed from the patch alone, shown while full file contents load.
const patchOnlyDiffs = new WeakSet<ParsedDiff>();

/** Content getter function type for fetching file content */
type FileContentGetter = (path: string, ref: string) => Promise<string>;

async function fetchParsedDiff(
  memory: ReviewMemory,
  file: RangeFile,
  getFileContent?: FileContentGetter,
  baseRef?: string,
  headRef?: string
): Promise<ParsedDiff> {
  if (!file.patch || !file.sha) return EMPTY_DIFF;

  // Cache key includes whether we have file content (for better highlighting)
  const hasContent = !!(getFileContent && baseRef && headRef);
  const cacheKey = memory.track(
    `diff:${baseKey(file, baseRef)}:${file.sha}${hasContent ? ":full" : ""}`
  );
  const cached = diffCache.get(cacheKey);
  if (cached) return cached;

  let pendingFetches = pendingByReview.get(memory);
  if (!pendingFetches) {
    pendingFetches = new Map();
    pendingByReview.set(memory, pendingFetches);
  }
  const existing = pendingFetches.get(cacheKey);
  if (existing) return existing;

  const fetchPromise = (async () => {
    let oldContent: string | undefined;
    let newContent: string | undefined;

    // Fetch file content for better syntax highlighting if getter is provided
    if (getFileContent && baseRef && headRef) {
      try {
        const [oldResult, newResult] = await Promise.all([
          // For deleted files or renames, use previous_filename for base
          file.rebased_base
            ? Promise.resolve(file.rebased_base.content)
            : file.status === "added"
              ? Promise.resolve("")
              : getFileContent(
                  file.previous_filename || file.filename,
                  baseRef
                ).catch(() => ""),
          // For deleted files, new content is empty
          file.status === "removed"
            ? Promise.resolve("")
            : getFileContent(file.filename, headRef).catch(() => ""),
        ]);
        oldContent = oldResult;
        newContent = newResult;
      } catch {
        // If fetching content fails, continue without it
      }
    }

    memory.signal.throwIfAborted();
    // Use WebWorker for diff parsing (off main thread)
    const parsed = await diffService.parseDiff(
      file.patch!,
      file.filename,
      file.previous_filename,
      oldContent,
      newContent
    );

    memory.signal.throwIfAborted();

    if (!parsed.hunks) {
      return { hunks: [] };
    }

    // Add to cache
    if (diffCache.size >= MAX_CACHE_SIZE) {
      const firstKey = diffCache.keys().next().value;
      if (firstKey) diffCache.delete(firstKey);
    }
    diffCache.set(cacheKey, parsed);

    return parsed;
  })();

  pendingFetches.set(cacheKey, fetchPromise);
  try {
    return await fetchPromise;
  } finally {
    pendingFetches.delete(cacheKey);
  }
}

export function useDiffLoader() {
  const store = usePRReviewStore();
  const memory = store.memory;
  const github = useGitHub();
  const owner = usePRReviewSelector((s) => s.owner);
  const repo = usePRReviewSelector((s) => s.repo);
  const pr = usePRReviewSelector((s) => s.pr);
  const selectedFile = usePRReviewSelector((s) => s.selectedFile);
  const files = usePRReviewSelector((s) => s.files);
  const loadedDiffs = usePRReviewSelector((s) => s.loadedDiffs);
  const diffRange = usePRReviewSelector((s) => s.diffRange);
  // In a narrowed range the "old" side is the start commit, not the PR base.
  const baseRef = diffRange?.startSha ?? pr.base.sha;
  const headRef = diffRange?.endSha ?? pr.head.sha;

  useEffect(() => {
    if (!selectedFile) return;

    const file = files.find((f) => f.filename === selectedFile);
    if (!file) return;

    const currentFile = selectedFile;

    // Check cache synchronously - only use if we have full content version
    const cached = getFullDiffFromCache(memory, file, baseRef);
    if (cached) {
      if (loadedDiffs[currentFile] !== cached) {
        store.setLoadedDiff(currentFile, cached);
      }
      return;
    }

    // Already loaded in store (a patch-only diff still needs its upgrade)
    const loaded = loadedDiffs[currentFile];
    if (loaded && !patchOnlyDiffs.has(loaded)) return;

    let cancelled = false;
    // Show the diff from the patch right away. Full file contents only
    // refine highlighting and enable context expansion.
    if (!loaded) {
      fetchParsedDiff(memory, file, undefined, baseRef)
        .then((diff) => {
          if (cancelled || memory.signal.aborted) return;
          const state = store.getSnapshot();
          if (
            state.selectedFile === currentFile &&
            !state.loadedDiffs[currentFile] &&
            !getFullDiffFromCache(memory, file, baseRef)
          ) {
            patchOnlyDiffs.add(diff);
            store.setLoadedDiff(currentFile, diff);
            store.setDiffLoading(currentFile, false);
          }
        })
        .catch(() => {});
    }

    // Start fetch immediately (no debounce - we have deduplication)
    // Show loading only if fetch takes > 50ms
    const loadingTimeoutId = setTimeout(() => {
      if (
        store.getSnapshot().selectedFile === currentFile &&
        !store.getSnapshot().loadedDiffs[currentFile]
      ) {
        store.setDiffLoading(currentFile, true);
      }
    }, 50);

    // Create file content getter for better syntax highlighting
    // The PR's patches are against the merge base, not the base branch tip.
    const getFileContent: FileContentGetter = (path, ref) =>
      !diffRange && ref === pr.base.sha
        ? github
            .getMergeBase(memory, owner, repo, pr.base.sha, pr.head.sha)
            .then((sha) =>
              github.getFileContent(memory, owner, repo, path, sha)
            )
        : github.getFileContent(memory, owner, repo, path, ref);

    // Fetch immediately with full file content for better highlighting
    fetchParsedDiff(memory, file, getFileContent, baseRef, headRef)
      .then((diff) => {
        if (cancelled || memory.signal.aborted) return;
        if (store.getSnapshot().selectedFile === currentFile) {
          if (store.getSnapshot().loadedDiffs[currentFile] !== diff) {
            store.setLoadedDiff(currentFile, diff);
          }
          store.setDiffLoading(currentFile, false);

          // Prefetch next files aggressively (5 ahead, 2 behind)
          // Fetch with full file content for instant switching with proper highlighting
          const currentIndex = files.findIndex(
            (f) => f.filename === currentFile
          );
          const filesToPrefetch = [
            ...files.slice(Math.max(0, currentIndex - 2), currentIndex),
            ...files.slice(currentIndex + 1, currentIndex + 6),
          ].filter(
            (f) =>
              !store.getSnapshot().loadedDiffs[f.filename] &&
              !getFullDiffFromCache(memory, f, baseRef)
          );

          // Prefetch with full file content for proper syntax highlighting
          // Write to store for instant switching
          Promise.all(
            filesToPrefetch.map((pfile) =>
              fetchParsedDiff(memory, pfile, getFileContent, baseRef, headRef)
                .then((pdiff) => {
                  if (!memory.signal.aborted)
                    store.setLoadedDiff(pfile.filename, pdiff);
                })
                .catch(() => {})
            )
          );
        }
      })
      .catch((err) => {
        if (
          err?.name !== "AbortError" &&
          store.getSnapshot().selectedFile === currentFile
        ) {
          console.error(err);
          store.setDiffLoading(currentFile, false);
        }
      });

    // Cleanup: cancel loading timeout
    return () => {
      cancelled = true;
      clearTimeout(loadingTimeoutId);
      store.setDiffLoading(currentFile, false);
    };
  }, [
    memory,
    selectedFile,
    files,
    loadedDiffs,
    store,
    github,
    owner,
    repo,
    baseRef,
    headRef,
    diffRange,
    pr.base.sha,
    pr.head.sha,
  ]);
}
