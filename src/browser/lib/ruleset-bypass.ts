// Rules that only restrict creating, deleting, or force-pushing a branch
// never block a PR merge, so they don't need to be bypassable.
const NON_MERGE_RULES = new Set(["creation", "deletion", "non_fast_forward"]);

const CAN_BYPASS = new Set(["always", "pull_requests_only", "exempt"]);

/** Ruleset IDs whose rules on a branch can block merging a PR into it. */
export function mergeGatingRulesetIds(
  rules: Array<{ type: string; ruleset_id?: number }>
): number[] {
  const ids = new Set<number>();
  for (const rule of rules) {
    if (rule.ruleset_id !== undefined && !NON_MERGE_RULES.has(rule.type)) {
      ids.add(rule.ruleset_id);
    }
  }
  return [...ids];
}

/**
 * Whether the viewer may merge past every merge-gating ruleset. GitHub's
 * viewerCanMergeAsAdmin covers classic branch protection only; ruleset
 * bypass is reported per ruleset as current_user_can_bypass.
 */
export function canBypassAllRulesets(
  rulesets: Array<{ current_user_can_bypass?: string }>
): boolean {
  return (
    rulesets.length > 0 &&
    rulesets.every((r) => CAN_BYPASS.has(r.current_user_can_bypass ?? ""))
  );
}
