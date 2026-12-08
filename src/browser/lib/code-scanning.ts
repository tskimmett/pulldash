/** GitHub's own code scanning app; its check runs report code-scanning alerts. */
export const CODE_SCANNING_APP_SLUG = "github-advanced-security";

export type DismissReason = "false positive" | "won't fix" | "used in tests";

export const DISMISS_REASONS: { value: DismissReason; label: string }[] = [
  { value: "false positive", label: "False positive" },
  { value: "won't fix", label: "Won't fix" },
  { value: "used in tests", label: "Used in tests" },
];

type Location = {
  path?: string;
  start_line?: number;
  end_line?: number;
  start_column?: number | null;
  end_column?: number | null;
};

/** The subset of a code-scanning alert the UI needs. */
export type CodeScanningAlert = {
  number: number;
  state: string | null;
  html_url: string;
  dismissed_reason?: string | null;
  most_recent_instance: { location?: Location };
};

/**
 * Key an annotation or alert location. A code-scanning check run emits one
 * annotation per alert at the alert's primary location, and columns tell
 * apart alerts that share a line.
 */
export function locationKey(loc: Location): string {
  return [
    loc.path,
    loc.start_line,
    loc.start_column ?? "",
    loc.end_line ?? loc.start_line,
    loc.end_column ?? "",
  ].join(":");
}

/**
 * Collect the alerts at `wanted` locations from pages of alerts (newest
 * first), stopping once every location has an alert so a PR with hundreds of
 * branch alerts usually costs one request.
 */
export async function findAlertsAt<T extends CodeScanningAlert>(
  wanted: Location[],
  fetchPage: (page: number) => Promise<T[]>,
  pageSize = 100
): Promise<Map<string, T>> {
  const remaining = new Set(wanted.map(locationKey));
  const found = new Map<string, T>();
  for (let page = 1; remaining.size > 0; page++) {
    const alerts = await fetchPage(page);
    for (const alert of alerts) {
      const key = locationKey(alert.most_recent_instance.location ?? {});
      if (remaining.delete(key)) found.set(key, alert);
    }
    if (alerts.length < pageSize) break;
  }
  return found;
}

/**
 * Code-scanning messages link related locations as `[text](n)`, which only
 * resolve on GitHub. Keep the text.
 */
export function stripLocationLinks(message: string): string {
  return message.replace(/\[([^\]]*)\]\(\d+\)/g, "$1");
}

/** Lines around [start, end] (1-based), clamped to the file. */
export function snippetLines(
  content: string,
  start: number,
  end: number,
  context = 2
): { line: number; text: string; hit: boolean }[] {
  const lines = content.split("\n");
  const from = Math.max(1, start - context);
  const to = Math.min(lines.length, Math.max(start, end) + context);
  const out: { line: number; text: string; hit: boolean }[] = [];
  for (let n = from; n <= to; n++) {
    out.push({
      line: n,
      text: lines[n - 1],
      hit: n >= start && n <= Math.max(start, end),
    });
  }
  return out;
}

/**
 * Check-run summaries link root-relative to github.com (e.g. CodeQL's
 * "View all branch alerts"). Make them absolute so they don't resolve
 * against this app.
 */
export function resolveGitHubHref(href: string | undefined) {
  if (href && href.startsWith("/") && !href.startsWith("//")) {
    return `https://github.com${href}`;
  }
  return href;
}
