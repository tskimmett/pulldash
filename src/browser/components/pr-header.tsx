import {
  GitPullRequest,
  GitMerge,
  Copy,
  Check,
  Menu,
  Pencil,
} from "lucide-react";
import {
  memo,
  useState,
  useCallback,
  useRef,
  useEffect,
  type ReactNode,
} from "react";
import { cn } from "../cn";
import { UserHoverCard } from "../ui/user-hover-card";
import type { PullRequest } from "@/api/types";

interface PRHeaderProps {
  pr: PullRequest;
  owner: string;
  repo: string;
  onToggleSidebar?: () => void;
  rightContent?: ReactNode;
  /** Override the line stats (e.g. when only a commit range is shown). */
  stats?: { additions: number; deletions: number };
  /** Renames the PR. Omit when the viewer can't edit the title. */
  onUpdateTitle?: (title: string) => Promise<boolean>;
}

export const PRHeader = memo(function PRHeader({
  pr,
  owner,
  repo,
  onToggleSidebar,
  rightContent,
  stats,
  onUpdateTitle,
}: PRHeaderProps) {
  const additions = stats?.additions ?? pr.additions;
  const deletions = stats?.deletions ?? pr.deletions;
  const stateIcon = pr.merged ? (
    <GitMerge className="w-3.5 h-3.5" />
  ) : pr.state === "open" ? (
    <GitPullRequest className="w-3.5 h-3.5" />
  ) : (
    <GitPullRequest className="w-3.5 h-3.5" />
  );

  const stateLabel = pr.merged
    ? "Merged"
    : pr.draft
      ? "Draft"
      : pr.state === "open"
        ? "Open"
        : "Closed";

  const stateBgColor = pr.merged
    ? "bg-purple-600"
    : pr.state === "open"
      ? pr.draft
        ? "bg-gray-600"
        : "bg-green-600"
      : "bg-red-600";

  return (
    <header className="border-b border-border shrink-0 bg-card/30">
      <div className="px-2 sm:px-4 py-2 flex items-center gap-1.5 sm:gap-3">
        {/* Mobile menu button */}
        {onToggleSidebar && (
          <button
            onClick={onToggleSidebar}
            className="p-1.5 rounded-md hover:bg-muted transition-colors md:hidden shrink-0"
            title="Toggle file list"
          >
            <Menu className="w-4 h-4" />
          </button>
        )}

        {/* State Badge */}
        <span
          className={cn(
            "inline-flex items-center gap-1 px-2 py-0.5 text-xs font-medium rounded-full text-white shrink-0",
            stateBgColor
          )}
        >
          {stateIcon}
          <span className="hidden xs:inline">{stateLabel}</span>
        </span>

        {/* Repo Link - hidden on smallest screens */}
        <a
          href={`https://github.com/${owner}/${repo}`}
          target="_blank"
          rel="noopener noreferrer"
          className="text-xs text-muted-foreground hover:text-blue-400 transition-colors font-mono shrink-0 hidden sm:inline"
        >
          {owner}/{repo}
        </a>

        {/* Title with author and branches inline */}
        <h1 className="text-sm font-medium truncate flex-1 min-w-0 flex items-center gap-2">
          {onUpdateTitle ? (
            <EditableTitle
              title={pr.title}
              number={pr.number}
              onSave={onUpdateTitle}
            />
          ) : (
            <span className="truncate">
              <span>{pr.title}</span>
              <span className="text-muted-foreground ml-1.5">#{pr.number}</span>
            </span>
          )}
          {/* External Link - moved here next to title */}
          <a
            href={`https://github.com/${owner}/${repo}/pull/${pr.number}`}
            target="_blank"
            rel="noopener noreferrer"
            className="text-muted-foreground hover:text-blue-400 transition-colors shrink-0 hidden md:inline"
            title="View on GitHub"
          >
            <GitHubMark className="w-4 h-4" />
          </a>
          <CopyUrlButton
            url={`https://github.com/${owner}/${repo}/pull/${pr.number}`}
          />
          {/* Author */}
          <UserHoverCard login={pr.user.login}>
            <div className="items-center gap-1.5 text-xs text-muted-foreground cursor-pointer hover:text-foreground transition-colors shrink-0 hidden md:flex">
              <img
                src={pr.user.avatar_url}
                alt={pr.user.login}
                className="w-5 h-5 rounded-full"
              />
              <span className="hidden lg:inline">{pr.user.login}</span>
            </div>
          </UserHoverCard>
          {/* Branch info */}
          <div className="text-[11px] text-muted-foreground font-mono hidden lg:flex items-center gap-1 shrink-0">
            <BranchBadge branch={pr.base.ref} />
            <span>←</span>
            <BranchBadge branch={pr.head.ref} />
          </div>
        </h1>

        {/* Right side info */}
        <div className="flex items-center gap-1.5 sm:gap-3 shrink-0">
          {/* Line diff stats */}
          <span className="text-xs hidden sm:inline">
            <span className="text-green-500">
              +{additions.toLocaleString()}
            </span>{" "}
            <span className="text-red-500">−{deletions.toLocaleString()}</span>
          </span>

          {/* Right content slot (e.g., Submit Review button) */}
          {rightContent}
        </div>
      </div>

      {/* Branch info on screens too narrow for the inline version */}
      <div className="lg:hidden px-2 sm:px-4 pb-2 -mt-0.5 text-[11px] text-muted-foreground font-mono flex items-center gap-1 min-w-0">
        <BranchBadge branch={pr.base.ref} />
        <span className="shrink-0">←</span>
        <BranchBadge branch={pr.head.ref} />
      </div>
    </header>
  );
});

// ============================================================================
// Editable Title
// ============================================================================

function EditableTitle({
  title,
  number,
  onSave,
}: {
  title: string;
  number: number;
  onSave: (title: string) => Promise<boolean>;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(title);
  const inputRef = useRef<HTMLInputElement>(null);
  // Enter/Escape unmount the input, which can fire a trailing blur.
  const doneRef = useRef(false);

  useEffect(() => {
    if (editing) inputRef.current?.select();
  }, [editing]);

  const startEditing = () => {
    setDraft(title);
    doneRef.current = false;
    setEditing(true);
  };

  const commit = () => {
    if (doneRef.current) return;
    doneRef.current = true;
    setEditing(false);
    void onSave(draft);
  };

  if (editing) {
    return (
      <input
        ref={inputRef}
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={commit}
        onKeyDown={(e) => {
          e.stopPropagation();
          if (e.key === "Enter") {
            e.preventDefault();
            commit();
          } else if (e.key === "Escape") {
            e.preventDefault();
            doneRef.current = true;
            setEditing(false);
          }
        }}
        aria-label="Pull request title"
        className="flex-1 min-w-0 px-1.5 py-0.5 -my-0.5 text-sm font-medium bg-background border border-border rounded focus:outline-none focus:ring-1 focus:ring-blue-500"
      />
    );
  }

  return (
    <span className="inline-flex items-center gap-1 min-w-0 group">
      <span className="truncate">
        <span onDoubleClick={startEditing}>{title}</span>
        <span className="text-muted-foreground ml-1.5">#{number}</span>
      </span>
      <button
        onClick={startEditing}
        className="p-0.5 rounded text-muted-foreground hover:text-blue-400 transition-colors shrink-0 md:opacity-0 md:group-hover:opacity-100 focus-visible:opacity-100"
        title="Edit title"
      >
        <Pencil className="w-3.5 h-3.5" />
      </button>
    </span>
  );
}

// ============================================================================
// Branch Badge with Copy Button
// ============================================================================

function CopyUrlButton({ url }: { url: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(() => {
    navigator.clipboard.writeText(url);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [url]);

  return (
    <button
      onClick={handleCopy}
      className="text-muted-foreground hover:text-blue-400 transition-colors shrink-0 hidden md:inline"
      title="Copy PR link"
    >
      {copied ? (
        <Check className="w-4 h-4 text-green-500" />
      ) : (
        <Copy className="w-4 h-4" />
      )}
    </button>
  );
}

function BranchBadge({ branch }: { branch: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = useCallback(() => {
    navigator.clipboard.writeText(branch);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  }, [branch]);

  return (
    <span className="inline-flex items-center gap-0.5 group min-w-0">
      <code className="px-1.5 py-0.5 bg-blue-500/20 text-blue-400 rounded truncate">
        {branch}
      </code>
      <button
        onClick={handleCopy}
        className="p-0.5 rounded text-muted-foreground hover:text-blue-400 hover:bg-blue-500/20 transition-colors lg:opacity-0 lg:group-hover:opacity-100 shrink-0"
        title="Copy branch name"
      >
        {copied ? (
          <Check className="w-3 h-3 text-green-500" />
        ) : (
          <Copy className="w-3 h-3" />
        )}
      </button>
    </span>
  );
}

function GitHubMark({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      className={className}
    >
      <path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
    </svg>
  );
}
