import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useSyncExternalStore,
  type ReactNode,
} from "react";
import type {
  PullRequest,
  PullRequestFile,
  ReviewComment,
  PendingReviewComment,
} from "@/api/types";
import {
  MentionSuggestionsProvider,
  type MentionUser,
} from "@/browser/ui/markdown";
import { isTestFile } from "@/browser/lib/test-file";
import { enrichCommentsWithThreads } from "@/browser/lib/review-threads";
import {
  findLastReviewedSha,
  isRangeAvailable,
  selectionToRange,
  type DiffRange,
} from "@/browser/lib/review-range";
import {
  deriveViewed,
  mergeRemoteViewed,
  parseViewedRecords,
  recordView,
  type ViewedRecords,
} from "@/browser/lib/viewed-files";
import {
  cancelSemanticJob,
  fetchCachedSemanticReview,
  fetchSemanticProviders,
  startSemanticAnalysis as apiStartSemanticAnalysis,
  streamSemanticJob,
  type ProviderInfo,
} from "@/browser/lib/semantic-client";
import type {
  SemanticCohort,
  SemanticLayer,
  SemanticRange,
  SemanticReview,
} from "@/semantic/schema";
import { layerFilesInOrder } from "@/semantic/layer-files";
import { hasCheckRestarted } from "@/browser/lib/check-rerun";
import {
  checksRollupState,
  fingerprintMatchesPR,
} from "@/browser/lib/pr-fingerprint";
import {
  cacheKeys,
  type GitHubStore,
  type Review,
  type IssueComment,
  type CheckRun,
  type CombinedStatus,
  type PRCommit,
  type TimelineEvent,
  type ReviewThread,
  type AutoMergeState,
  type UpdateBranchMethod,
  type MergeMethod,
} from "@/browser/contexts/github";

// ============================================================================
// File Sorting (match file tree order)
// ============================================================================

/**
 * Sort files to match the file tree display order:
 * - Files are grouped by directory
 * - At each level, folders come before files
 * - Items are sorted alphabetically within each group
 */
/**
 * Whether the PR's head branch lives in another repo. Branch actions use the
 * base repo, so they must not run for forks: they would hit a same-named
 * branch in the base repo instead.
 */
export function isForkPR(pr: Pick<PullRequest, "head" | "base">): boolean {
  return pr.head.repo?.full_name !== pr.base.repo?.full_name;
}

export function sortFilesLikeTree<T extends { filename: string }>(
  files: T[]
): T[] {
  return [...files].sort((a, b) => {
    const aParts = a.filename.split("/");
    const bParts = b.filename.split("/");

    // Compare path segments
    const minLen = Math.min(aParts.length, bParts.length);

    for (let i = 0; i < minLen; i++) {
      const aIsLast = i === aParts.length - 1;
      const bIsLast = i === bParts.length - 1;

      // If one is a file and other is folder at this level, folder comes first
      if (aIsLast !== bIsLast) {
        return aIsLast ? 1 : -1; // folder (not last) before file (last)
      }

      // Both are same type at this level, compare names
      const cmp = aParts[i].localeCompare(bParts[i]);
      if (cmp !== 0) return cmp;
    }

    // Paths are equal up to minLen, shorter path (folder) comes first
    return aParts.length - bParts.length;
  });
}

// ============================================================================
// Types
// ============================================================================

export interface LocalPendingComment extends PendingReviewComment {
  id: string;
  // GraphQL node ID for the comment (for deletion)
  nodeId?: string;
  // Database ID (for REST API compatibility)
  databaseId?: number;
}

interface LineSegment {
  value: string;
  html: string;
  type: "insert" | "delete" | "normal";
}

export interface DiffLine {
  type: "insert" | "delete" | "normal";
  oldLineNumber?: number;
  newLineNumber?: number;
  content: LineSegment[];
}

export interface DiffHunk {
  type: "hunk";
  oldStart: number;
  newStart: number;
  lines: DiffLine[];
}

export interface DiffSkipBlock {
  type: "skip";
  count: number;
  content: string;
}

export interface ParsedDiff {
  hunks: (DiffHunk | DiffSkipBlock)[];
  /** Default context around each gap, keyed by skip index (the index one
   * past the last skip block is the end-of-file gap). */
  gapContext?: Record<number, ExpandedSkipBlock>;
  /** Total line count of the new file, when known. */
  totalNewLines?: number;
}

export type CommentSide = "LEFT" | "RIGHT";

export interface CommentingOnLine {
  /** File being commented on; defaults to the selected file. */
  path?: string;
  line: number;
  startLine?: number;
  /** GitHub diff side: LEFT for deleted lines, RIGHT for added/context. */
  side: CommentSide;
  /** Reopened from a draft on returning to the file; don't steal focus. */
  restored?: boolean;
}

/** Draft-map key for a new inline comment form. */
export function newCommentDraftKey(
  path: string | null | undefined,
  { line, startLine, side }: Omit<CommentingOnLine, "path">
): string {
  return `new:${path}:${side}:${startLine ?? line}-${line}`;
}

export function toCommentSide(
  side: "old" | "new" | null | undefined
): CommentSide {
  return side === "old" ? "LEFT" : "RIGHT";
}

// ============================================================================
// Store State
// ============================================================================

// Pre-computed navigable item for O(1) navigation lookup
export interface NavigableItem {
  type: "line" | "skip";
  lineNum?: number;
  side?: "old" | "new";
  skipIndex?: number;
  rowIndex: number;
}

export type DiffViewMode = "unified" | "split";

// Checks data structure
export interface ChecksData {
  checkRuns: CheckRun[];
  status: CombinedStatus;
}

// Workflow run awaiting approval
export interface WorkflowRunAwaitingApproval {
  id: number;
  name: string;
  html_url: string;
}

export type { MergeMethod };

export interface ExpandedSkipBlock {
  top: DiffLine[];
  bottom: DiffLine[];
}

interface PRReviewState {
  // Core data
  pr: PullRequest;
  /** Files currently shown - the full PR, or only those in `diffRange`. */
  files: PullRequestFile[];
  /** Every file in the PR, regardless of the active range. */
  allFiles: PullRequestFile[];
  /**
   * "Changes since" narrowing: when set, `files` and every diff cover only
   * commits after `diffRange.startSha` through `diffRange.endSha` (or PR head).
   */
  diffRange: DiffRange | null;
  diffRangeLoading: boolean;
  /** Set when the requested start commit was force-pushed out of the PR. */
  diffRangeError: string | null;
  owner: string;
  repo: string;
  currentUser: string | null;
  // Viewer permissions (from GraphQL) - affects what actions are available
  // ADMIN, MAINTAIN, WRITE can approve/request_changes
  // TRIAGE, READ can only comment
  viewerPermission: string | null;
  viewerCanMergeAsAdmin: boolean;

  // PR data (fetched after initial load)
  reviews: Review[];
  reviewThreads: ReviewThread[];
  timeline: TimelineEvent[];
  conversation: IssueComment[];
  commits: PRCommit[];
  checks: ChecksData | null;
  checksLastUpdated: Date | null;
  workflowRunsAwaitingApproval: WorkflowRunAwaitingApproval[];
  branchDeleted: boolean;

  // Loading states
  loading: boolean;
  loadingChecks: boolean;

  // Merge state
  merging: boolean;
  mergeMethod: MergeMethod;
  mergeError: string | null;
  autoMerge: AutoMergeState | null;
  updatingAutoMerge: boolean;

  // PR action states
  closingPR: boolean;
  reopeningPR: boolean;
  deletingBranch: boolean;
  restoringBranch: boolean;
  convertingToDraft: boolean;
  markingReady: boolean;
  approvingWorkflows: boolean;

  // Diff view mode (unified or split) - global user preference
  diffViewMode: DiffViewMode;
  fileLayoutMode: "single" | "all";

  // File navigation
  selectedFile: string | null;
  selectedFiles: Set<string>;
  showOverview: boolean;
  // Overview scroll target (GitHub-style hash: pullrequestreview-{id}, issuecomment-{id}, etc.)
  overviewScrollTarget: string | null;
  /** Flash the overview target in place without scrolling to it */
  overviewTargetHighlightOnly: boolean;

  // Viewed files (derived from fingerprinted records against allFiles)
  viewedFiles: Set<string>;
  /** Viewed at an older version -> PR head sha it was viewed at */
  changedSinceViewed: Map<string, string | undefined>;
  hideViewed: boolean;
  hideTestFiles: boolean;

  // Diffs
  loadedDiffs: Record<string, ParsedDiff>;
  loadingFiles: Set<string>;
  // Map of "filename:skipIndex" -> lines revealed so far from each edge of
  // the gap (GitHub-style incremental expansion). `top` grows downward from
  // the hunk above; `bottom` grows upward from the hunk below.
  expandedSkipBlocks: Record<string, ExpandedSkipBlock>;
  expandingSkipBlocks: Set<string>;
  // Total line count of each file at the head commit, learned when file
  // content is fetched for gap expansion. Sizes the end-of-file gap.
  fileLineCounts: Record<string, number>;
  /** Files whose entire diff was expanded via the header button. */
  fullyExpandedFiles: Set<string>;
  // Pre-computed navigation arrays per file (Fix 2)
  navigableItems: Record<string, NavigableItem[]>;
  // Pre-computed comment range lookup per file (Fix 3)
  commentRangeLookup: Record<string, Set<number>>;

  // Line selection
  focusedLine: number | null;
  /**
   * When true, the focused line is scrolled to but not visually
   * highlighted (used by change-jump navigation). Any other focus
   * change resets it - see set().
   */
  suppressFocusHighlight: boolean;
  focusedLineSide: "old" | "new" | null; // 'old' for delete lines, 'new' for insert/context
  selectionAnchor: number | null;
  selectionAnchorSide: "old" | "new" | null;
  focusedSkipBlockIndex: number | null; // Index of focused skip block for keyboard navigation
  commentingOnLine: CommentingOnLine | null;
  gotoLineMode: boolean;
  gotoLineInput: string;
  gotoLineSide: "old" | "new"; // Which side to target in goto mode

  // Comments
  comments: ReviewComment[];
  pendingComments: LocalPendingComment[];
  focusedCommentId: number | null;
  editingCommentId: number | null;
  replyingToCommentId: number | null;

  // Pending comment focus/edit (separate from regular comments since IDs are strings)
  focusedPendingCommentId: string | null;
  editingPendingCommentId: string | null;

  // Comment collapse: global default (persisted) + per-thread in-memory overrides.
  // Effective collapsed = override ?? (allCommentsCollapsed || threadIsResolved)
  allCommentsCollapsed: boolean;
  collapsedThreadOverrides: Map<string, boolean>;
  // Hide resolved threads entirely from the diff (persisted).
  hideResolvedComments: boolean;

  // Semantic review (local-agent-powered; hidden when no providers)
  semanticProviders: ProviderInfo[] | null; // null = not yet loaded
  semanticStatus: "idle" | "running" | "done" | "error";
  semanticReview: SemanticReview | null;
  semanticWarnings: string[];
  semanticProgress: string[];
  semanticError: string | null;
  viewMode: "files" | "semantic";
  reviewedLayers: Set<string>; // "cohortId/layerId", persisted per PR
  selectedLayerId: string | null; // "cohortId/layerId"

  // Review
  pendingReviewId: number | null;
  reviewBody: string;
  showReviewPanel: boolean;
  submittingReview: boolean;
  /** Error from the last review submission attempt, shown in the submit dropdown. */
  reviewSubmitError: string | null;
}

// ============================================================================
// External Store
// ============================================================================

type Listener = () => void;
type Selector<T> = (state: PRReviewState) => T;

// Global storage key for diff view mode (user preference, not per-PR)
const DIFF_VIEW_MODE_KEY = "pulldash_diff_view_mode";

function getStoredDiffViewMode(): DiffViewMode {
  try {
    const stored = localStorage.getItem(DIFF_VIEW_MODE_KEY);
    if (stored === "split" || stored === "unified") {
      return stored;
    }
  } catch {}
  return "unified"; // Default to unified view
}

function setStoredDiffViewMode(mode: DiffViewMode): void {
  try {
    localStorage.setItem(DIFF_VIEW_MODE_KEY, mode);
  } catch {}
}

// Global storage key for hiding test files (user preference, not per-PR)
const HIDE_TEST_FILES_KEY = "pulldash_hide_test_files";

function getStoredHideTestFiles(): boolean {
  try {
    return localStorage.getItem(HIDE_TEST_FILES_KEY) === "true";
  } catch {}
  return false;
}

function setStoredHideTestFiles(hide: boolean): void {
  try {
    localStorage.setItem(HIDE_TEST_FILES_KEY, String(hide));
  } catch {}
}

// Global storage key for collapsing all inline comments (user preference)
const COLLAPSE_ALL_COMMENTS_KEY = "pulldash_collapse_all_comments";

function getStoredCollapseAllComments(): boolean {
  try {
    return localStorage.getItem(COLLAPSE_ALL_COMMENTS_KEY) === "true";
  } catch {}
  return false;
}

function setStoredCollapseAllComments(collapsed: boolean): void {
  try {
    localStorage.setItem(COLLAPSE_ALL_COMMENTS_KEY, String(collapsed));
  } catch {}
}

const HIDE_RESOLVED_COMMENTS_KEY = "pulldash_hide_resolved_comments";

function getStoredHideResolvedComments(): boolean {
  try {
    return localStorage.getItem(HIDE_RESOLVED_COMMENTS_KEY) === "true";
  } catch {}
  return false;
}

function setStoredHideResolvedComments(hidden: boolean): void {
  try {
    localStorage.setItem(HIDE_RESOLVED_COMMENTS_KEY, String(hidden));
  } catch {}
}

/**
 * Comments that should appear in the diff. When "hide resolved" is on,
 * comments in resolved threads are dropped entirely (not just collapsed).
 * Returns the same array when nothing is filtered so memoized consumers
 * don't re-render.
 */
export function visibleComments<T extends { is_resolved?: boolean }>(
  comments: T[],
  hideResolved: boolean
): T[] {
  if (!hideResolved) return comments;
  const filtered = comments.filter((c) => !c.is_resolved);
  return filtered.length === comments.length ? comments : filtered;
}

/**
 * Stable key for a comment thread: the review thread id when available,
 * otherwise the id of the first (root) comment in the thread.
 */
export function commentThreadKey(
  comments: { id: number; pull_request_review_thread_id?: string | null }[]
): string {
  const first = comments[0];
  if (!first) return "";
  return first.pull_request_review_thread_id ?? `c${first.id}`;
}

/** Effective collapsed state for a thread given store state. */
export function isThreadCollapsed(
  state: Pick<
    PRReviewState,
    "allCommentsCollapsed" | "collapsedThreadOverrides"
  >,
  key: string,
  isResolved: boolean
): boolean {
  const override = state.collapsedThreadOverrides.get(key);
  if (override !== undefined) return override;
  return state.allCommentsCollapsed || isResolved;
}

/** Whether the head branch has been deleted more times than restored. */
function isBranchDeleted(timeline: TimelineEvent[]): boolean {
  let deleted = 0;
  for (const event of timeline as Array<{ event?: string }>) {
    if (event.event === "head_ref_deleted") deleted++;
    else if (event.event === "head_ref_restored") deleted--;
  }
  return deleted > 0;
}

export class PRReviewStore {
  private state: PRReviewState;
  private listeners = new Set<Listener>();
  private storageKey: string;
  private github: GitHubStore;

  private reviewMemory?: ReturnType<GitHubStore["reviewMemory"]>;
  get memory() {
    const { owner, repo, pr } = this.state;
    return (this.reviewMemory ??= this.github.reviewMemory(
      owner,
      repo,
      pr.number
    ));
  }
  // Track recently approved workflow IDs to filter out stale API responses
  private recentlyApprovedWorkflowIds = new Set<number>();
  // Semantic analysis job tracking (SSE subscription lifecycle)
  private semanticJobId: string | null = null;
  private semanticUnsubscribe: (() => void) | null = null;
  private diffRangeRequestId = 0;
  private viewedRecords: ViewedRecords = {};
  // Viewed changes not yet sent to GitHub (latest per file wins)
  private viewedWrites = new Map<string, boolean>();
  private viewedFlush = Promise.resolve();
  private viewedFlushing = false;
  // Files toggled since the current sync read GitHub's state
  private viewedEdits = new Set<string>();
  private viewedSyncId = 0;

  constructor(
    github: GitHubStore,
    initialState: {
      pr: PullRequest;
      files: PullRequestFile[];
      comments: ReviewComment[];
      owner: string;
      repo: string;
      viewerPermission: string | null;
    }
  ) {
    this.github = github;
    this.storageKey = `pr-${initialState.owner}-${initialState.repo}-${initialState.pr.number}`;

    let pendingComments: LocalPendingComment[] = [];
    let reviewBody = "";
    const diffViewMode = getStoredDiffViewMode();

    try {
      this.viewedRecords = parseViewedRecords(
        localStorage.getItem(`${this.storageKey}-viewed`)
      );
    } catch {}

    // Load pending comments from localStorage
    try {
      const stored = localStorage.getItem(`${this.storageKey}-pending`);
      if (stored) {
        pendingComments = JSON.parse(stored);
      }
    } catch {}

    // Load review body from localStorage
    try {
      const stored = localStorage.getItem(`${this.storageKey}-body`);
      if (stored) {
        reviewBody = stored;
      }
    } catch {}

    // Load reviewed semantic layers from localStorage
    let reviewedLayers = new Set<string>();
    try {
      const stored = localStorage.getItem(`${this.storageKey}-semantic-layers`);
      if (stored) {
        reviewedLayers = new Set(JSON.parse(stored));
      }
    } catch {}

    // Sort files to match file tree order (folders first, then alphabetically)
    const sortedFiles = sortFilesLikeTree(initialState.files);
    const { viewedFiles, changedSinceViewed } = deriveViewed(
      this.viewedRecords,
      sortedFiles
    );

    this.state = {
      ...initialState,
      files: sortedFiles,
      allFiles: sortedFiles,
      diffRange: null,
      diffRangeLoading: false,
      diffRangeError: null,
      viewerCanMergeAsAdmin: false,

      // PR data (loaded separately)
      reviews: [],
      reviewThreads: [],
      timeline: [],
      conversation: [],
      commits: [],
      checks: null,
      checksLastUpdated: null,
      workflowRunsAwaitingApproval: [],
      branchDeleted: false,

      // Loading states
      loading: true,
      loadingChecks: false,

      // Merge state
      merging: false,
      mergeMethod: "squash",
      mergeError: null,
      autoMerge: null,
      updatingAutoMerge: false,

      // PR action states
      closingPR: false,
      reopeningPR: false,
      deletingBranch: false,
      restoringBranch: false,
      convertingToDraft: false,
      markingReady: false,
      approvingWorkflows: false,

      // UI state
      selectedFile: null,
      selectedFiles: new Set(),
      showOverview: true,
      overviewScrollTarget: null,
      overviewTargetHighlightOnly: false,
      viewedFiles,
      changedSinceViewed,
      hideViewed: true,
      hideTestFiles: getStoredHideTestFiles(),
      diffViewMode,
      fileLayoutMode: "single",
      loadedDiffs: {},
      loadingFiles: new Set(),
      expandedSkipBlocks: {},
      expandingSkipBlocks: new Set(),
      fileLineCounts: {},
      fullyExpandedFiles: new Set(),
      navigableItems: {},
      commentRangeLookup: {},
      focusedLine: null,
      suppressFocusHighlight: false,
      focusedLineSide: null,
      selectionAnchor: null,
      selectionAnchorSide: null,
      focusedSkipBlockIndex: null,
      commentingOnLine: null,
      gotoLineMode: false,
      gotoLineInput: "",
      gotoLineSide: "new",
      focusedCommentId: null,
      editingCommentId: null,
      replyingToCommentId: null,
      focusedPendingCommentId: null,
      editingPendingCommentId: null,
      allCommentsCollapsed: getStoredCollapseAllComments(),
      hideResolvedComments: getStoredHideResolvedComments(),
      collapsedThreadOverrides: new Map(),
      semanticProviders: null,
      semanticStatus: "idle",
      semanticReview: null,
      semanticWarnings: [],
      semanticProgress: [],
      semanticError: null,
      viewMode: "files",
      reviewedLayers,
      selectedLayerId: null,
      pendingReviewId: null,
      pendingComments,
      reviewBody,
      showReviewPanel: false,
      submittingReview: false,
      reviewSubmitError: null,
      currentUser: null,
    };
  }

  setCurrentUser = (username: string) => {
    this.set({ currentUser: username });
  };

  setViewerPermission = (permission: string | null) => {
    this.set({ viewerPermission: permission });
  };

  // ---------------------------------------------------------------------------
  // Subscription
  // ---------------------------------------------------------------------------

  subscribe = (listener: Listener): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  getSnapshot = (): PRReviewState => this.state;

  private emit() {
    this.listeners.forEach((l) => l());
  }

  private set(partial: Partial<PRReviewState>) {
    // Any focus movement re-enables the focus highlight unless the
    // caller (change-jump navigation) explicitly suppresses it.
    if ("focusedLine" in partial && !("suppressFocusHighlight" in partial)) {
      partial = { ...partial, suppressFocusHighlight: false };
    }
    this.state = { ...this.state, ...partial };
    this.emit();
  }

  // ---------------------------------------------------------------------------
  // File Navigation Actions
  // ---------------------------------------------------------------------------

  selectOverview = (
    scrollTarget?: string,
    { highlightOnly = false }: { highlightOnly?: boolean } = {}
  ) => {
    // If already on overview and just updating scroll target
    if (this.state.showOverview && scrollTarget) {
      this.set({
        overviewScrollTarget: scrollTarget,
        overviewTargetHighlightOnly: highlightOnly,
      });
      return;
    }
    if (this.state.showOverview && !scrollTarget) return;
    this.parkCommenting();
    this.set({
      showOverview: true,
      overviewScrollTarget: scrollTarget ?? null,
      overviewTargetHighlightOnly: highlightOnly,
      selectedFile: null,
      selectedFiles: new Set(),
      focusedLine: null,
      focusedLineSide: null,
      selectionAnchor: null,
      selectionAnchorSide: null,
      commentingOnLine: null,
      gotoLineMode: false,
      gotoLineInput: "",
      focusedCommentId: null,
      editingCommentId: null,
      replyingToCommentId: null,
      focusedPendingCommentId: null,
      editingPendingCommentId: null,
    });
  };

  clearOverviewScrollTarget = () => {
    if (this.state.overviewScrollTarget) {
      this.set({ overviewScrollTarget: null });
    }
  };

  selectFile = (filename: string) => {
    // In semantic mode any path that lands on a file (tree click, file-header
    // arrows, j/k, hash navigation) must keep the semantic UI pointed at a
    // layer that actually covers the file. When the current layer already
    // covers it - notably the layer -> file jump in selectSemanticLayer -
    // this resolves to the existing selection, so no loop or clobbering.
    const layerKey = this.semanticLayerKeyForFile(filename);
    if (this.state.selectedFile === filename && !this.state.showOverview) {
      if (layerKey && layerKey !== this.state.selectedLayerId) {
        this.set({ selectedLayerId: layerKey });
      }
      return;
    }
    // Track for shift+click range selection
    this.lastSelectedFile = filename;
    this.parkCommenting();
    this.set({
      selectedFile: filename,
      ...(layerKey ? { selectedLayerId: layerKey } : {}),
      selectedFiles: new Set(),
      showOverview: false,
      // Reset line selection when changing files
      focusedLine: null,
      focusedLineSide: null,
      selectionAnchor: null,
      selectionAnchorSide: null,
      commentingOnLine: this.unparkCommenting(filename),
      gotoLineMode: false,
      gotoLineInput: "",
      focusedCommentId: null,
      editingCommentId: null,
      replyingToCommentId: null,
      focusedPendingCommentId: null,
      editingPendingCommentId: null,
    });
  };

  setFileLayoutMode = (mode: "single" | "all") => {
    this.set({
      fileLayoutMode: mode,
      showOverview: mode === "all" ? false : this.state.showOverview,
      selectedFile:
        mode === "all" && !this.state.selectedFile
          ? (this.state.files[0]?.filename ?? null)
          : this.state.selectedFile,
    });
  };

  toggleFileSelection = (filename: string, isShiftClick: boolean) => {
    const { files, selectedFiles } = this.state;

    if (isShiftClick && this.lastSelectedFile) {
      const allFilenames = files.map((f) => f.filename);
      const lastIdx = allFilenames.indexOf(this.lastSelectedFile);
      const currentIdx = allFilenames.indexOf(filename);

      if (lastIdx !== -1 && currentIdx !== -1) {
        const start = Math.min(lastIdx, currentIdx);
        const end = Math.max(lastIdx, currentIdx);
        const rangeFiles = allFilenames.slice(start, end + 1);
        const next = new Set(selectedFiles);
        for (const f of rangeFiles) next.add(f);
        this.set({ selectedFiles: next });
      }
    } else {
      const next = new Set(selectedFiles);
      if (next.has(filename)) {
        next.delete(filename);
      } else {
        next.add(filename);
      }
      this.lastSelectedFile = filename;
      this.set({ selectedFiles: next });
    }
  };

  private lastSelectedFile: string | null = null;

  navigateToFile = (direction: "next" | "prev") => {
    const { files, selectedFile } = this.state;
    const currentIdx = selectedFile
      ? files.findIndex((f) => f.filename === selectedFile)
      : -1;

    const newIdx =
      direction === "next"
        ? Math.min(currentIdx + 1, files.length - 1)
        : Math.max(currentIdx - 1, 0);

    if (newIdx !== currentIdx && files[newIdx]) {
      this.selectFile(files[newIdx].filename);
    }
  };

  // Whether a file is hidden from the tree and skipped during navigation.
  private isFileHidden = (filename: string): boolean =>
    this.state.hideTestFiles && isTestFile(filename);

  navigateToNextUnviewedFile = () => {
    const { files, selectedFile, viewedFiles } = this.state;
    const currentIdx = selectedFile
      ? files.findIndex((f) => f.filename === selectedFile)
      : -1;

    // Search forward then wrap
    for (let i = 0; i < files.length; i++) {
      const idx = (currentIdx + 1 + i) % files.length;
      if (this.isFileHidden(files[idx].filename)) continue;
      if (!viewedFiles.has(files[idx].filename)) {
        this.selectFile(files[idx].filename);
        return;
      }
    }
  };

  navigateToPrevUnviewedFile = () => {
    const { files, selectedFile, viewedFiles } = this.state;
    const currentIdx = selectedFile
      ? files.findIndex((f) => f.filename === selectedFile)
      : files.length;

    // Search backward then wrap
    for (let i = 0; i < files.length; i++) {
      const idx = (currentIdx - 1 - i + files.length) % files.length;
      if (this.isFileHidden(files[idx].filename)) continue;
      if (!viewedFiles.has(files[idx].filename)) {
        this.selectFile(files[idx].filename);
        return;
      }
    }
  };

  clearFileSelection = () => {
    this.set({ selectedFiles: new Set() });
  };

  // ---------------------------------------------------------------------------
  // Viewed Files Actions
  // ---------------------------------------------------------------------------

  /**
   * Mark files viewed (fingerprinting the PR's full-diff version, even while
   * a narrowed range is showing) or unviewed, then persist and re-derive.
   * Shown immediately; GitHub is updated in the background.
   */
  private setViewed(
    filenames: string[],
    viewed: boolean,
    extra?: Partial<PRReviewState>
  ) {
    const records = { ...this.viewedRecords };
    const byName = viewed
      ? new Map(this.state.allFiles.map((f) => [f.filename, f]))
      : null;
    for (const filename of filenames) {
      if (byName) {
        records[filename] = recordView(
          byName.get(filename),
          this.state.pr.head.sha
        );
      } else {
        delete records[filename];
      }
    }
    this.saveViewedRecords(records);
    this.set({ ...deriveViewed(records, this.state.allFiles), ...extra });
    for (const filename of filenames) this.viewedEdits.add(filename);
    this.queueViewedWrites(filenames, viewed);
  }

  private saveViewedRecords(records: ViewedRecords) {
    this.viewedRecords = records;
    try {
      localStorage.setItem(
        `${this.storageKey}-viewed`,
        JSON.stringify(records)
      );
    } catch {}
  }

  private queueViewedWrites(filenames: string[], viewed: boolean) {
    // GitHub rejects paths outside the PR's full diff.
    const known = new Set(this.state.allFiles.map((f) => f.filename));
    for (const filename of filenames) {
      if (known.has(filename)) this.viewedWrites.set(filename, viewed);
    }
    if (!this.viewedFlushing) this.viewedFlush = this.flushViewedWrites();
  }

  /** One request at a time, so quick toggles land in order. */
  private async flushViewedWrites() {
    this.viewedFlushing = true;
    while (this.viewedWrites.size > 0) {
      const batch = [...this.viewedWrites].slice(0, 50);
      for (const [filename] of batch) this.viewedWrites.delete(filename);
      try {
        await this.github.setFilesViewed(this.state.pr.node_id, batch);
      } catch (error) {
        // Marks stay unsynced, so the next syncViewed sends them again.
        console.error("Failed to save viewed files to GitHub:", error);
        continue;
      }
      const records = { ...this.viewedRecords };
      for (const [filename, viewed] of batch) {
        if (viewed && records[filename] && !this.viewedWrites.has(filename)) {
          records[filename] = { ...records[filename], synced: true };
        }
      }
      this.saveViewedRecords(records);
    }
    // Cleared in the same tick as the loop's last check, so a write queued
    // right after it starts a new flush instead of being stranded.
    this.viewedFlushing = false;
  }

  /** Load viewed state from GitHub and send it any marks it's missing. */
  syncViewed = async (): Promise<void> => {
    const syncId = ++this.viewedSyncId;
    const { owner, repo, pr } = this.state;
    try {
      await this.viewedFlush;
      if (syncId !== this.viewedSyncId) return;
      this.viewedEdits.clear();
      const remote = await this.github.getViewedStates(owner, repo, pr.number);
      if (syncId !== this.viewedSyncId) return;
      // State for a commit we aren't showing; a newer head syncs again.
      if (remote.headSha !== this.state.pr.head.sha) return;

      const { allFiles } = this.state;
      const { records, toPush } = mergeRemoteViewed(
        this.viewedRecords,
        remote.states,
        allFiles,
        remote.headSha,
        this.viewedEdits
      );
      this.saveViewedRecords(records);
      this.set(deriveViewed(records, allFiles));
      this.queueViewedWrites(toPush, true);
    } catch (error) {
      console.error("Failed to load viewed files from GitHub:", error);
    }
  };

  private persistPendingComments(pendingComments: LocalPendingComment[]) {
    try {
      localStorage.setItem(
        `${this.storageKey}-pending`,
        JSON.stringify(pendingComments)
      );
    } catch {}
  }

  private persistReviewBody(body: string) {
    try {
      if (body) {
        localStorage.setItem(`${this.storageKey}-body`, body);
      } else {
        localStorage.removeItem(`${this.storageKey}-body`);
      }
    } catch {}
  }

  private clearPendingState() {
    try {
      localStorage.removeItem(`${this.storageKey}-pending`);
      localStorage.removeItem(`${this.storageKey}-body`);
    } catch {}
  }

  toggleViewed = (filename: string) => {
    const wasViewed = this.state.viewedFiles.has(filename);
    this.setViewed([filename], !wasViewed);

    // When marking a file as viewed, skip ahead to the next unviewed file
    if (
      !wasViewed &&
      filename === this.state.selectedFile &&
      this.state.fileLayoutMode === "single"
    ) {
      this.navigateToNextUnviewedFile();
    }
  };

  toggleViewedMultiple = (filenames: string[]) => {
    const { viewedFiles } = this.state;
    const allViewed = filenames.every((f) => viewedFiles.has(f));
    this.setViewed(filenames, !allViewed, { selectedFiles: new Set() });
  };

  markFolderViewed = (
    _folderPath: string,
    filenames: string[],
    markAsViewed: boolean
  ) => {
    this.setViewed(filenames, markAsViewed);
  };

  toggleHideViewed = () => {
    this.set({ hideViewed: !this.state.hideViewed });
  };

  toggleHideTestFiles = () => {
    const hideTestFiles = !this.state.hideTestFiles;
    setStoredHideTestFiles(hideTestFiles);
    // If the currently selected file just became hidden, deselect it so the
    // reviewer isn't left on a file that no longer exists in the tree.
    const { selectedFile } = this.state;
    this.set({ hideTestFiles });
    if (hideTestFiles && selectedFile && isTestFile(selectedFile)) {
      this.selectOverview();
    }
  };

  // ---------------------------------------------------------------------------
  // Comment Collapse Actions
  // ---------------------------------------------------------------------------

  /** Collapse or expand every comment thread at once, dropping per-thread overrides. */
  setAllCommentsCollapsed = (collapsed: boolean) => {
    setStoredCollapseAllComments(collapsed);
    this.set({
      allCommentsCollapsed: collapsed,
      collapsedThreadOverrides: new Map(),
    });
  };

  toggleAllCommentsCollapsed = () => {
    this.setAllCommentsCollapsed(!this.state.allCommentsCollapsed);
  };

  /** Hide or show resolved threads in the diff. Drops focus if it was on a hidden comment. */
  setHideResolvedComments = (hidden: boolean) => {
    setStoredHideResolvedComments(hidden);
    const { focusedCommentId, comments } = this.state;
    const focused = focusedCommentId
      ? comments.find((c) => c.id === focusedCommentId)
      : undefined;
    this.set({
      hideResolvedComments: hidden,
      focusedCommentId:
        hidden && focused?.is_resolved ? null : focusedCommentId,
    });
  };

  toggleHideResolvedComments = () => {
    this.setHideResolvedComments(!this.state.hideResolvedComments);
  };

  /** Toggle a single thread, recording an override when it differs from the default. */
  setThreadCollapsed = (
    key: string,
    collapsed: boolean,
    isResolved = false
  ) => {
    const next = new Map(this.state.collapsedThreadOverrides);
    const defaultCollapsed = this.state.allCommentsCollapsed || isResolved;
    if (collapsed === defaultCollapsed) {
      if (!next.has(key)) return;
      next.delete(key);
    } else {
      if (next.get(key) === collapsed) return;
      next.set(key, collapsed);
    }
    this.set({ collapsedThreadOverrides: next });
  };

  toggleThreadCollapsed = (key: string, isResolved = false) => {
    this.setThreadCollapsed(
      key,
      !isThreadCollapsed(this.state, key, isResolved),
      isResolved
    );
  };

  isThreadCollapsed = (key: string, isResolved = false) =>
    isThreadCollapsed(this.state, key, isResolved);

  // ---------------------------------------------------------------------------
  // Diff View Mode Actions
  // ---------------------------------------------------------------------------

  setDiffViewMode = (mode: DiffViewMode) => {
    if (this.state.diffViewMode === mode) return;
    setStoredDiffViewMode(mode);
    this.set({ diffViewMode: mode });
  };

  toggleDiffViewMode = () => {
    const newMode = this.state.diffViewMode === "unified" ? "split" : "unified";
    this.setDiffViewMode(newMode);
  };

  // ---------------------------------------------------------------------------
  // Semantic Review Actions
  // ---------------------------------------------------------------------------

  /**
   * Load available providers and any cached review for this PR's head SHA.
   * Called once on mount; no-op on repeat calls. When no providers exist
   * (hosted deployment, no local agents) the UI hides the feature.
   */
  initSemanticReview = async () => {
    if (this.state.semanticProviders !== null) return;
    const { owner, repo, pr } = this.state;
    const [providers, cached] = await Promise.all([
      fetchSemanticProviders(),
      fetchCachedSemanticReview(owner, repo, pr.number, pr.head.sha),
    ]);
    this.set({
      semanticProviders: providers,
      ...(cached
        ? { semanticReview: cached, semanticStatus: "done" as const }
        : {}),
    });
  };

  startSemanticAnalysis = async (providerId: string) => {
    if (this.state.semanticStatus === "running") return;
    const { owner, repo, pr, files } = this.state;
    this.set({
      semanticStatus: "running",
      semanticProgress: [],
      semanticError: null,
    });

    try {
      const jobId = await apiStartSemanticAnalysis(providerId, {
        owner,
        repo,
        number: pr.number,
        headSha: pr.head.sha,
        title: pr.title,
        body: pr.body ?? "",
        files: files.map((f) => ({
          filename: f.filename,
          status: f.status,
          additions: f.additions,
          deletions: f.deletions,
          patch: f.patch,
        })),
      });
      this.semanticJobId = jobId;
      this.semanticUnsubscribe = streamSemanticJob(jobId, {
        onProgress: (message) => {
          this.set({
            semanticProgress: [...this.state.semanticProgress, message],
          });
        },
        onDone: ({ review, warnings }) => {
          this.semanticJobId = null;
          this.semanticUnsubscribe = null;
          this.set({
            semanticStatus: "done",
            semanticReview: review,
            semanticWarnings: warnings ?? [],
          });
        },
        onError: (error) => {
          this.semanticJobId = null;
          this.semanticUnsubscribe = null;
          this.set({ semanticStatus: "error", semanticError: error });
        },
      });
    } catch (err) {
      this.set({
        semanticStatus: "error",
        semanticError: (err as Error).message,
      });
    }
  };

  cancelSemanticAnalysis = () => {
    const jobId = this.semanticJobId;
    this.semanticUnsubscribe?.();
    this.semanticUnsubscribe = null;
    this.semanticJobId = null;
    if (jobId) void cancelSemanticJob(jobId);
    // Keep any previous review; just stop the in-flight run.
    this.set({
      semanticStatus: this.state.semanticReview ? "done" : "idle",
      semanticProgress: [],
    });
  };

  /** Tear down any live SSE subscription (called when the PR page unmounts). */
  disposeSemantic = () => {
    this.semanticUnsubscribe?.();
    this.semanticUnsubscribe = null;
    this.semanticJobId = null;
  };

  // ---------------------------------------------------------------------------
  // Diff Range ("changes since your last review")
  // ---------------------------------------------------------------------------

  /** Commit the viewer's latest submitted review was made against, if any. */
  lastReviewedSha = (): string | null =>
    findLastReviewedSha(this.state.reviews, this.state.currentUser);

  /**
   * Narrow the diff to commits after `startSha`. Passing null restores the
   * full PR. Files outside the range disappear from the tree; the selected
   * file falls back to the first in-range file when it drops out.
   */
  setDiffRange = async (
    range: DiffRange | null,
    fetchFiles?: (
      startSha: string,
      headSha: string
    ) => Promise<PullRequestFile[] | null>
  ): Promise<void> => {
    const { pr, owner, repo, commits } = this.state;
    const requestId = ++this.diffRangeRequestId;

    if (!range) {
      if (
        !this.state.diffRange &&
        !this.state.diffRangeError &&
        !this.state.diffRangeLoading
      )
        return;
      this.applyFiles(this.state.allFiles, null);
      this.set({ diffRangeError: null, diffRangeLoading: false });
      return;
    }

    if (
      this.state.diffRange?.startSha === range.startSha &&
      this.state.diffRange?.endSha === range.endSha
    ) {
      if (this.state.diffRangeLoading)
        this.set({ diffRangeLoading: false, diffRangeError: null });
      return;
    }

    const endSha = range.endSha ?? pr.head.sha;
    if (!isRangeAvailable(commits, range.startSha, endSha)) {
      this.set({
        diffRangeError:
          "Those commits are no longer in order on this pull request (the branch may have been force-pushed).",
        diffRangeLoading: false,
      });
      return;
    }

    this.set({ diffRangeLoading: true, diffRangeError: null });
    const load =
      fetchFiles ??
      ((start: string, head: string) =>
        this.github.getCompareFiles(
          this.memory,
          owner,
          repo,
          start,
          head,
          pr.base.sha
        ));

    let files: PullRequestFile[] | null;
    try {
      files = await load(range.startSha, endSha);
    } catch (error) {
      console.error("Failed to load changes since commit:", error);
      files = null;
    }

    // A newer range request (or a reset) won the race; drop this result.
    if (requestId !== this.diffRangeRequestId) return;

    if (!files) {
      this.set({
        diffRangeLoading: false,
        diffRangeError: "Couldn't load the changes since that commit.",
      });
      return;
    }

    this.applyFiles(sortFilesLikeTree(files), range);
    this.set({ diffRangeLoading: false });
  };

  /** Narrow to everything pushed after the viewer's last submitted review. */
  showChangesSinceLastReview = (): Promise<void> => {
    const sha = this.lastReviewedSha();
    if (!sha) return Promise.resolve();
    return this.setDiffRange({ startSha: sha, source: "review" });
  };

  clearDiffRange = () => this.setDiffRange(null);

  /** Head sha a file was viewed at, if it changed since and that's showable. */
  changedSinceViewedSha = (filename: string): string | null => {
    const { changedSinceViewed, commits, pr } = this.state;
    const sha = changedSinceViewed.get(filename);
    return sha && isRangeAvailable(commits, sha, pr.head.sha) ? sha : null;
  };

  /** Narrow to everything pushed since `filename` was viewed and open it. */
  showChangesSinceViewed = async (
    filename: string,
    fetchFiles?: Parameters<PRReviewStore["setDiffRange"]>[1]
  ): Promise<void> => {
    const sha = this.changedSinceViewedSha(filename);
    if (!sha) return;
    await this.setDiffRange({ startSha: sha, source: "manual" }, fetchFiles);
    const { diffRangeError, files } = this.state;
    if (!diffRangeError && files.some((f) => f.filename === filename)) {
      this.selectFile(filename);
    }
  };

  /** The range showing just `sha`; undefined when it can't be shown here. */
  private commitRange(sha: string) {
    const { commits } = this.state;
    const index = commits.findIndex((c) => c.sha === sha);
    return index === -1 ? undefined : selectionToRange(commits, index, index);
  }

  /** Whether showCommit can display `sha` (it's in the PR, parent known). */
  canShowCommit = (sha: string): boolean => this.commitRange(sha) !== undefined;

  /** Show a single commit's changes and leave the overview for its first file. */
  showCommit = async (
    sha: string,
    fetchFiles?: Parameters<PRReviewStore["setDiffRange"]>[1]
  ): Promise<void> => {
    const range = this.commitRange(sha);
    if (range === undefined) return;
    await this.setDiffRange(
      range && { ...range, source: "manual" },
      fetchFiles
    );
    const { diffRangeError, files, showOverview } = this.state;
    if (!diffRangeError && showOverview && files.length > 0) {
      this.selectFile(files[0].filename);
    }
  };

  /**
   * Swap the visible file set. Parsed diffs are keyed by filename, so they
   * must be dropped: the same file has a different patch in a different range.
   */
  private applyFiles(files: PullRequestFile[], range: DiffRange | null) {
    const { selectedFile, showOverview } = this.state;
    const stillVisible =
      selectedFile !== null && files.some((f) => f.filename === selectedFile);
    // The semantic tree references files outside a narrowed range.
    const viewMode = range ? "files" : this.state.viewMode;
    this.set({
      files,
      diffRange: range,
      viewMode,
      loadedDiffs: {},
      loadingFiles: new Set(),
      expandedSkipBlocks: {},
      expandingSkipBlocks: new Set(),
      fullyExpandedFiles: new Set(),
      navigableItems: {},
      commentRangeLookup: {},
      selectedFiles: new Set(),
    });
    if (!showOverview && !stillVisible) {
      if (files.length > 0) this.selectFile(files[0].filename);
      else this.selectOverview();
    }
  }

  /**
   * Take a newer copy of the PR's files (revalidated from GitHub, or with
   * omitted patches rebuilt). Unlike applyFiles, only files whose change
   * differs lose their parsed diff and expansion state.
   */
  replaceFiles = (files: PullRequestFile[]) => {
    const sorted = sortFilesLikeTree(files);
    const before = new Map(this.state.allFiles.map((f) => [f.filename, f]));
    const after = new Set(sorted.map((f) => f.filename));
    const changed = new Set<string>();
    for (const file of sorted) {
      const prev = before.get(file.filename);
      if (!prev || prev.sha !== file.sha || prev.patch !== file.patch) {
        changed.add(file.filename);
      }
    }
    for (const filename of before.keys()) {
      if (!after.has(filename)) changed.add(filename);
    }
    if (changed.size === 0) return;

    // A push may have changed files the viewer already viewed.
    const viewed = deriveViewed(this.viewedRecords, sorted);

    // A narrowed range shows its own file set; keep it until it's cleared.
    if (this.state.diffRange) {
      this.set({ allFiles: sorted, ...viewed });
      return;
    }

    const keep = <T,>(record: Record<string, T>) =>
      Object.fromEntries(
        Object.entries(record).filter(([filename]) => !changed.has(filename))
      );
    const expandedSkipBlocks = Object.fromEntries(
      Object.entries(this.state.expandedSkipBlocks).filter(
        ([key]) => !changed.has(key.slice(0, key.lastIndexOf(":")))
      )
    );
    this.set({
      ...viewed,
      files: sorted,
      allFiles: sorted,
      loadedDiffs: keep(this.state.loadedDiffs),
      navigableItems: keep(this.state.navigableItems),
      fileLineCounts: keep(this.state.fileLineCounts),
      expandedSkipBlocks,
      fullyExpandedFiles: new Set(
        [...this.state.fullyExpandedFiles].filter((f) => !changed.has(f))
      ),
    });

    const { selectedFile, showOverview } = this.state;
    if (!showOverview && selectedFile !== null && !after.has(selectedFile)) {
      if (sorted.length > 0) this.selectFile(sorted[0].filename);
      else this.selectOverview();
    }
  };

  setViewMode = (mode: "files" | "semantic") => {
    if (this.state.viewMode === mode) return;
    if (mode === "semantic" && !this.state.semanticReview) return;
    // The semantic tree spans the whole PR; it can't be narrowed to a range.
    if (mode === "semantic" && this.state.diffRange) return;
    this.set({ viewMode: mode });
    // Entering semantic mode with no selection: open the first layer.
    if (mode === "semantic" && !this.state.selectedLayerId) {
      const keys = this.semanticLayerKeys();
      if (keys.length > 0) this.selectSemanticLayer(keys[0]);
    }
  };

  /** Ordered "cohortId/layerId" keys across the whole review. */
  private semanticLayerKeys(): string[] {
    const review = this.state.semanticReview;
    if (!review) return [];
    return review.cohorts.flatMap((c) =>
      c.layers.map((l) => `${c.id}/${l.id}`)
    );
  }

  getSemanticLayer = (
    layerKey: string
  ): { cohort: SemanticCohort; layer: SemanticLayer } | null => {
    const review = this.state.semanticReview;
    if (!review) return null;
    const slash = layerKey.indexOf("/");
    const cohort = review.cohorts.find(
      (c) => c.id === layerKey.slice(0, slash)
    );
    const layer = cohort?.layers.find(
      (l) => l.id === layerKey.slice(slash + 1)
    );
    return cohort && layer ? { cohort, layer } : null;
  };

  /**
   * First layer (in cohort/layer order) whose ranges touch `filename`, or the
   * currently selected layer when it already covers the file. Returns null
   * outside semantic mode or when no layer covers the file, meaning "leave the
   * current layer selection alone".
   */
  private semanticLayerKeyForFile = (filename: string): string | null => {
    if (this.state.viewMode !== "semantic") return null;
    const review = this.state.semanticReview;
    if (!review) return null;
    let first: string | null = null;
    for (const cohort of review.cohorts) {
      for (const layer of cohort.layers) {
        if (!layer.ranges.some((r) => r.file === filename)) continue;
        const key = `${cohort.id}/${layer.id}`;
        if (key === this.state.selectedLayerId) return key;
        first ??= key;
      }
    }
    return first;
  };

  selectSemanticLayer = (layerKey: string) => {
    const found = this.getSemanticLayer(layerKey);
    if (!found) return;
    this.set({ selectedLayerId: layerKey });
    const range = found.layer.ranges[0];
    if (range) this.jumpToSemanticRange(range, layerKey);
  };

  /**
   * Open the range's file and focus its first line (diff auto-scrolls). When
   * `layerKey` is given, that layer becomes the selected one first, so a file
   * covered by several layers stays attributed to the layer the user clicked
   * (selectFile keeps the current layer whenever it covers the file).
   */
  jumpToSemanticRange = (range: SemanticRange, layerKey?: string) => {
    if (!this.state.files.some((f) => f.filename === range.file)) return;
    if (
      layerKey &&
      layerKey !== this.state.selectedLayerId &&
      this.getSemanticLayer(layerKey)
    ) {
      this.set({ selectedLayerId: layerKey });
    }
    this.selectFile(range.file);
    this.set({
      focusedLine: range.startLine,
      focusedLineSide: range.side === "old" ? "old" : "new",
    });
  };

  /** Open a PR file at a new-side line. False when the PR doesn't touch it. */
  jumpToFileLine = (file: string, line: number) => {
    if (!this.state.files.some((f) => f.filename === file)) return false;
    this.selectFile(file);
    this.set({ focusedLine: line, focusedLineSide: "new" });
    return true;
  };

  /**
   * Prev/next file in semantic mode: step through the current layer's
   * files in range order, then overflow into the adjacent layer.
   */
  navigateSemanticFile = (direction: "next" | "prev") => {
    const { selectedLayerId, selectedFile, files } = this.state;
    const found = selectedLayerId
      ? this.getSemanticLayer(selectedLayerId)
      : null;
    if (!found) {
      this.navigateSemanticLayer(direction);
      return;
    }

    const entries = layerFilesInOrder(
      found.layer,
      new Set(files.map((f) => f.filename))
    );
    const idx = selectedFile
      ? entries.findIndex((e) => e.file === selectedFile)
      : -1;
    const targetIdx =
      direction === "next" ? (idx === -1 ? 0 : idx + 1) : idx - 1;

    if (idx !== -1 || direction === "next") {
      const target = entries[targetIdx];
      if (target) {
        this.jumpToSemanticRange(target.ranges[0], selectedLayerId!);
        return;
      }
    }
    // Past either end of the layer's files - move to the adjacent layer
    this.navigateSemanticLayer(direction);
  };

  /** j/k in semantic mode: move between layers (wraps around). */
  navigateSemanticLayer = (direction: "next" | "prev") => {
    const keys = this.semanticLayerKeys();
    if (keys.length === 0) return;
    const idx = this.state.selectedLayerId
      ? keys.indexOf(this.state.selectedLayerId)
      : -1;
    const next =
      idx === -1
        ? direction === "next"
          ? 0
          : keys.length - 1
        : (idx + (direction === "next" ? 1 : -1) + keys.length) % keys.length;
    this.selectSemanticLayer(keys[next]);
  };

  toggleLayerReviewed = (layerKey: string) => {
    const next = new Set(this.state.reviewedLayers);
    if (next.has(layerKey)) {
      next.delete(layerKey);
    } else {
      next.add(layerKey);
    }
    try {
      localStorage.setItem(
        `${this.storageKey}-semantic-layers`,
        JSON.stringify([...next])
      );
    } catch {}
    this.set({ reviewedLayers: next });
    this.syncViewedFromLayers(next);
  };

  /**
   * A file whose every range sits inside reviewed layers is marked viewed in
   * the normal file view. One-way: un-reviewing a layer never un-views a file.
   */
  private syncViewedFromLayers(reviewedLayers: Set<string>) {
    const review = this.state.semanticReview;
    if (!review) return;
    const layersByFile = new Map<string, Set<string>>();
    for (const cohort of review.cohorts) {
      for (const layer of cohort.layers) {
        const key = `${cohort.id}/${layer.id}`;
        for (const range of layer.ranges) {
          let set = layersByFile.get(range.file);
          if (!set) {
            set = new Set();
            layersByFile.set(range.file, set);
          }
          set.add(key);
        }
      }
    }
    const viewed = this.state.viewedFiles;
    const toMark: string[] = [];
    for (const [file, keys] of layersByFile) {
      if (viewed.has(file)) continue;
      let all = true;
      for (const key of keys) {
        if (!reviewedLayers.has(key)) {
          all = false;
          break;
        }
      }
      if (all) toMark.push(file);
    }
    if (toMark.length > 0) this.setViewed(toMark, true);
  }

  // ---------------------------------------------------------------------------
  // Diff Loading Actions
  // ---------------------------------------------------------------------------

  setDiffLoading = (filename: string, loading: boolean) => {
    const next = new Set(this.state.loadingFiles);
    if (loading) {
      next.add(filename);
    } else {
      next.delete(filename);
    }
    this.set({ loadingFiles: next });
  };

  setLoadedDiff = (filename: string, diff: ParsedDiff) => {
    // Pre-compute navigable items for O(1) navigation (Fix 2)
    const navigableItems: NavigableItem[] = [];
    let rowIndex = 0;
    let skipIndex = 0;

    for (const hunk of diff.hunks) {
      if (hunk.type === "skip") {
        navigableItems.push({
          type: "skip",
          skipIndex: skipIndex++,
          rowIndex: rowIndex++,
        });
      } else if (hunk.type === "hunk") {
        for (const line of hunk.lines) {
          if (line.type === "delete" && line.oldLineNumber) {
            navigableItems.push({
              type: "line",
              lineNum: line.oldLineNumber,
              side: "old",
              rowIndex: rowIndex++,
            });
          } else if (line.newLineNumber) {
            navigableItems.push({
              type: "line",
              lineNum: line.newLineNumber,
              side: "new",
              rowIndex: rowIndex++,
            });
          }
        }
      }
    }

    // Seed the default context revealed around each gap, and the file's
    // real length (sizes the end-of-file gap). Never overwrite lines the
    // user has already expanded further.
    let expandedSkipBlocks = this.state.expandedSkipBlocks;
    if (diff.gapContext) {
      for (const [idx, segments] of Object.entries(diff.gapContext)) {
        const key = this.getSkipBlockKey(filename, Number(idx));
        if (!expandedSkipBlocks[key]) {
          if (expandedSkipBlocks === this.state.expandedSkipBlocks) {
            expandedSkipBlocks = { ...expandedSkipBlocks };
          }
          expandedSkipBlocks[key] = segments;
        }
      }
    }
    const fileLineCounts =
      diff.totalNewLines !== undefined &&
      this.state.fileLineCounts[filename] !== diff.totalNewLines
        ? { ...this.state.fileLineCounts, [filename]: diff.totalNewLines }
        : this.state.fileLineCounts;

    this.set({
      loadedDiffs: { ...this.state.loadedDiffs, [filename]: diff },
      navigableItems: {
        ...this.state.navigableItems,
        [filename]: navigableItems,
      },
      expandedSkipBlocks,
      fileLineCounts,
    });
  };

  // ---------------------------------------------------------------------------
  // Skip Block Expansion Actions
  // ---------------------------------------------------------------------------

  getSkipBlockKey = (filename: string, skipIndex: number): string => {
    return `${filename}:${skipIndex}`;
  };

  setFileLineCount = (filename: string, count: number) => {
    if (this.state.fileLineCounts[filename] === count) return;
    this.set({
      fileLineCounts: { ...this.state.fileLineCounts, [filename]: count },
    });
  };

  setSkipBlockExpanding = (key: string, expanding: boolean) => {
    const next = new Set(this.state.expandingSkipBlocks);
    if (expanding) {
      next.add(key);
    } else {
      next.delete(key);
    }
    this.set({ expandingSkipBlocks: next });
  };

  /** Reveal more of a skip block from one edge of the remaining gap. */
  appendExpandedSkipBlock = (
    key: string,
    edge: "top" | "bottom",
    lines: DiffLine[]
  ) => {
    const prev = this.state.expandedSkipBlocks[key] ?? { top: [], bottom: [] };
    const next: ExpandedSkipBlock =
      edge === "top"
        ? { top: [...prev.top, ...lines], bottom: prev.bottom }
        : { top: prev.top, bottom: [...lines, ...prev.bottom] };
    this.set({
      expandedSkipBlocks: { ...this.state.expandedSkipBlocks, [key]: next },
    });
  };

  isSkipBlockExpanded = (filename: string, skipIndex: number): boolean => {
    const key = this.getSkipBlockKey(filename, skipIndex);
    return key in this.state.expandedSkipBlocks;
  };

  isSkipBlockExpanding = (filename: string, skipIndex: number): boolean => {
    const key = this.getSkipBlockKey(filename, skipIndex);
    return this.state.expandingSkipBlocks.has(key);
  };

  /** Mark a file as fully expanded (header expand-all button). */
  setFileFullyExpanded = (filename: string) => {
    if (this.state.fullyExpandedFiles.has(filename)) return;
    const next = new Set(this.state.fullyExpandedFiles);
    next.add(filename);
    this.set({ fullyExpandedFiles: next });
  };

  /**
   * Collapse a file's expanded gaps back to the default state: only the
   * seeded context around each change remains visible.
   */
  collapseFileSkipBlocks = (filename: string) => {
    const prefix = `${filename}:`;
    const expandedSkipBlocks: Record<string, ExpandedSkipBlock> = {};
    for (const [key, value] of Object.entries(this.state.expandedSkipBlocks)) {
      if (!key.startsWith(prefix)) expandedSkipBlocks[key] = value;
    }
    const gapContext = this.state.loadedDiffs[filename]?.gapContext;
    if (gapContext) {
      for (const [idx, segments] of Object.entries(gapContext)) {
        expandedSkipBlocks[this.getSkipBlockKey(filename, Number(idx))] =
          segments;
      }
    }
    const fullyExpandedFiles = new Set(this.state.fullyExpandedFiles);
    fullyExpandedFiles.delete(filename);
    this.set({ expandedSkipBlocks, fullyExpandedFiles });
  };

  // ---------------------------------------------------------------------------
  // Line Selection Actions
  // ---------------------------------------------------------------------------

  setFocusedLine = (
    line: number | null,
    side: "old" | "new" | null = "new"
  ) => {
    this.set({
      focusedLine: line,
      focusedLineSide: line !== null ? side : null,
      focusedSkipBlockIndex: null, // Clear skip block focus when focusing a line
    });
  };

  setSelectionAnchor = (
    anchor: number | null,
    side: "old" | "new" | null = null
  ) => {
    this.set({
      selectionAnchor: anchor,
      selectionAnchorSide: anchor !== null ? side : null,
    });
  };

  setFocusedSkipBlock = (index: number | null) => {
    this.set({
      focusedSkipBlockIndex: index,
      focusedLine: null, // Clear line focus when focusing a skip block
      focusedLineSide: null,
      selectionAnchor: null,
      selectionAnchorSide: null,
    });
  };

  // Switch between left (old) and right (new) sides in split view
  // This uses the same split-pair logic as the UI to navigate like a grid
  navigateSide = (direction: "left" | "right") => {
    const {
      focusedLine,
      focusedLineSide,
      selectedFile,
      loadedDiffs,
      diffViewMode,
      expandedSkipBlocks,
    } = this.state;

    // Only works in split view when a line is focused
    if (diffViewMode !== "split") return;
    if (focusedLine === null || focusedLineSide === null) return;

    const targetSide = direction === "left" ? "old" : "new";
    if (focusedLineSide === targetSide) return; // Already on target side

    const diff = selectedFile ? loadedDiffs[selectedFile] : null;
    if (!diff?.hunks) return;

    // Collect all lines from hunks, substituting expanded skip blocks
    const allLines: DiffLine[] = [];
    let skipIndex = 0;
    for (const hunk of diff.hunks) {
      if (hunk.type === "skip") {
        const key = `${selectedFile}:${skipIndex}`;
        const expanded = expandedSkipBlocks[key];
        if (expanded) {
          allLines.push(...expanded.top, ...expanded.bottom);
        }
        skipIndex++;
      } else if (hunk.type === "hunk") {
        allLines.push(...hunk.lines);
      }
    }

    // Convert to split pairs (same logic as convertToSplitPairs in pr-review.tsx)
    type SplitPair = {
      left: DiffLine | null;
      right: DiffLine | null;
    };
    const pairs: SplitPair[] = [];
    let i = 0;

    while (i < allLines.length) {
      const line = allLines[i];

      if (line.type === "normal") {
        // Context line - show on both sides
        pairs.push({ left: line, right: line });
        i++;
      } else if (line.type === "delete") {
        // Collect consecutive deletes
        const deletes: DiffLine[] = [];
        while (i < allLines.length && allLines[i].type === "delete") {
          deletes.push(allLines[i]);
          i++;
        }

        // Collect consecutive inserts that follow
        const inserts: DiffLine[] = [];
        while (i < allLines.length && allLines[i].type === "insert") {
          inserts.push(allLines[i]);
          i++;
        }

        // Pair them up
        const maxLen = Math.max(deletes.length, inserts.length);
        for (let j = 0; j < maxLen; j++) {
          pairs.push({
            left: deletes[j] || null,
            right: inserts[j] || null,
          });
        }
      } else if (line.type === "insert") {
        // Standalone insert (no preceding delete)
        pairs.push({ left: null, right: line });
        i++;
      }
    }

    // Find the pair containing our currently focused line
    for (const pair of pairs) {
      const matchesLeft =
        focusedLineSide === "old" && pair.left?.oldLineNumber === focusedLine;
      const matchesRight =
        focusedLineSide === "new" && pair.right?.newLineNumber === focusedLine;

      if (matchesLeft || matchesRight) {
        // Found the pair - switch to the other side if it exists
        if (direction === "left" && pair.left) {
          const targetLineNum = pair.left.oldLineNumber;
          if (targetLineNum !== undefined) {
            this.setFocusedLine(targetLineNum, "old");
            this.setSelectionAnchor(null, null);
          }
        } else if (direction === "right" && pair.right) {
          const targetLineNum = pair.right.newLineNumber;
          if (targetLineNum !== undefined) {
            this.setFocusedLine(targetLineNum, "new");
            this.setSelectionAnchor(null, null);
          }
        }
        return;
      }
    }
  };

  /**
   * One-shot scroll alignment for the next focus-driven scroll. Change
   * navigation sets "center" so the jumped-to line lands mid-viewport;
   * regular line navigation leaves it "auto" (scroll only if needed).
   */
  private nextScrollAlign: "auto" | "center" = "auto";

  consumeScrollAlign = (): "auto" | "center" => {
    const align = this.nextScrollAlign;
    this.nextScrollAlign = "auto";
    return align;
  };

  /**
   * Jump focus to the first line of the previous/next change block
   * (contiguous run of added/removed lines) in the current file's diff.
   */
  navigateToChange = (direction: "prev" | "next") => {
    const { selectedFile, loadedDiffs, focusedLine, focusedLineSide } =
      this.state;
    if (!selectedFile) return;
    const diff = loadedDiffs[selectedFile];
    if (!diff?.hunks) return;

    type BlockStart = { lineNum: number; side: "old" | "new"; ord: number };
    const blockStarts: BlockStart[] = [];
    let focusedOrd = -1;
    let ord = 0;
    let inChange = false;

    for (const hunk of diff.hunks) {
      if (hunk.type !== "hunk") {
        inChange = false;
        continue;
      }
      for (const line of hunk.lines) {
        const isChange = line.type === "insert" || line.type === "delete";
        const side: "old" | "new" = line.type === "delete" ? "old" : "new";
        const lineNum =
          side === "old" ? line.oldLineNumber : line.newLineNumber;
        if (isChange && !inChange && lineNum) {
          blockStarts.push({ lineNum, side, ord });
        }
        inChange = isChange;
        if (
          focusedLine !== null &&
          lineNum === focusedLine &&
          (focusedLineSide ?? "new") === side
        ) {
          focusedOrd = ord;
        }
        ord++;
      }
    }
    if (blockStarts.length === 0) return;

    let target: BlockStart | undefined;
    if (direction === "next") {
      target =
        focusedOrd === -1
          ? blockStarts[0]
          : blockStarts.find((b) => b.ord > focusedOrd);
    } else {
      target =
        focusedOrd === -1
          ? blockStarts[blockStarts.length - 1]
          : [...blockStarts].reverse().find((b) => b.ord < focusedOrd);
    }
    if (!target) return;

    this.nextScrollAlign = "center";
    this.set({
      suppressFocusHighlight: true,
      focusedLine: target.lineNum,
      focusedLineSide: target.side,
      focusedSkipBlockIndex: null,
      focusedCommentId: null,
      focusedPendingCommentId: null,
      selectionAnchor: null,
      selectionAnchorSide: null,
    });
  };

  navigateLine = (
    direction: "up" | "down",
    withShift: boolean,
    jumpCount: number = 1
  ) => {
    const {
      focusedLine,
      focusedLineSide,
      selectionAnchor,
      selectionAnchorSide,
      selectedFile,
      loadedDiffs,
      expandedSkipBlocks,
      navigableItems: precomputedItems,
      comments: allComments,
      pendingComments,
      focusedCommentId,
      focusedPendingCommentId,
      focusedSkipBlockIndex,
      hideResolvedComments,
    } = this.state;
    // Hidden (resolved) threads aren't rendered, so don't navigate into them.
    const comments = visibleComments(allComments, hideResolvedComments);

    if (!selectedFile) return;
    const diff = loadedDiffs[selectedFile];
    if (!diff?.hunks) return;

    // Use pre-computed navigable items (Fix 2)
    // But we need to account for expanded skip blocks dynamically
    type NavLine = { type: "line"; lineNum: number; side: "old" | "new" };
    type NavSkip = { type: "skip"; skipIndex: number };
    type NavItem = NavLine | NavSkip;

    // Check if we can use pre-computed items (no expanded skip blocks)
    const hasExpandedSkipBlocks = Object.keys(expandedSkipBlocks).some((key) =>
      key.startsWith(`${selectedFile}:`)
    );

    let navigableItems: NavItem[];

    if (!hasExpandedSkipBlocks && precomputedItems[selectedFile]) {
      // Fast path: use pre-computed items
      navigableItems = precomputedItems[selectedFile].map(
        (item: NavigableItem) => {
          if (item.type === "skip") {
            return { type: "skip" as const, skipIndex: item.skipIndex! };
          }
          return {
            type: "line" as const,
            lineNum: item.lineNum!,
            side: item.side!,
          };
        }
      );
    } else {
      // Slow path: rebuild with expanded skip blocks
      navigableItems = [];
      let skipIndex = 0;

      for (const hunk of diff.hunks) {
        if (hunk.type === "skip") {
          const currentSkipIndex = skipIndex++;
          // Check if this skip block is expanded
          const key = `${selectedFile}:${currentSkipIndex}`;
          const expanded = expandedSkipBlocks[key];
          const top = expanded?.top ?? [];
          const bottom = expanded?.bottom ?? [];
          const remaining = hunk.count - top.length - bottom.length;

          const pushLines = (lines: DiffLine[]) => {
            for (const line of lines) {
              if (line.type === "delete" && line.oldLineNumber) {
                navigableItems.push({
                  type: "line",
                  lineNum: line.oldLineNumber,
                  side: "old",
                });
              } else if (line.newLineNumber) {
                navigableItems.push({
                  type: "line",
                  lineNum: line.newLineNumber,
                  side: "new",
                });
              }
            }
          };

          pushLines(top);
          if (remaining > 0) {
            // Part of the gap is still collapsed - keep it navigable
            navigableItems.push({ type: "skip", skipIndex: currentSkipIndex });
          }
          pushLines(bottom);
        } else if (hunk.type === "hunk") {
          for (const line of hunk.lines) {
            if (line.type === "delete" && line.oldLineNumber) {
              navigableItems.push({
                type: "line",
                lineNum: line.oldLineNumber,
                side: "old",
              });
            } else if (line.newLineNumber) {
              navigableItems.push({
                type: "line",
                lineNum: line.newLineNumber,
                side: "new",
              });
            }
          }
        }
      }
    }
    if (navigableItems.length === 0) return;

    // Build line-only list for backwards compatibility with comment lookups
    const navigableLines = navigableItems.filter(
      (n): n is NavLine => n.type === "line"
    );
    const commentableLines = navigableLines.map((n) => n.lineNum);

    // Helper to get all comments for a line (sorted for thread navigation)
    const getLineComments = (line: number) => {
      const lineComments = comments.filter(
        (c) =>
          c.path === selectedFile &&
          (c.line === line || c.original_line === line)
      );
      // Sort: root comments first, then replies by ID
      return lineComments.sort((a, b) => {
        if (!a.in_reply_to_id && b.in_reply_to_id) return -1;
        if (a.in_reply_to_id && !b.in_reply_to_id) return 1;
        return a.id - b.id;
      });
    };

    // Helper to get pending comments for a line
    const getLinePendingComments = (line: number) => {
      return pendingComments.filter(
        (c) => c.path === selectedFile && c.line === line
      );
    };

    // Handle navigation when focused on a skip block
    if (focusedSkipBlockIndex !== null) {
      const currentIdx = navigableItems.findIndex(
        (n) => n.type === "skip" && n.skipIndex === focusedSkipBlockIndex
      );

      if (currentIdx !== -1) {
        let nextIdx: number;
        if (direction === "down") {
          nextIdx = Math.min(currentIdx + 1, navigableItems.length - 1);
        } else {
          nextIdx = Math.max(currentIdx - 1, 0);
        }

        const nextItem = navigableItems[nextIdx];
        if (nextItem.type === "skip") {
          this.set({ focusedSkipBlockIndex: nextItem.skipIndex });
        } else {
          this.set({
            focusedLine: nextItem.lineNum,
            focusedLineSide: nextItem.side,
            focusedSkipBlockIndex: null,
            selectionAnchor: null,
            selectionAnchorSide: null,
          });
        }
      }
      return;
    }

    // Handle navigation when focused on a pending comment
    if (focusedPendingCommentId) {
      const focusedPending = pendingComments.find(
        (c) => c.id === focusedPendingCommentId
      );
      if (!focusedPending) {
        this.set({ focusedPendingCommentId: null });
        return;
      }

      const pendingLine = focusedPending.line;
      const linePending = getLinePendingComments(pendingLine);
      const pendingIdx = linePending.findIndex(
        (c) => c.id === focusedPendingCommentId
      );

      if (direction === "down") {
        // Try to go to next pending comment on this line
        if (pendingIdx < linePending.length - 1) {
          this.set({ focusedPendingCommentId: linePending[pendingIdx + 1].id });
          return;
        }
        // No more pending comments, try regular comments on this line
        const lineComments = getLineComments(pendingLine);
        if (lineComments.length > 0) {
          this.set({
            focusedPendingCommentId: null,
            focusedCommentId: lineComments[0].id,
          });
          return;
        }
        // No regular comments, move to next line
        const lineIdx = commentableLines.indexOf(pendingLine);
        if (lineIdx < commentableLines.length - 1) {
          const nextNav = navigableLines[lineIdx + 1];
          this.set({
            focusedLine: nextNav.lineNum,
            focusedLineSide: nextNav.side,
            focusedPendingCommentId: null,
            focusedCommentId: null,
            selectionAnchor: null,
            selectionAnchorSide: null,
          });
        }
        return;
      } else {
        // Going up - try to go to previous pending comment
        if (pendingIdx > 0) {
          this.set({ focusedPendingCommentId: linePending[pendingIdx - 1].id });
          return;
        }
        // No more pending comments above, go back to line (default to 'new' side)
        this.set({
          focusedLine: pendingLine,
          focusedLineSide: "new",
          focusedPendingCommentId: null,
          selectionAnchor: null,
          selectionAnchorSide: null,
        });
        return;
      }
    }

    // Handle navigation when focused on a regular comment
    if (focusedCommentId) {
      const focusedComment = comments.find((c) => c.id === focusedCommentId);
      if (!focusedComment) {
        this.set({ focusedCommentId: null });
        return;
      }

      const commentLine = focusedComment.line ?? focusedComment.original_line;
      const lineComments = commentLine ? getLineComments(commentLine) : [];
      const commentIdx = lineComments.findIndex(
        (c) => c.id === focusedCommentId
      );

      if (direction === "down") {
        // Try to go to next comment in thread
        if (commentIdx < lineComments.length - 1) {
          this.set({ focusedCommentId: lineComments[commentIdx + 1].id });
          return;
        }
        // No more comments, move to next line
        if (commentLine) {
          const lineIdx = commentableLines.indexOf(commentLine);
          if (lineIdx < commentableLines.length - 1) {
            const nextNav = navigableLines[lineIdx + 1];
            this.set({
              focusedLine: nextNav.lineNum,
              focusedLineSide: nextNav.side,
              focusedCommentId: null,
              selectionAnchor: null,
              selectionAnchorSide: null,
            });
          }
        }
        return;
      } else {
        // Going up - try to go to previous comment in thread
        if (commentIdx > 0) {
          this.set({ focusedCommentId: lineComments[commentIdx - 1].id });
          return;
        }
        // No more regular comments above, check for pending comments
        if (commentLine) {
          const linePending = getLinePendingComments(commentLine);
          if (linePending.length > 0) {
            this.set({
              focusedCommentId: null,
              focusedPendingCommentId: linePending[linePending.length - 1].id,
            });
            return;
          }
          // No pending comments, go back to line (default to 'new' side)
          this.set({
            focusedLine: commentLine,
            focusedLineSide: "new",
            focusedCommentId: null,
            selectionAnchor: null,
            selectionAnchorSide: null,
          });
        }
        return;
      }
    }

    // Handle down navigation when on a line - check for pending comments first, then regular comments
    if (direction === "down" && focusedLine) {
      // First check pending comments
      const linePending = getLinePendingComments(focusedLine);
      if (linePending.length > 0) {
        this.set({
          focusedPendingCommentId: linePending[0].id,
          focusedLine: null,
          selectionAnchor: null,
        });
        return;
      }

      // Then check regular comments
      const lineComments = getLineComments(focusedLine);
      if (lineComments.length > 0) {
        this.set({
          focusedCommentId: lineComments[0].id,
          focusedLine: null,
          selectionAnchor: null,
        });
        return;
      }
    }

    // In split view, navigate through visual rows while staying on the same side
    const { diffViewMode } = this.state;
    if (diffViewMode === "split" && focusedLine !== null && focusedLineSide) {
      // Collect all lines for split pair computation
      const allLines: DiffLine[] = [];
      let skipIdx = 0;
      const skipBlockIndices: { pairIdx: number; skipIndex: number }[] = [];

      for (const hunk of diff.hunks) {
        if (hunk.type === "skip") {
          const key = `${selectedFile}:${skipIdx}`;
          const expanded = expandedSkipBlocks[key];
          const top = expanded?.top ?? [];
          const bottom = expanded?.bottom ?? [];
          allLines.push(...top);
          if (top.length + bottom.length < hunk.count) {
            // Mark where the still-collapsed gap would appear in pairs
            skipBlockIndices.push({
              pairIdx: allLines.length, // Will be adjusted after pair conversion
              skipIndex: skipIdx,
            });
          }
          allLines.push(...bottom);
          skipIdx++;
        } else if (hunk.type === "hunk") {
          allLines.push(...hunk.lines);
        }
      }

      // Convert to split pairs
      type SplitPair = {
        type: "pair";
        left: DiffLine | null;
        right: DiffLine | null;
      };
      type SplitSkip = { type: "skip"; skipIndex: number };
      type SplitItem = SplitPair | SplitSkip;

      const pairs: SplitItem[] = [];
      let i = 0;

      // Insert skip blocks at correct positions
      const getSkipAtLineIdx = (idx: number) =>
        skipBlockIndices.find((s) => s.pairIdx === idx);

      while (i < allLines.length) {
        // Check if there's a skip block before this line
        const skipHere = getSkipAtLineIdx(i);
        if (skipHere) {
          pairs.push({ type: "skip", skipIndex: skipHere.skipIndex });
          // Remove from tracking
          skipBlockIndices.splice(skipBlockIndices.indexOf(skipHere), 1);
        }

        const line = allLines[i];

        if (line.type === "normal") {
          pairs.push({ type: "pair", left: line, right: line });
          i++;
        } else if (line.type === "delete") {
          const deletes: DiffLine[] = [];
          while (i < allLines.length && allLines[i].type === "delete") {
            deletes.push(allLines[i]);
            i++;
          }
          const inserts: DiffLine[] = [];
          while (i < allLines.length && allLines[i].type === "insert") {
            inserts.push(allLines[i]);
            i++;
          }
          const maxLen = Math.max(deletes.length, inserts.length);
          for (let j = 0; j < maxLen; j++) {
            pairs.push({
              type: "pair",
              left: deletes[j] || null,
              right: inserts[j] || null,
            });
          }
        } else if (line.type === "insert") {
          pairs.push({ type: "pair", left: null, right: line });
          i++;
        }
      }

      // Add any remaining skip blocks at the end
      for (const skip of skipBlockIndices) {
        pairs.push({ type: "skip", skipIndex: skip.skipIndex });
      }

      // Find current pair index
      const currentPairIdx = pairs.findIndex((item) => {
        if (item.type === "skip") return false;
        if (focusedLineSide === "old") {
          return item.left?.oldLineNumber === focusedLine;
        } else {
          return item.right?.newLineNumber === focusedLine;
        }
      });

      if (currentPairIdx !== -1) {
        let nextPairIdx: number;
        if (direction === "down") {
          nextPairIdx = Math.min(currentPairIdx + jumpCount, pairs.length - 1);
        } else {
          nextPairIdx = Math.max(currentPairIdx - jumpCount, 0);
        }

        const nextPair = pairs[nextPairIdx];

        // If next is a skip block, focus it
        if (nextPair.type === "skip") {
          this.set({
            focusedSkipBlockIndex: nextPair.skipIndex,
            focusedLine: null,
            focusedLineSide: null,
            selectionAnchor: null,
            selectionAnchorSide: null,
            focusedCommentId: null,
            focusedPendingCommentId: null,
          });
          return;
        }

        // Try to stay on the same side
        let nextLine: number | undefined;
        let nextSide = focusedLineSide;

        if (focusedLineSide === "old" && nextPair.left) {
          nextLine = nextPair.left.oldLineNumber;
        } else if (focusedLineSide === "new" && nextPair.right) {
          nextLine = nextPair.right.newLineNumber;
        } else if (nextPair.left) {
          // Fallback to left side if preferred side not available
          nextLine = nextPair.left.oldLineNumber;
          nextSide = "old";
        } else if (nextPair.right) {
          // Fallback to right side
          nextLine = nextPair.right.newLineNumber;
          nextSide = "new";
        }

        if (nextLine !== undefined) {
          // Handle up navigation - check for comments
          if (
            direction === "up" &&
            (nextLine !== focusedLine || nextSide !== focusedLineSide)
          ) {
            const targetLineComments = getLineComments(nextLine);
            if (targetLineComments.length > 0) {
              this.set({
                focusedCommentId:
                  targetLineComments[targetLineComments.length - 1].id,
                focusedLine: null,
                focusedLineSide: null,
                focusedSkipBlockIndex: null,
                selectionAnchor: null,
                selectionAnchorSide: null,
              });
              return;
            }
            const targetLinePending = getLinePendingComments(nextLine);
            if (targetLinePending.length > 0) {
              this.set({
                focusedPendingCommentId:
                  targetLinePending[targetLinePending.length - 1].id,
                focusedLine: null,
                focusedLineSide: null,
                focusedSkipBlockIndex: null,
                selectionAnchor: null,
                selectionAnchorSide: null,
              });
              return;
            }
          }

          if (withShift) {
            this.set({
              focusedLine: nextLine,
              focusedLineSide: nextSide,
              selectionAnchor: selectionAnchor ?? focusedLine ?? nextLine,
              selectionAnchorSide:
                selectionAnchorSide ?? focusedLineSide ?? nextSide,
              focusedSkipBlockIndex: null,
              focusedCommentId: null,
              focusedPendingCommentId: null,
            });
          } else {
            this.set({
              focusedLine: nextLine,
              focusedLineSide: nextSide,
              selectionAnchor: null,
              selectionAnchorSide: null,
              focusedSkipBlockIndex: null,
              focusedCommentId: null,
              focusedPendingCommentId: null,
            });
          }
          return;
        }
      }
    }

    // Normal line/skip navigation (unified view or fallback)
    const currentIdx =
      focusedLine !== null
        ? navigableItems.findIndex(
            (n) =>
              n.type === "line" &&
              n.lineNum === focusedLine &&
              n.side === (focusedLineSide ?? "new")
          )
        : -1;

    let nextIdx: number;
    if (direction === "down") {
      nextIdx =
        currentIdx === -1
          ? 0
          : Math.min(currentIdx + jumpCount, navigableItems.length - 1);
    } else {
      nextIdx =
        currentIdx === -1
          ? navigableItems.length - 1
          : Math.max(currentIdx - jumpCount, 0);
    }

    const nextItem = navigableItems[nextIdx];

    // If next item is a skip block, focus it
    if (nextItem.type === "skip") {
      this.set({
        focusedSkipBlockIndex: nextItem.skipIndex,
        focusedLine: null,
        focusedLineSide: null,
        selectionAnchor: null,
        selectionAnchorSide: null,
        focusedCommentId: null,
        focusedPendingCommentId: null,
      });
      return;
    }

    const nextLine = nextItem.lineNum;
    const nextSide = nextItem.side;

    // Handle up navigation - check if the target line has comments to enter (from the bottom)
    if (
      direction === "up" &&
      focusedLine &&
      (nextLine !== focusedLine || nextSide !== focusedLineSide)
    ) {
      // First check regular comments on target line (enter from the bottom/last comment)
      const targetLineComments = getLineComments(nextLine);
      if (targetLineComments.length > 0) {
        this.set({
          focusedCommentId:
            targetLineComments[targetLineComments.length - 1].id,
          focusedLine: null,
          focusedLineSide: null,
          focusedSkipBlockIndex: null,
          selectionAnchor: null,
          selectionAnchorSide: null,
        });
        return;
      }

      // Then check pending comments on target line (enter from the bottom/last comment)
      const targetLinePending = getLinePendingComments(nextLine);
      if (targetLinePending.length > 0) {
        this.set({
          focusedPendingCommentId:
            targetLinePending[targetLinePending.length - 1].id,
          focusedLine: null,
          focusedLineSide: null,
          focusedSkipBlockIndex: null,
          selectionAnchor: null,
          selectionAnchorSide: null,
        });
        return;
      }
    }

    if (withShift) {
      this.set({
        focusedLine: nextLine,
        focusedLineSide: nextSide,
        selectionAnchor: selectionAnchor ?? focusedLine ?? nextLine,
        selectionAnchorSide: selectionAnchorSide ?? focusedLineSide ?? nextSide,
        focusedSkipBlockIndex: null,
        focusedCommentId: null,
        focusedPendingCommentId: null,
      });
    } else {
      this.set({
        focusedLine: nextLine,
        focusedLineSide: nextSide,
        selectionAnchor: null,
        selectionAnchorSide: null,
        focusedSkipBlockIndex: null,
        focusedCommentId: null,
        focusedPendingCommentId: null,
      });
    }
  };

  /**
   * Whether GitHub will accept a review comment on this line: it must be
   * part of a diff hunk on the given side. Lines revealed by expanding a gap
   * are not commentable. Returns true when the file's diff isn't loaded yet.
   */
  isLineInDiff = (
    filename: string,
    line: number,
    side: CommentSide = "RIGHT"
  ): boolean => {
    const diff = this.state.loadedDiffs[filename];
    if (!diff) return true;
    for (const hunk of diff.hunks) {
      if (hunk.type !== "hunk") continue;
      for (const l of hunk.lines) {
        if (side === "LEFT") {
          if (l.type !== "insert" && l.oldLineNumber === line) return true;
        } else if (l.type !== "delete" && l.newLineNumber === line) {
          return true;
        }
      }
    }
    return false;
  };

  startCommenting = (
    line: number,
    startLine?: number,
    lineSide: "old" | "new" | null = "new",
    path?: string
  ) => {
    const side = toCommentSide(lineSide);
    const selectedFile = path ?? this.state.selectedFile;
    // In a narrowed range the old side is an intermediate commit, not the PR
    // base, so LEFT line numbers would not match what GitHub expects.
    if (side === "LEFT" && this.state.diffRange) return;
    // GitHub rejects comments outside diff hunks (e.g. expanded context), so
    // don't offer a form that can never be submitted.
    if (
      selectedFile &&
      (!this.isLineInDiff(selectedFile, line, side) ||
        (startLine !== undefined &&
          !this.isLineInDiff(selectedFile, startLine, side)))
    ) {
      return;
    }
    this.set({ commentingOnLine: { path, line, startLine, side } });
  };

  startCommentingOnFocusedLine = () => {
    const { focusedLine, selectionAnchor, focusedLineSide } = this.state;
    if (!focusedLine) return;

    const startLine = selectionAnchor
      ? Math.min(focusedLine, selectionAnchor)
      : undefined;
    const endLine = selectionAnchor
      ? Math.max(focusedLine, selectionAnchor)
      : focusedLine;

    this.startCommenting(
      endLine,
      startLine !== endLine ? startLine : undefined,
      focusedLineSide
    );
  };

  cancelCommenting = () => {
    this.set({ commentingOnLine: null });
  };

  // ---------------------------------------------------------------------------
  // Comment Drafts
  // ---------------------------------------------------------------------------

  // Unsubmitted editor text, keyed per form. Lives outside reactive state so
  // keystrokes don't notify subscribers, and so text survives the form
  // unmounting when the diff virtualizer scrolls it out of view.
  private drafts = new Map<string, string>();

  getDraft = (key: string): string | undefined => this.drafts.get(key);

  setDraft = (key: string, text: string) => {
    if (text) {
      this.drafts.set(key, text);
    } else {
      this.drafts.delete(key);
    }
  };

  clearDraft = (key: string) => {
    this.drafts.delete(key);
  };

  // Open comment forms with unsubmitted text, keyed by file, so leaving a
  // file and coming back reopens the form instead of hiding the draft.
  private parkedCommenting = new Map<string, CommentingOnLine>();

  private draftKeyFor(c: CommentingOnLine): string {
    return newCommentDraftKey(c.path ?? this.state.selectedFile, c);
  }

  private parkCommenting() {
    const c = this.state.commentingOnLine;
    const file = c?.path ?? this.state.selectedFile;
    if (c && file && this.drafts.has(this.draftKeyFor(c))) {
      this.parkedCommenting.set(file, c);
    }
  }

  private unparkCommenting(filename: string): CommentingOnLine | null {
    const c = this.parkedCommenting.get(filename);
    if (!c) return null;
    this.parkedCommenting.delete(filename);
    const key = newCommentDraftKey(c.path ?? filename, c);
    return this.drafts.has(key) ? { ...c, restored: true } : null;
  }

  enterGotoMode = () => {
    this.set({ gotoLineMode: true, gotoLineInput: "" });
  };

  exitGotoMode = () => {
    this.set({ gotoLineMode: false, gotoLineInput: "", gotoLineSide: "new" });
  };

  toggleGotoLineSide = () => {
    this.set({
      gotoLineSide: this.state.gotoLineSide === "new" ? "old" : "new",
    });
  };

  appendGotoInput = (char: string) => {
    this.set({ gotoLineInput: this.state.gotoLineInput + char });
  };

  backspaceGotoInput = () => {
    this.set({ gotoLineInput: this.state.gotoLineInput.slice(0, -1) });
  };

  executeGotoLine = () => {
    const {
      gotoLineInput,
      gotoLineSide,
      selectedFile,
      loadedDiffs,
      diffViewMode,
    } = this.state;
    const targetLine = parseInt(gotoLineInput, 10);
    if (isNaN(targetLine)) {
      this.exitGotoMode();
      return;
    }

    const diff = selectedFile ? loadedDiffs[selectedFile] : null;
    if (!diff?.hunks) {
      this.exitGotoMode();
      return;
    }

    // Build navigable lines with the line number to use for focusing
    // In unified view: delete lines → "old" side, insert/context → "new" side
    // In split view: respect the user's column choice since both sides are visible
    type NavLine = {
      searchNum: number; // The number in the column the user selected
      focusNum: number; // The line number to use for focusing
      focusSide: "old" | "new"; // The side to use for focusing
    };
    const navigableLines: NavLine[] = [];

    for (const hunk of diff.hunks) {
      if (hunk.type === "hunk") {
        for (const line of hunk.lines) {
          if (gotoLineSide === "old") {
            // User wants to jump to a line number in the "old" column (left side in split)
            if (line.oldLineNumber !== undefined) {
              if (line.type === "delete") {
                // Delete lines: focus with old side and oldLineNumber
                navigableLines.push({
                  searchNum: line.oldLineNumber,
                  focusNum: line.oldLineNumber,
                  focusSide: "old",
                });
              } else if (diffViewMode === "split") {
                // Split view: context lines can be focused on either side
                // User chose "old" so focus on the left side with oldLineNumber
                navigableLines.push({
                  searchNum: line.oldLineNumber,
                  focusNum: line.oldLineNumber,
                  focusSide: "old",
                });
              } else {
                // Unified view: context lines are focused with new side
                navigableLines.push({
                  searchNum: line.oldLineNumber,
                  focusNum: line.newLineNumber!,
                  focusSide: "new",
                });
              }
            }
          } else {
            // User wants to jump to a line number in the "new" column (right side in split)
            if (line.newLineNumber !== undefined) {
              navigableLines.push({
                searchNum: line.newLineNumber,
                focusNum: line.newLineNumber,
                focusSide: line.type === "delete" ? "old" : "new",
              });
            }
          }
        }
      }
    }

    if (navigableLines.length > 0) {
      const closest = navigableLines.reduce((best, current) =>
        Math.abs(current.searchNum - targetLine) <
        Math.abs(best.searchNum - targetLine)
          ? current
          : best
      );
      this.set({
        focusedLine: closest.focusNum,
        focusedLineSide: closest.focusSide,
        selectionAnchor: null,
        selectionAnchorSide: null,
        gotoLineMode: false,
        gotoLineInput: "",
        gotoLineSide: "new", // Reset to default
      });
    } else {
      this.exitGotoMode();
    }
  };

  clearLineSelection = () => {
    this.set({
      focusedLine: null,
      focusedLineSide: null,
      selectionAnchor: null,
      selectionAnchorSide: null,
      focusedSkipBlockIndex: null,
      commentingOnLine: null,
      gotoLineMode: false,
      gotoLineInput: "",
    });
  };

  // ---------------------------------------------------------------------------
  // Comment Actions
  // ---------------------------------------------------------------------------

  // Recompute comment range lookup for O(1) line lookup (Fix 3)
  private recomputeCommentRangeLookup = () => {
    const lookup: Record<string, Set<number>> = {};
    const { comments, pendingComments } = this.state;

    // Process regular comments
    for (const comment of comments) {
      if (!comment.path) continue;
      if (!lookup[comment.path]) lookup[comment.path] = new Set();

      if (comment.start_line && comment.line) {
        for (let i = comment.start_line; i <= comment.line; i++) {
          lookup[comment.path].add(i);
        }
      }
    }

    // Process pending comments
    for (const comment of pendingComments) {
      if (!comment.path) continue;
      if (!lookup[comment.path]) lookup[comment.path] = new Set();

      if (comment.start_line && comment.line) {
        for (let i = comment.start_line; i <= comment.line; i++) {
          lookup[comment.path].add(i);
        }
      }
    }

    this.set({ commentRangeLookup: lookup });
  };

  setComments = (comments: ReviewComment[]) => {
    this.set({
      comments: enrichCommentsWithThreads(comments, this.state.reviewThreads),
    });
    this.recomputeCommentRangeLookup();
  };

  setReviews = (reviews: Review[]) => {
    this.set({ reviews });
  };

  setTimeline = (timeline: TimelineEvent[]) => {
    this.set({ timeline });
  };

  setPr = (pr: PullRequest) => {
    this.set({ pr });
  };

  setFocusedCommentId = (id: number | null) => {
    this.set({ focusedCommentId: id });
  };

  startEditing = (commentId: number) => {
    this.set({ editingCommentId: commentId });
  };

  cancelEditing = () => {
    this.set({ editingCommentId: null });
  };

  startReplying = (commentId: number) => {
    this.set({ replyingToCommentId: commentId });
  };

  cancelReplying = () => {
    this.set({ replyingToCommentId: null });
  };

  // ---------------------------------------------------------------------------
  // Pending Comment Focus/Edit Actions
  // ---------------------------------------------------------------------------

  setFocusedPendingCommentId = (id: string | null) => {
    this.set({ focusedPendingCommentId: id, focusedCommentId: null });
  };

  startEditingPendingComment = (id: string) => {
    this.set({ editingPendingCommentId: id });
  };

  cancelEditingPendingComment = () => {
    this.set({ editingPendingCommentId: null });
  };

  updatePendingCommentBody = (id: string, body: string) => {
    const pendingComments = this.state.pendingComments.map((c) =>
      c.id === id ? { ...c, body } : c
    );
    this.persistPendingComments(pendingComments);
    this.set({ pendingComments, editingPendingCommentId: null });
  };

  addPendingComment = (comment: LocalPendingComment) => {
    const pendingComments = [...this.state.pendingComments, comment];
    this.persistPendingComments(pendingComments);
    this.set({
      pendingComments,
      commentingOnLine: null,
      focusedLine: null,
      focusedLineSide: null,
      selectionAnchor: null,
      selectionAnchorSide: null,
      focusedPendingCommentId: comment.id,
      focusedCommentId: null,
    });
    this.recomputeCommentRangeLookup();
  };

  removePendingComment = (id: string) => {
    // Find the comment to get its line before deleting
    const comment = this.state.pendingComments.find((c) => c.id === id);
    const commentLine = comment?.line;

    const pendingComments = this.state.pendingComments.filter(
      (c) => c.id !== id
    );
    this.persistPendingComments(pendingComments);
    this.set({
      pendingComments,
      focusedPendingCommentId: null,
      // Focus the line the comment was on so user can continue with keyboard
      focusedLine: commentLine ?? null,
      focusedLineSide: commentLine ? "new" : null,
    });
    this.recomputeCommentRangeLookup();
  };

  updatePendingCommentWithGitHubIds = (
    localId: string,
    reviewNodeId: string,
    commentNodeId: string,
    commentDatabaseId: number
  ) => {
    const pendingComments = this.state.pendingComments.map((c) =>
      c.id === localId
        ? { ...c, nodeId: commentNodeId, databaseId: commentDatabaseId }
        : c
    );
    // Also store the review node ID
    this.pendingReviewNodeId = reviewNodeId;
    this.persistPendingComments(pendingComments);
    this.set({ pendingComments });
  };

  // Store the pending review node ID for submission
  private pendingReviewNodeId: string | null = null;

  getPendingReviewNodeId = () => this.pendingReviewNodeId;
  setPendingReviewNodeId = (id: string | null) => {
    this.pendingReviewNodeId = id;
  };

  updateComment = (commentId: number, updatedComment: ReviewComment) => {
    this.set({
      comments: this.state.comments.map((c) =>
        c.id === commentId ? updatedComment : c
      ),
      editingCommentId: null,
    });
  };

  deleteComment = (commentId: number) => {
    // Find the comment to get its line before deleting
    const comment = this.state.comments.find((c) => c.id === commentId);
    const commentLine = comment?.line ?? comment?.original_line;

    this.set({
      comments: this.state.comments.filter((c) => c.id !== commentId),
      focusedCommentId: null,
      // Focus the line the comment was on so user can continue with keyboard
      focusedLine: commentLine ?? null,
      focusedLineSide: commentLine ? "new" : null,
    });
  };

  addReply = (reply: ReviewComment) => {
    // A fresh reply from REST has no thread info; inherit it from the parent
    // so the thread's resolved state and resolve button stay consistent.
    const parent = this.state.comments.find(
      (c) => c.id === reply.in_reply_to_id
    );
    const enriched = parent
      ? {
          ...reply,
          pull_request_review_thread_id: parent.pull_request_review_thread_id,
          is_resolved: parent.is_resolved,
          resolved_by: parent.resolved_by,
        }
      : reply;
    this.set({
      comments: [...this.state.comments, enriched],
      replyingToCommentId: null,
    });
  };

  // ---------------------------------------------------------------------------
  // Review Actions
  // ---------------------------------------------------------------------------

  setPendingReviewId = (id: number | null) => {
    this.set({ pendingReviewId: id });
  };

  setPendingComments = (comments: LocalPendingComment[]) => {
    this.set({ pendingComments: comments });
  };

  setReviewBody = (body: string) => {
    this.persistReviewBody(body);
    this.set({ reviewBody: body });
  };

  openReviewPanel = () => {
    this.set({ showReviewPanel: true });
  };

  closeReviewPanel = () => {
    this.set({ showReviewPanel: false });
  };

  setSubmittingReview = (submitting: boolean) => {
    this.set({ submittingReview: submitting });
  };

  setReviewSubmitError = (error: string | null) => {
    this.set({ reviewSubmitError: error });
  };

  clearReviewState = () => {
    this.clearPendingState();
    this.set({
      pendingComments: [],
      pendingReviewId: null,
      reviewBody: "",
      showReviewPanel: false,
      submittingReview: false,
      reviewSubmitError: null,
    });
  };

  // ---------------------------------------------------------------------------
  // Clear All
  // ---------------------------------------------------------------------------

  clearAllSelections = () => {
    const { focusedCommentId, focusedPendingCommentId } = this.state;
    if (focusedCommentId) {
      this.set({ focusedCommentId: null });
    } else if (focusedPendingCommentId) {
      this.set({ focusedPendingCommentId: null });
    } else {
      this.set({
        focusedLine: null,
        focusedLineSide: null,
        selectionAnchor: null,
        selectionAnchorSide: null,
        selectedFiles: new Set(),
      });
    }
  };

  // ---------------------------------------------------------------------------
  // URL Hash Navigation
  // ---------------------------------------------------------------------------

  /**
   * Get the current navigation state as a URL hash string.
   * Format: #file=<path>&L<line> or #file=<path>&L<start>-<end> or #file=<path>&C<commentId>
   * Also supports GitHub-style: #pullrequestreview-{id} or #issuecomment-{id}
   */
  getHashFromState = (): string => {
    const {
      selectedFile,
      focusedLine,
      selectionAnchor,
      focusedCommentId,
      focusedPendingCommentId,
      showOverview,
      overviewScrollTarget,
    } = this.state;

    // If we're on overview with a scroll target, use GitHub-style hash
    if (showOverview && overviewScrollTarget) {
      return overviewScrollTarget;
    }

    if (!selectedFile) return "";

    const params = new URLSearchParams();
    params.set("file", selectedFile);

    // Comment takes priority over line selection
    if (focusedCommentId) {
      params.set("comment", String(focusedCommentId));
    } else if (focusedPendingCommentId) {
      params.set("pending", focusedPendingCommentId);
    } else if (focusedLine) {
      if (selectionAnchor && selectionAnchor !== focusedLine) {
        const start = Math.min(focusedLine, selectionAnchor);
        const end = Math.max(focusedLine, selectionAnchor);
        params.set("L", `${start}-${end}`);
      } else {
        params.set("L", String(focusedLine));
      }
    }

    return params.toString();
  };

  /**
   * Navigate to a state from a URL hash string.
   * Returns true if navigation was performed.
   * Supports GitHub-style hashes: #pullrequestreview-{id}, #issuecomment-{id}, #discussion_r{id}
   * Empty hash navigates to the overview screen.
   */
  navigateFromHash = (hash: string): boolean => {
    // Remove leading # if present
    const hashStr = hash.startsWith("#") ? hash.slice(1) : hash;

    // Empty hash means navigate to overview
    if (!hashStr) {
      this.selectOverview();
      return true;
    }

    // Check for GitHub-style overview hashes first
    const reviewMatch = hashStr.match(/^pullrequestreview-(\d+)$/);
    const commentMatch = hashStr.match(/^issuecomment-(\d+)$/);
    const discussionMatch = hashStr.match(/^discussion_r(\d+)$/);

    if (reviewMatch || commentMatch || discussionMatch) {
      // Navigate to overview with scroll target
      this.selectOverview(hashStr);
      return true;
    }

    const params = new URLSearchParams(hashStr);
    const file = params.get("file");
    const lineParam = params.get("L");
    const commentParam = params.get("comment");
    const pendingParam = params.get("pending");

    if (!file) return false;

    // Check if file exists
    const fileExists = this.state.files.some((f) => f.filename === file);
    if (!fileExists) return false;

    // Select the file
    if (this.state.selectedFile !== file) {
      this.selectFile(file);
    }

    // Handle comment focus
    if (commentParam) {
      const commentId = parseInt(commentParam, 10);
      if (!isNaN(commentId)) {
        // We need to wait for the file's diff to load before focusing comments
        // The hash navigation hook will handle the timing
        this.set({ focusedCommentId: commentId });
        return true;
      }
    }

    // Handle pending comment focus
    if (pendingParam) {
      this.set({ focusedPendingCommentId: pendingParam });
      return true;
    }

    // Handle line focus (default to 'new' side since we don't know the diff structure yet)
    if (lineParam) {
      const rangeMatch = lineParam.match(/^(\d+)-(\d+)$/);
      if (rangeMatch) {
        const start = parseInt(rangeMatch[1], 10);
        const end = parseInt(rangeMatch[2], 10);
        this.set({
          focusedLine: end,
          focusedLineSide: "new",
          selectionAnchor: start,
          selectionAnchorSide: "new",
          focusedSkipBlockIndex: null,
          focusedCommentId: null,
          focusedPendingCommentId: null,
        });
      } else {
        const line = parseInt(lineParam, 10);
        if (!isNaN(line)) {
          this.set({
            focusedLine: line,
            focusedLineSide: "new",
            selectionAnchor: null,
            selectionAnchorSide: null,
            focusedSkipBlockIndex: null,
            focusedCommentId: null,
            focusedPendingCommentId: null,
          });
        }
      }
      return true;
    }

    return true;
  };

  // ---------------------------------------------------------------------------
  // Data Loading
  // ---------------------------------------------------------------------------

  /**
   * Load all PR data (reviews, timeline, checks, etc.)
   * Called after the store is created to populate data.
   */
  loadPRData = async (): Promise<void> => {
    const { owner, repo, pr } = this.state;

    const memory = this.memory;
    if (memory.signal.aborted) return;
    memory.track(cacheKeys.checks(owner, repo, pr.head.sha));
    memory.track(cacheKeys.workflowRuns(owner, repo, pr.head.sha));

    // Paint the last known overview while fresh copies load
    let freshLoaded = false;
    this.cachedPRData()
      .then((cached) => {
        if (cached && !freshLoaded && !memory.signal.aborted) {
          this.set({
            ...cached,
            comments: enrichCommentsWithThreads(
              this.state.comments,
              cached.reviewThreads ?? this.state.reviewThreads
            ),
          });
        }
      })
      .catch(() => {});

    try {
      const [
        reviewsData,
        checksData,
        workflowRunsData,
        conversationData,
        commitsData,
        timelineData,
        reviewThreadsResult,
        autoMerge,
        canBypassRulesets,
      ] = await Promise.all([
        this.github
          .getPRReviews(owner, repo, pr.number)
          .catch(() => [] as Review[]),
        this.github.getPRChecks(owner, repo, pr.head.sha).catch(() => null),
        this.github.getWorkflowRuns(owner, repo, pr.head.sha).catch(() => ({
          workflow_runs: [] as Array<{
            id: number;
            name: string;
            conclusion: string | null;
            html_url: string;
          }>,
        })),
        this.github
          .getPRConversation(owner, repo, pr.number)
          .catch(() => [] as IssueComment[]),
        this.github
          .getPRCommits(owner, repo, pr.number)
          .catch(() => [] as PRCommit[]),
        this.github
          .getPRTimeline(owner, repo, pr.number)
          .catch(() => [] as TimelineEvent[]),
        this.github.getReviewThreads(owner, repo, pr.number).catch(() => ({
          threads: [] as ReviewThread[],
          viewerPermission: null,
          viewerCanMergeAsAdmin: false,
        })),
        this.github.getAutoMergeState(owner, repo, pr.number).catch(() => null),
        this.github
          .canBypassRulesets(owner, repo, pr.base.ref)
          .catch(() => false),
      ]);

      if (memory.signal.aborted) return;
      // Find workflow runs awaiting approval (fork PRs)
      const awaitingApproval = workflowRunsData.workflow_runs
        .filter(
          (run) =>
            run.conclusion === "action_required" &&
            !this.recentlyApprovedWorkflowIds.has(run.id)
        )
        .map((run) => ({
          id: run.id,
          name: run.name || "Workflow",
          html_url: run.html_url,
        }));

      freshLoaded = true;
      this.set({
        reviews: reviewsData,
        checks: checksData,
        checksLastUpdated: new Date(),
        workflowRunsAwaitingApproval: awaitingApproval,
        conversation: conversationData,
        commits: commitsData,
        timeline: timelineData,
        reviewThreads: reviewThreadsResult.threads,
        comments: enrichCommentsWithThreads(
          this.state.comments,
          reviewThreadsResult.threads
        ),
        viewerPermission:
          reviewThreadsResult.viewerPermission ?? this.state.viewerPermission,
        viewerCanMergeAsAdmin:
          reviewThreadsResult.viewerCanMergeAsAdmin || canBypassRulesets,
        autoMerge,
        branchDeleted: isBranchDeleted(timelineData),
        loading: false,
      });
    } catch (error) {
      freshLoaded = true;
      console.error("Failed to load PR data:", error);
      this.set({ loading: false });
    }
  };

  /**
   * Overview data from the durable cache, or null when any piece is missing
   * or the PR's live fingerprint says the cached copy is out of date.
   */
  private async cachedPRData(): Promise<Partial<PRReviewState> | null> {
    const { owner, repo, pr } = this.state;
    const peek = this.github.peekCache;
    const [reviews, conversation, timeline, commits, threads, checks] =
      await Promise.all([
        peek<Review[]>(cacheKeys.prReviews(owner, repo, pr.number)),
        peek<IssueComment[]>(cacheKeys.prConversation(owner, repo, pr.number)),
        peek<TimelineEvent[]>(cacheKeys.prTimeline(owner, repo, pr.number)),
        peek<PRCommit[]>(cacheKeys.prCommits(owner, repo, pr.number)),
        peek<{
          threads: ReviewThread[];
          viewerPermission: string | null;
          viewerCanMergeAsAdmin: boolean;
        }>(cacheKeys.prThreads(owner, repo, pr.number)),
        peek<ChecksData>(cacheKeys.checks(owner, repo, pr.head.sha)),
      ]);
    if (
      this.memory.signal.aborted ||
      !reviews ||
      !conversation ||
      !timeline ||
      !commits ||
      !threads ||
      !checks
    ) {
      return null;
    }

    // CI never bumps the PR's updatedAt, so compare its rollup separately
    const live = await this.github
      .getPRFingerprint(owner, repo, pr.number)
      .catch(() => null);
    if (
      !live ||
      !fingerprintMatchesPR(live, pr) ||
      checksRollupState(checks) !== live.ciState
    ) {
      return null;
    }

    return {
      reviews,
      conversation,
      timeline,
      commits,
      reviewThreads: threads.threads,
      viewerPermission: threads.viewerPermission,
      viewerCanMergeAsAdmin: threads.viewerCanMergeAsAdmin,
      checks,
      branchDeleted: isBranchDeleted(timeline),
      loading: false,
    };
  }

  /**
   * Refresh just the checks data
   */
  refreshChecks = async (): Promise<void> => {
    const { owner, repo, pr } = this.state;

    this.set({ loadingChecks: true });

    try {
      const [checksData, workflowRunsData] = await Promise.all([
        this.github.getPRChecks(owner, repo, pr.head.sha).catch(() => null),
        this.github.getWorkflowRuns(owner, repo, pr.head.sha).catch(() => ({
          workflow_runs: [] as Array<{
            id: number;
            name: string;
            conclusion: string | null;
            html_url: string;
          }>,
        })),
      ]);

      // Find workflow runs awaiting approval, filtering recently approved
      const awaitingApproval = workflowRunsData.workflow_runs
        .filter(
          (run) =>
            run.conclusion === "action_required" &&
            !this.recentlyApprovedWorkflowIds.has(run.id)
        )
        .map((run) => ({
          id: run.id,
          name: run.name || "Workflow",
          html_url: run.html_url,
        }));

      this.set({
        checks: checksData,
        checksLastUpdated: new Date(),
        workflowRunsAwaitingApproval: awaitingApproval,
        loadingChecks: false,
      });
      // canEnable flips once the last requirement is met, so re-read it too
      if (this.state.autoMerge) await this.refreshAutoMerge();
    } catch (error) {
      console.error("Failed to refresh checks:", error);
      this.set({ loadingChecks: false });
    }
  };

  /**
   * Review-triggered workflows (e.g. an approval gate) start a few seconds
   * after the review lands, so re-read checks past the cache until they've
   * appeared and settled.
   */
  refreshChecksAfterReview = async (): Promise<void> => {
    const { owner, repo, pr } = this.state;
    const sha = pr.head.sha;
    for (let attempt = 0; attempt < 8; attempt++) {
      this.github.invalidateCache(
        (k) =>
          k === cacheKeys.checks(owner, repo, sha) ||
          k === cacheKeys.workflowRuns(owner, repo, sha)
      );
      await this.refreshChecks();
      // Navigated to another PR meanwhile
      if (this.state.pr.number !== pr.number) return;
      const { checks } = this.state;
      if (attempt >= 2 && (!checks || checksRollupState(checks) !== "PENDING"))
        return;
      await new Promise((resolve) => setTimeout(resolve, 4000));
    }
  };

  /**
   * Re-run a finished check. Resolves once the re-read checks show it has
   * restarted (or after ~a minute, so a stuck provider can't spin forever).
   */
  rerunCheck = async (check: CheckRun): Promise<void> => {
    const { owner, repo, pr } = this.state;
    const sha = pr.head.sha;
    await this.github.rerunCheckRun(owner, repo, check);
    for (let attempt = 0; attempt < 20; attempt++) {
      this.github.invalidateCache(
        (k) =>
          k === cacheKeys.checks(owner, repo, sha) ||
          k === cacheKeys.workflowRuns(owner, repo, sha)
      );
      await this.refreshChecks();
      // Navigated to another PR meanwhile
      if (this.state.pr.number !== pr.number) return;
      const { checks } = this.state;
      if (checks && hasCheckRestarted(check, checks.checkRuns)) return;
      await new Promise((resolve) => setTimeout(resolve, 3000));
    }
  };

  // ---------------------------------------------------------------------------
  // PR Mutations
  // ---------------------------------------------------------------------------

  setMergeMethod = (method: MergeMethod) => {
    this.set({ mergeMethod: method });
  };

  /**
   * Merge the PR. Handles the full flow:
   * - API call
   * - Cache invalidation
   * - State update
   */
  mergePR = async (): Promise<boolean> => {
    const { owner, repo, pr, mergeMethod } = this.state;

    this.set({ merging: true, mergeError: null });

    try {
      await this.github.mergePR(owner, repo, pr.number, {
        merge_method: mergeMethod,
      });

      // Invalidate timeline cache and refetch
      this.github.invalidateCache(`pr:${owner}/${repo}/${pr.number}:timeline`);

      // Refetch PR and timeline to get updated state
      const [updatedPR, updatedTimeline] = await Promise.all([
        this.github.getPR(owner, repo, pr.number),
        this.github
          .getPRTimeline(owner, repo, pr.number)
          .catch(() => [] as TimelineEvent[]),
      ]);

      this.set({
        pr: updatedPR,
        timeline: updatedTimeline,
        merging: false,
      });
      void this.github.fetchPRChecks(owner, repo, pr.number);

      return true;
    } catch (e) {
      this.set({
        mergeError: e instanceof Error ? e.message : "Failed to merge",
        merging: false,
      });
      return false;
    }
  };

  /**
   * GitHub computes mergeability in the background and reports `null` until
   * it's done, so re-read the PR while it's still unknown. Returns whether
   * it's still unknown (i.e. worth polling again).
   */
  refreshMergeability = async (): Promise<boolean> => {
    const { owner, repo, pr } = this.state;
    if (pr.state !== "open" || pr.merged || pr.mergeable !== null) return false;

    const key = cacheKeys.pr(owner, repo, pr.number);
    this.github.invalidateCache((k) => k === key);
    const updatedPR = await this.github
      .getPR(owner, repo, pr.number)
      .catch(() => null);
    // Navigated to another PR (or it changed underneath us) meanwhile
    if (!updatedPR || this.state.pr.number !== pr.number) return false;
    this.set({ pr: updatedPR });
    // e.g. after "Update branch": checks and commits belong to the old head
    if (updatedPR.head.sha !== pr.head.sha) void this.loadPRData();
    return updatedPR.mergeable === null;
  };

  /**
   * Background poll for changes made elsewhere (merged, retitled, pushed,
   * commented). Cheap when nothing changed: one conditional PR request.
   */
  refreshPR = async (): Promise<void> => {
    const { owner, repo, pr } = this.state;
    if (this.memory.signal.aborted) return;
    const key = cacheKeys.pr(owner, repo, pr.number);
    this.github.invalidateCache((k) => k === key);
    const updatedPR = await this.github
      .getPR(owner, repo, pr.number)
      .catch(() => null);
    if (!updatedPR || this.memory.signal.aborted) return;
    // Navigated to another PR, or an action already applied a newer copy
    if (this.state.pr !== pr) return;
    if (updatedPR.updated_at === pr.updated_at) return;
    // Timeline, reviews, threads and checks may all have moved with it
    this.github.invalidateCache(`pr:${owner}/${repo}/${pr.number}`);
    this.set({ pr: updatedPR });
    void this.github.fetchPRChecks(owner, repo, pr.number);
    // New commits: the diff and viewed state belong to the old head
    const headMoved = updatedPR.head.sha !== pr.head.sha;
    if (headMoved) void this.syncViewed();
    await Promise.all([
      headMoved ? this.reloadFiles(updatedPR) : null,
      this.loadPRData(),
    ]);
  };

  private reloadFiles = async (pr: PullRequest): Promise<void> => {
    const { owner, repo } = this.state;
    const files = await this.github
      .getPRFiles(owner, repo, pr.number)
      .then((files) => this.github.recoverPRFilePatches(owner, repo, pr, files))
      .catch(() => null);
    if (files && this.state.pr === pr) this.replaceFiles(files);
  };

  /**
   * Re-read auto-merge state. A scheduled request that disappears means
   * GitHub merged the PR (or dropped the request), so reload the PR too.
   */
  private refreshAutoMerge = async (): Promise<void> => {
    const { owner, repo, pr, autoMerge: before } = this.state;
    const autoMerge = await this.github
      .getAutoMergeState(owner, repo, pr.number)
      .catch(() => null);
    if (!autoMerge) return;
    this.set({ autoMerge });
    if (!before?.request || autoMerge.request) return;

    this.github.invalidateCache(`pr:${owner}/${repo}/${pr.number}`);
    const [updatedPR, updatedTimeline] = await Promise.all([
      this.github.getPR(owner, repo, pr.number),
      this.github
        .getPRTimeline(owner, repo, pr.number)
        .catch(() => [] as TimelineEvent[]),
    ]);
    this.set({ pr: updatedPR, timeline: updatedTimeline });
  };

  /**
   * Schedule (or cancel) GitHub's auto-merge for the selected merge method.
   */
  setAutoMerge = async (enabled: boolean): Promise<void> => {
    const { owner, repo, pr, autoMerge, mergeMethod } = this.state;
    if (!autoMerge) return;

    this.set({ updatingAutoMerge: true, mergeError: null });
    try {
      if (enabled) {
        await this.github.enableAutoMerge(autoMerge.pullRequestId, mergeMethod);
      } else {
        await this.github.disableAutoMerge(autoMerge.pullRequestId);
      }
      this.github.invalidateCache(`pr:${owner}/${repo}/${pr.number}:timeline`);
      const [next, timeline] = await Promise.all([
        this.github.getAutoMergeState(owner, repo, pr.number),
        this.github
          .getPRTimeline(owner, repo, pr.number)
          .catch(() => this.state.timeline),
      ]);
      this.set({ autoMerge: next, timeline, updatingAutoMerge: false });
    } catch (e) {
      this.set({
        mergeError:
          e instanceof Error ? e.message : "Failed to update auto-merge",
        updatingAutoMerge: false,
      });
    }
  };

  /**
   * Rename the PR. Optimistic: the new title shows immediately and is
   * rolled back if GitHub rejects it.
   */
  updateTitle = async (title: string): Promise<boolean> => {
    const { owner, repo, pr } = this.state;
    const next = title.trim();
    if (!next || next === pr.title) return true;

    this.set({ pr: { ...pr, title: next } });

    try {
      await this.github.updatePRTitle(owner, repo, pr.number, next);
      this.invalidatePRCaches(owner, repo, pr.number);

      // Renaming creates a timeline event
      this.github
        .getPRTimeline(owner, repo, pr.number)
        .then((timeline) => this.set({ timeline }))
        .catch(() => {});

      return true;
    } catch (e) {
      console.error("Failed to update PR title:", e);
      if (this.state.pr.title === next) {
        this.set({ pr: { ...this.state.pr, title: pr.title } });
      }
      return false;
    }
  };

  /**
   * Close the PR
   */
  closePR = async (): Promise<boolean> => {
    const { owner, repo, pr } = this.state;

    this.set({ closingPR: true });

    try {
      // 1. Request GitHub to close PR
      await this.github.closePR(owner, repo, pr.number);

      // 2. Invalidate all PR-related caches FIRST
      this.invalidatePRCaches(owner, repo, pr.number);

      // 3. Update with LATEST state
      this.set({
        pr: { ...this.state.pr, state: "closed" as const },
        closingPR: false,
      });

      // 4. Refetch timeline in background (close creates event)
      this.github
        .getPRTimeline(owner, repo, pr.number)
        .then((timeline) => this.set({ timeline }))
        .catch(() => {});

      return true;
    } catch (e) {
      console.error("Failed to close PR:", e);
      this.set({ closingPR: false });
      return false;
    }
  };

  /**
   * Reopen the PR
   */
  reopenPR = async (): Promise<boolean> => {
    const { owner, repo, pr } = this.state;

    this.set({ reopeningPR: true });

    try {
      // 1. Request GitHub to reopen PR
      await this.github.reopenPR(owner, repo, pr.number);

      // 2. Invalidate all PR-related caches FIRST
      this.invalidatePRCaches(owner, repo, pr.number);

      // 3. Update with LATEST state
      this.set({
        pr: { ...this.state.pr, state: "open" as const },
        reopeningPR: false,
      });

      // 4. Refetch timeline in background (reopen creates event)
      this.github
        .getPRTimeline(owner, repo, pr.number)
        .then((timeline) => this.set({ timeline }))
        .catch(() => {});

      return true;
    } catch (e) {
      console.error("Failed to reopen PR:", e);
      this.set({ reopeningPR: false });
      return false;
    }
  };

  /**
   * Delete the head branch
   */
  deleteBranch = async (): Promise<boolean> => {
    const { owner, repo, pr } = this.state;
    if (isForkPR(pr)) return false;

    this.set({ deletingBranch: true });

    try {
      await this.github.deleteBranch(owner, repo, pr.head.ref);

      // Refetch timeline to show delete event
      const updatedTimeline = await this.github
        .getPRTimeline(owner, repo, pr.number)
        .catch(() => [] as TimelineEvent[]);

      this.set({
        branchDeleted: true,
        timeline: updatedTimeline,
        deletingBranch: false,
      });

      return true;
    } catch (e) {
      console.error("Failed to delete branch:", e);
      this.set({ deletingBranch: false });
      return false;
    }
  };

  /**
   * Restore a deleted branch
   */
  restoreBranch = async (): Promise<boolean> => {
    const { owner, repo, pr } = this.state;
    if (isForkPR(pr)) return false;

    this.set({ restoringBranch: true });

    try {
      await this.github.restoreBranch(owner, repo, pr.head.ref, pr.head.sha);

      // Refetch timeline to show restore event
      const updatedTimeline = await this.github
        .getPRTimeline(owner, repo, pr.number)
        .catch(() => [] as TimelineEvent[]);

      this.set({
        branchDeleted: false,
        timeline: updatedTimeline,
        restoringBranch: false,
      });

      return true;
    } catch (e) {
      console.error("Failed to restore branch:", e);
      this.set({ restoringBranch: false });
      return false;
    }
  };

  /**
   * Invalidate all caches for a PR (main PR + all related data)
   */
  private invalidatePRCaches(owner: string, repo: string, prNumber: number) {
    // Invalidate all PR-related caches (using pattern matching)
    this.github.invalidateCache(`pr:${owner}/${repo}/${prNumber}`);
  }

  /**
   * Convert PR to draft
   */
  convertToDraft = async (): Promise<boolean> => {
    const { owner, repo, pr } = this.state;

    this.set({ convertingToDraft: true });

    try {
      // 1. Request GitHub to convert to draft
      await this.github.convertToDraft(owner, repo, pr.number);

      // 2. Invalidate all PR-related caches FIRST
      this.invalidatePRCaches(owner, repo, pr.number);

      // 3. Update with LATEST state
      this.set({
        pr: { ...this.state.pr, draft: true },
        convertingToDraft: false,
      });

      // 4. Refetch timeline in background (draft conversion creates event)
      this.github
        .getPRTimeline(owner, repo, pr.number)
        .then((timeline) => this.set({ timeline }))
        .catch(() => {});

      return true;
    } catch (e) {
      console.error("Failed to convert to draft:", e);
      this.set({ convertingToDraft: false });
      return false;
    }
  };

  /**
   * Mark PR ready for review
   */
  markReadyForReview = async (): Promise<boolean> => {
    const { owner, repo, pr } = this.state;

    this.set({ markingReady: true });

    try {
      // 1. Request GitHub to mark ready
      await this.github.markReadyForReview(owner, repo, pr.number);

      // 2. Invalidate all PR-related caches FIRST
      this.invalidatePRCaches(owner, repo, pr.number);

      // 3. Update with LATEST state
      this.set({
        pr: { ...this.state.pr, draft: false },
        markingReady: false,
      });

      // 4. Refetch timeline in background (ready for review creates event)
      this.github
        .getPRTimeline(owner, repo, pr.number)
        .then((timeline) => this.set({ timeline }))
        .catch(() => {});

      return true;
    } catch (e) {
      console.error("Failed to mark ready:", e);
      this.set({ markingReady: false });
      return false;
    }
  };

  /**
   * Approve workflow runs awaiting approval
   */
  approveWorkflows = async (): Promise<boolean> => {
    const { owner, repo, workflowRunsAwaitingApproval } = this.state;

    if (workflowRunsAwaitingApproval.length === 0) return true;

    this.set({ approvingWorkflows: true });

    try {
      // Track which workflows we're approving
      const approvedIds = workflowRunsAwaitingApproval.map((run) => run.id);
      for (const id of approvedIds) {
        this.recentlyApprovedWorkflowIds.add(id);
      }

      // Optimistically clear the UI
      this.set({ workflowRunsAwaitingApproval: [] });

      // Approve all workflow runs
      await Promise.all(
        approvedIds.map((id) => this.github.approveWorkflowRun(owner, repo, id))
      );

      // Refresh checks to get updated status
      await this.refreshChecks();

      this.set({ approvingWorkflows: false });
      return true;
    } catch (e) {
      console.error("Failed to approve workflows:", e);
      // On error, clear tracking and refresh to restore actual state
      this.recentlyApprovedWorkflowIds.clear();
      await this.refreshChecks();
      this.set({ approvingWorkflows: false });
      return false;
    }
  };

  /**
   * Bring the head branch up to date with the base by merging or rebasing.
   * Throws so the caller can show GitHub's reason on failure.
   */
  updateBranch = async (method: UpdateBranchMethod): Promise<void> => {
    const { owner, repo, pr, autoMerge } = this.state;
    if (!autoMerge) throw new Error("Pull request state not loaded");

    await this.github.updateBranch(
      owner,
      repo,
      pr.number,
      autoMerge.pullRequestId,
      pr.head.sha,
      method
    );
    // GitHub applies the update asynchronously, so a re-read can still
    // report the branch as behind; trust the mutation instead.
    this.set({ autoMerge: { ...autoMerge, canUpdateBranch: false } });

    const updatedPR = await this.github
      .getPR(owner, repo, pr.number)
      .catch(() => null);
    if (updatedPR) this.set({ pr: updatedPR });
  };

  // ---------------------------------------------------------------------------
  // State Setters (for component updates)
  // ---------------------------------------------------------------------------

  setConversation = (conversation: IssueComment[]) => {
    this.set({ conversation });
  };

  addConversationComment = (comment: IssueComment) => {
    this.set({ conversation: [...this.state.conversation, comment] });
  };

  setReviewThreads = (threads: ReviewThread[]) => {
    this.set({
      reviewThreads: threads,
      comments: enrichCommentsWithThreads(this.state.comments, threads),
    });
  };

  updateReviewThread = (
    threadId: string,
    updater: (thread: ReviewThread) => ReviewThread
  ) => {
    this.set({
      reviewThreads: this.state.reviewThreads.map((t) =>
        t.id === threadId ? updater(t) : t
      ),
    });
  };
}

// ============================================================================
// Context
// ============================================================================

const PRReviewContext = createContext<PRReviewStore | null>(null);

// ============================================================================
// Provider
// ============================================================================

interface PRReviewProviderProps {
  github: GitHubStore;
  pr: PullRequest;
  files: PullRequestFile[];
  comments: ReviewComment[];
  owner: string;
  repo: string;
  children: ReactNode;
}

export function PRReviewProvider({
  github,
  pr,
  files,
  comments,
  owner,
  repo,
  children,
}: PRReviewProviderProps) {
  // Create store once and keep it stable
  const storeRef = useRef<PRReviewStore | null>(null);
  if (!storeRef.current) {
    storeRef.current = new PRReviewStore(github, {
      pr,
      files,
      comments,
      owner,
      repo,
      // Comes from the review threads query in loadPRData
      viewerPermission: null,
    });
  }

  // Load PR data after store creation
  useEffect(() => {
    storeRef.current?.loadPRData();
    void storeRef.current?.syncViewed();
  }, []);

  // Sync PR and files from props: the page may first render a cached copy
  // and swap in fresh data (or rebuilt patches) once it arrives.
  const loadedHeadSha = useRef(pr.head.sha);
  useEffect(() => {
    const store = storeRef.current;
    if (!store || store.getSnapshot().pr === pr) return;
    store.setPr(pr);
    // Commits and checks belong to the head commit; reload them if it moved
    if (loadedHeadSha.current !== pr.head.sha) {
      loadedHeadSha.current = pr.head.sha;
      store.loadPRData();
      void store.syncViewed();
    }
  }, [pr]);

  // Pick up changes made elsewhere while this PR is on screen. Merged is
  // final, so polling stops there.
  const merged = useSyncExternalStore(
    storeRef.current.subscribe,
    () => storeRef.current!.getSnapshot().pr.merged
  );
  useEffect(() => {
    if (merged) return;
    const store = storeRef.current!;
    const refresh = () => {
      if (document.visibilityState === "visible") void store.refreshPR();
    };
    const interval = setInterval(refresh, 30_000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(interval);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [merged]);

  useEffect(() => {
    storeRef.current?.replaceFiles(files);
  }, [files]);

  // Sync comments from props (for when they're refreshed from server)
  useEffect(() => {
    storeRef.current?.setComments(comments);
  }, [comments]);

  // Extract relevant users for @mention suggestions
  // Priority: PR participants (author, reviewers, assignees, commenters)
  const suggestedUsers = useMemo(() => {
    const seen = new Set<string>();
    const users: MentionUser[] = [];

    const addUser = (
      login: string | undefined,
      avatar_url: string | undefined
    ) => {
      if (!login || seen.has(login.toLowerCase())) return;
      seen.add(login.toLowerCase());
      users.push({
        login,
        avatar_url: avatar_url || `https://github.com/${login}.png`,
      });
    };

    // PR author first
    if (pr.user) {
      addUser(pr.user.login, pr.user.avatar_url);
    }

    // Assignees
    for (const assignee of pr.assignees || []) {
      addUser(assignee.login, assignee.avatar_url);
    }

    // Requested reviewers (can be users or teams)
    for (const reviewer of pr.requested_reviewers || []) {
      if ("login" in reviewer) {
        addUser(reviewer.login, reviewer.avatar_url);
      }
    }

    // Commenters (from review comments)
    for (const comment of comments) {
      if (comment.user) {
        addUser(comment.user.login, comment.user.avatar_url);
      }
    }

    return users;
  }, [pr, comments]);

  return (
    <PRReviewContext.Provider value={storeRef.current}>
      <MentionSuggestionsProvider
        suggestedUsers={suggestedUsers}
        owner={owner}
        repo={repo}
      >
        {children}
      </MentionSuggestionsProvider>
    </PRReviewContext.Provider>
  );
}

// ============================================================================
// Base Hooks
// ============================================================================

function useStore(): PRReviewStore {
  const store = useContext(PRReviewContext);
  if (!store) {
    throw new Error("useStore must be used within PRReviewProvider");
  }
  return store;
}

/**
 * Subscribe to a slice of state. Component only re-renders when the selected
 * value changes (using Object.is comparison).
 */
export function usePRReviewSelector<T>(selector: Selector<T>): T {
  const store = useStore();
  return useSyncExternalStore(
    store.subscribe,
    () => selector(store.getSnapshot()),
    () => selector(store.getSnapshot())
  );
}

/**
 * Get the store directly for accessing actions or reading state imperatively.
 * The store reference is stable and never changes.
 */
export function usePRReviewStore(): PRReviewStore {
  return useStore();
}

// ============================================================================
// Utility
// ============================================================================

export function getTimeAgo(date: Date): string {
  const seconds = Math.floor((Date.now() - date.getTime()) / 1000);

  if (seconds < 60) return "just now";
  if (seconds < 3600) return `${Math.floor(seconds / 60)}m ago`;
  if (seconds < 86400) return `${Math.floor(seconds / 3600)}h ago`;
  if (seconds < 604800) return `${Math.floor(seconds / 86400)}d ago`;
  return date.toLocaleDateString();
}

export { useCommentsByFile } from "./useCommentsByFile";
export { usePendingCommentCountsByFile } from "./usePendingCommentCountsByFile";
export { useCommentCountsByFile } from "./useCommentCountsByFile";
export { useCurrentFile } from "./useCurrentFile";
export { useCurrentDiff } from "./useCurrentDiff";
export { useIsCurrentFileLoading } from "./useIsCurrentFileLoading";
export {
  useCurrentFileComments,
  useCurrentFileResolvedCount,
} from "./useCurrentFileComments";
export { useCurrentFilePendingComments } from "./useCurrentFilePendingComments";
export { useSelectionRange } from "./useSelectionRange";
export { useIsLineFocused } from "./useIsLineFocused";
export { useIsLineInSelection } from "./useIsLineInSelection";
export { useSelectionBoundary } from "./useSelectionBoundary";
export { useIsLineCommenting } from "./useIsLineCommenting";
export { useIsLineInCommentingRange } from "./useIsLineInCommentingRange";
export { useIsLineInCommentRange } from "./useIsLineInCommentRange";
export { useSelectionState, type SelectionState } from "./useSelectionState";
export { useCommentingRange } from "./useCommentingRange";
export { useCommentRangeLookup } from "./useCommentRangeLookup";
export { useKeyboardNavigation } from "./useKeyboardNavigation";
export { useHashNavigation } from "./useHashNavigation";
export { useDiffLoader } from "./useDiffLoader";
export { useCurrentUserLoader } from "./useCurrentUserLoader";
export { usePendingReviewLoader } from "./usePendingReviewLoader";
export { useThreadActions } from "./useThreadActions";
export { useCommentActions } from "./useCommentActions";
export { useReviewActions } from "./useReviewActions";
export {
  useSkipBlockExpansion,
  SKIP_EXPAND_STEP,
  type ExpandDirection,
} from "./useSkipBlockExpansion";
export { useFileCopyActions } from "./useFileCopyActions";
