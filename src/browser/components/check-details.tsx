import { useEffect, useState } from "react";
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  Clock,
  ExternalLink,
  EyeOff,
  Info,
  Loader2,
  MinusCircle,
  RotateCw,
  XCircle,
} from "lucide-react";
import { cn } from "../cn";
import { Markdown } from "../ui/markdown";
import {
  useGitHub,
  type CheckAnnotation,
  type CheckRun,
} from "../contexts/github";
import { usePRReviewSelector, usePRReviewStore } from "../contexts/pr-review";
import { checkRunKey, commitStatusKey } from "../lib/check-rerun";
import {
  CODE_SCANNING_APP_SLUG,
  DISMISS_REASONS,
  locationKey,
  snippetLines,
  stripLocationLinks,
  type CodeScanningAlert,
  type DismissReason,
} from "../lib/code-scanning";
import { hasStatus } from "../lib/conditional-requests";

type CommitStatus = {
  state: string;
  context: string;
  description: string | null;
  target_url: string | null;
};

function CheckRunIcon({ check }: { check: CheckRun }) {
  if (check.status !== "completed") {
    return <Clock className="w-4 h-4 text-yellow-500 animate-pulse" />;
  }
  switch (check.conclusion) {
    case "success":
      return <CheckCircle2 className="w-4 h-4 text-green-500" />;
    case "failure":
    case "timed_out":
      return <XCircle className="w-4 h-4 text-red-500" />;
    case "action_required":
      return <AlertCircle className="w-4 h-4 text-orange-500" />;
    default:
      return <MinusCircle className="w-4 h-4 text-muted-foreground" />;
  }
}

function ExternalLinkButton({ href, label }: { href: string; label: string }) {
  return (
    <a
      href={href}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 text-xs text-blue-400 hover:underline"
    >
      <ExternalLink className="w-3 h-3" />
      {label}
    </a>
  );
}

function RerunButton({
  check,
  onRerun,
}: {
  check: CheckRun;
  onRerun: (check: CheckRun) => Promise<void>;
}) {
  const [state, setState] = useState<"idle" | "running" | "error">("idle");
  const [error, setError] = useState<string | null>(null);

  return (
    <button
      type="button"
      disabled={state === "running"}
      title={error ?? "Re-run this check"}
      onClick={async (e) => {
        e.stopPropagation();
        setState("running");
        try {
          await onRerun(check);
          setState("idle");
        } catch (err) {
          setError(err instanceof Error ? err.message : "Failed to re-run");
          setState("error");
        }
      }}
      className={cn(
        "inline-flex items-center gap-1 px-2 py-0.5 text-xs rounded border border-border hover:bg-muted transition-colors shrink-0",
        state === "error" && "border-red-500/50 text-red-400"
      )}
    >
      {state === "running" ? (
        <Loader2 className="w-3 h-3 animate-spin" />
      ) : (
        <RotateCw className="w-3 h-3" />
      )}
      {state === "error" ? "Retry" : "Re-run"}
    </button>
  );
}

/** Snippets load on their own up to this many annotations; past it, on click. */
const AUTO_SNIPPET_LIMIT = 10;

function AnnotationSnippet({
  path,
  sha,
  start,
  end,
}: {
  path: string;
  sha: string;
  start: number;
  end: number;
}) {
  const memory = usePRReviewStore().memory;
  const github = useGitHub();
  const owner = usePRReviewSelector((s) => s.owner);
  const repo = usePRReviewSelector((s) => s.repo);
  const [content, setContent] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let cancelled = false;
    github
      .getFileContent(memory, owner, repo, path, sha)
      .then((text) => !cancelled && setContent(text))
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [memory, github, owner, repo, path, sha]);

  if (failed) {
    return <p className="text-muted-foreground">Couldn't load the code.</p>;
  }
  if (content === null) {
    return (
      <Loader2 className="w-3.5 h-3.5 animate-spin text-muted-foreground" />
    );
  }
  const lines = snippetLines(content, start, end);
  if (lines.length === 0) return null;
  const width = String(lines[lines.length - 1].line).length;
  return (
    <pre className="font-mono text-xs bg-muted/40 rounded border border-border overflow-x-auto py-1">
      {lines.map((l) => (
        <div
          key={l.line}
          className={cn("flex px-2", l.hit && "bg-yellow-500/15")}
        >
          <span
            className="select-none text-muted-foreground text-right pr-3 shrink-0"
            style={{ width: `${width + 2}ch` }}
          >
            {l.line}
          </span>
          <span className="whitespace-pre">{l.text}</span>
        </div>
      ))}
    </pre>
  );
}

function DismissAlertForm({
  alert,
  onDismissed,
  onCancel,
}: {
  alert: CodeScanningAlert;
  onDismissed: (alert: CodeScanningAlert) => void;
  onCancel: () => void;
}) {
  const github = useGitHub();
  const owner = usePRReviewSelector((s) => s.owner);
  const repo = usePRReviewSelector((s) => s.repo);
  const [reason, setReason] = useState<DismissReason>("false positive");
  const [comment, setComment] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  return (
    <form
      className="flex flex-wrap items-center gap-2 pt-1"
      onSubmit={async (e) => {
        e.preventDefault();
        setSaving(true);
        setError(null);
        try {
          onDismissed(
            await github.dismissCodeScanningAlert(
              owner,
              repo,
              alert.number,
              reason,
              comment.trim()
            )
          );
        } catch (err) {
          setError(
            hasStatus(err, 403)
              ? "Your token can't dismiss code scanning alerts."
              : err instanceof Error
                ? err.message
                : "Failed to dismiss"
          );
          setSaving(false);
        }
      }}
    >
      <select
        value={reason}
        onChange={(e) => setReason(e.target.value as DismissReason)}
        className="bg-background border border-border rounded px-1.5 py-0.5"
      >
        {DISMISS_REASONS.map((r) => (
          <option key={r.value} value={r.value}>
            {r.label}
          </option>
        ))}
      </select>
      <input
        value={comment}
        onChange={(e) => setComment(e.target.value)}
        placeholder="Comment (optional)"
        maxLength={280}
        className="flex-1 min-w-40 bg-background border border-border rounded px-1.5 py-0.5"
        autoFocus
      />
      <button
        type="submit"
        disabled={saving}
        className="inline-flex items-center gap-1 px-2 py-0.5 rounded border border-border hover:bg-muted"
      >
        {saving && <Loader2 className="w-3 h-3 animate-spin" />}
        Dismiss alert
      </button>
      <button
        type="button"
        onClick={onCancel}
        className="px-2 py-0.5 rounded text-muted-foreground hover:text-foreground"
      >
        Cancel
      </button>
      {error && <p className="w-full text-red-400">{error}</p>}
    </form>
  );
}

function AlertControls({
  alert,
  canDismiss,
  onChange,
}: {
  alert: CodeScanningAlert;
  canDismiss: boolean;
  onChange: (alert: CodeScanningAlert) => void;
}) {
  const [dismissing, setDismissing] = useState(false);
  const dismissed = alert.state === "dismissed";
  return (
    <>
      <div className="flex items-center gap-3">
        <ExternalLinkButton
          href={alert.html_url}
          label={`Alert #${alert.number}`}
        />
        {alert.state && alert.state !== "open" && (
          <span className="text-muted-foreground">
            {dismissed
              ? `Dismissed${alert.dismissed_reason ? ` (${alert.dismissed_reason})` : ""}`
              : alert.state === "fixed"
                ? "Fixed"
                : alert.state}
          </span>
        )}
        {canDismiss && alert.state === "open" && !dismissing && (
          <button
            type="button"
            onClick={() => setDismissing(true)}
            className="inline-flex items-center gap-1 text-muted-foreground hover:text-foreground"
          >
            <EyeOff className="w-3 h-3" />
            Dismiss
          </button>
        )}
      </div>
      {dismissing && (
        <DismissAlertForm
          alert={alert}
          onCancel={() => setDismissing(false)}
          onDismissed={(updated) => {
            setDismissing(false);
            onChange(updated);
          }}
        />
      )}
    </>
  );
}

function AnnotationItem({
  annotation: a,
  sha,
  autoSnippet,
  alert,
  canDismiss,
  onAlertChange,
}: {
  annotation: CheckAnnotation;
  sha: string;
  autoSnippet: boolean;
  alert: CodeScanningAlert | undefined;
  canDismiss: boolean;
  onAlertChange: (alert: CodeScanningAlert) => void;
}) {
  const store = usePRReviewStore();
  const inPR = usePRReviewSelector((s) =>
    s.files.some((f) => f.filename === a.path)
  );
  const [showCode, setShowCode] = useState(autoSnippet);
  const hasLine = a.start_line > 0;
  const location = `${a.path}${hasLine ? `:${a.start_line}` : ""}`;

  return (
    <div
      className={cn(
        "border-l-2 pl-3 py-1 text-xs space-y-1.5",
        alert && alert.state !== "open"
          ? "border-border opacity-70"
          : a.annotation_level === "failure"
            ? "border-red-500"
            : a.annotation_level === "warning"
              ? "border-yellow-500"
              : "border-blue-400"
      )}
    >
      <div className="flex items-center gap-1.5 text-muted-foreground">
        {a.annotation_level === "failure" ? (
          <XCircle className="w-3.5 h-3.5 text-red-500 shrink-0" />
        ) : a.annotation_level === "warning" ? (
          <AlertCircle className="w-3.5 h-3.5 text-yellow-500 shrink-0" />
        ) : (
          <Info className="w-3.5 h-3.5 text-blue-400 shrink-0" />
        )}
        {inPR ? (
          <button
            type="button"
            title="Open in diff"
            onClick={() => store.jumpToFileLine(a.path, a.start_line)}
            className="font-mono wrap-anywhere text-left text-blue-400 hover:underline"
          >
            {location}
          </button>
        ) : (
          <a
            href={a.blob_href + (hasLine ? `#L${a.start_line}` : "")}
            target="_blank"
            rel="noopener noreferrer"
            className="font-mono wrap-anywhere hover:underline"
          >
            {location}
          </a>
        )}
        {hasLine && !showCode && (
          <button
            type="button"
            onClick={() => setShowCode(true)}
            className="ml-1 hover:text-foreground"
          >
            Show code
          </button>
        )}
      </div>
      {a.title && <p className="font-medium">{a.title}</p>}
      {a.message && (
        <p className="font-mono whitespace-pre-wrap wrap-anywhere">
          {stripLocationLinks(a.message)}
        </p>
      )}
      {hasLine && showCode && (
        <AnnotationSnippet
          path={a.path}
          sha={sha}
          start={a.start_line}
          end={a.end_line}
        />
      )}
      {alert && (
        <AlertControls
          alert={alert}
          canDismiss={canDismiss}
          onChange={onAlertChange}
        />
      )}
    </div>
  );
}

function AnnotationList({
  check,
  canWrite,
}: {
  check: CheckRun;
  canWrite: boolean;
}) {
  const github = useGitHub();
  const [annotations, setAnnotations] = useState<CheckAnnotation[] | null>(
    null
  );
  const [alerts, setAlerts] = useState<Map<string, CodeScanningAlert>>(
    () => new Map()
  );
  const [failed, setFailed] = useState(false);
  const owner = usePRReviewSelector((s) => s.owner);
  const repo = usePRReviewSelector((s) => s.repo);
  const prNumber = usePRReviewSelector((s) => s.pr.number);
  const isCodeScanning = check.app?.slug === CODE_SCANNING_APP_SLUG;

  useEffect(() => {
    let cancelled = false;
    github
      .getCheckRunAnnotations(owner, repo, check.id)
      .then((list) => {
        if (cancelled) return;
        setAnnotations(list);
        if (!isCodeScanning || list.length === 0) return;
        // Alerts are a bonus (links, dismiss); annotations stand alone
        // when the token can't read code scanning.
        github
          .getCodeScanningAlertsForAnnotations(
            owner,
            repo,
            prNumber,
            check.name,
            list
          )
          .then((found) => !cancelled && setAlerts(found))
          .catch(() => {});
      })
      .catch(() => !cancelled && setFailed(true));
    return () => {
      cancelled = true;
    };
  }, [github, owner, repo, prNumber, check.id, check.name, isCodeScanning]);

  if (failed) {
    return (
      <p className="text-xs text-muted-foreground">
        Couldn't load annotations.
      </p>
    );
  }
  if (!annotations) {
    return <Loader2 className="w-4 h-4 animate-spin text-muted-foreground" />;
  }

  const autoSnippet = annotations.length <= AUTO_SNIPPET_LIMIT;
  return (
    <div className="space-y-3">
      {annotations.map((a, i) => {
        const key = locationKey(a);
        return (
          <AnnotationItem
            key={i}
            annotation={a}
            sha={check.head_sha}
            autoSnippet={autoSnippet}
            alert={alerts.get(key)}
            canDismiss={canWrite}
            onAlertChange={(updated) =>
              setAlerts((prev) => new Map(prev).set(key, updated))
            }
          />
        );
      })}
    </div>
  );
}

function CheckRunDetails({
  check,
  canWrite,
}: {
  check: CheckRun;
  canWrite: boolean;
}) {
  const { title, summary, text, annotations_count } = check.output;
  const providerUrl = check.details_url;
  const githubUrl = check.html_url;
  const hasOutput = !!(title || summary || text || annotations_count);

  return (
    <div className="px-3 pb-3 pl-10 space-y-3">
      {!hasOutput && (
        <p className="text-xs text-muted-foreground">
          This check didn't report any details.
        </p>
      )}
      {title && title !== check.name && (
        <p className="text-sm font-medium">{title}</p>
      )}
      {summary && (
        <div className="text-sm max-h-96 overflow-auto">
          <Markdown>{summary}</Markdown>
        </div>
      )}
      {annotations_count > 0 && (
        <div className="space-y-2">
          <p className="text-xs uppercase tracking-wide text-muted-foreground">
            Annotations
          </p>
          <AnnotationList check={check} canWrite={canWrite} />
        </div>
      )}
      {text && (
        <div className="text-sm max-h-96 overflow-auto">
          <Markdown>{text}</Markdown>
        </div>
      )}
      <div className="flex items-center gap-4">
        {providerUrl && (
          <ExternalLinkButton
            href={providerUrl}
            label={`View on ${check.app?.name ?? "provider"}`}
          />
        )}
        {githubUrl && githubUrl !== providerUrl && (
          <ExternalLinkButton href={githubUrl} label="View on GitHub" />
        )}
      </div>
    </div>
  );
}

export function CheckRunItem({
  check,
  expanded,
  onToggle,
  onRerun,
}: {
  check: CheckRun;
  expanded: boolean;
  onToggle: (key: string) => void;
  /** Omitted when the viewer can't write to the repository (also gates dismissing alerts). */
  onRerun?: (check: CheckRun) => Promise<void>;
}) {
  const key = checkRunKey(check.id);
  return (
    <div data-check-key={key}>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={() => onToggle(key)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggle(key);
          }
        }}
        className="flex items-center gap-3 p-3 hover:bg-card/30 cursor-pointer"
      >
        <CheckRunIcon check={check} />
        <span className="flex-1 min-w-0 text-sm wrap-anywhere">
          {check.name}
        </span>
        {onRerun && check.status === "completed" && (
          <RerunButton check={check} onRerun={onRerun} />
        )}
        <ChevronDown
          className={cn(
            "w-4 h-4 text-muted-foreground transition-transform shrink-0",
            expanded && "rotate-180"
          )}
        />
      </div>
      {expanded && <CheckRunDetails check={check} canWrite={!!onRerun} />}
    </div>
  );
}

export function StatusItem({
  status,
  expanded,
  onToggle,
}: {
  status: CommitStatus;
  expanded: boolean;
  onToggle: (key: string) => void;
}) {
  const key = commitStatusKey(status.context);
  const icon =
    status.state === "success" ? (
      <CheckCircle2 className="w-4 h-4 text-green-500" />
    ) : status.state === "failure" || status.state === "error" ? (
      <XCircle className="w-4 h-4 text-red-500" />
    ) : (
      <Clock className="w-4 h-4 text-yellow-500 animate-pulse" />
    );

  return (
    <div data-check-key={key}>
      <div
        role="button"
        tabIndex={0}
        aria-expanded={expanded}
        onClick={() => onToggle(key)}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggle(key);
          }
        }}
        className="flex items-center gap-3 p-3 hover:bg-card/30 cursor-pointer"
      >
        {icon}
        <span className="flex-1 min-w-0 text-sm wrap-anywhere">
          {status.context}
        </span>
        <ChevronDown
          className={cn(
            "w-4 h-4 text-muted-foreground transition-transform shrink-0",
            expanded && "rotate-180"
          )}
        />
      </div>
      {expanded && (
        <div className="px-3 pb-3 pl-10 space-y-2">
          <p className="text-sm text-muted-foreground">
            {status.description || "This status didn't report any details."}
          </p>
          {status.target_url && (
            <ExternalLinkButton href={status.target_url} label="View details" />
          )}
        </div>
      )}
    </div>
  );
}
