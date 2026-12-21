import { expect, test } from "bun:test";
import { canBypassAllRulesets, mergeGatingRulesetIds } from "./ruleset-bypass";

test("mergeGatingRulesetIds ignores branch-lifecycle rules", () => {
  expect(
    mergeGatingRulesetIds([
      { type: "deletion", ruleset_id: 1 },
      { type: "non_fast_forward", ruleset_id: 1 },
      { type: "creation", ruleset_id: 2 },
      { type: "pull_request", ruleset_id: 3 },
      { type: "required_status_checks", ruleset_id: 3 },
      { type: "required_signatures", ruleset_id: 4 },
    ])
  ).toEqual([3, 4]);
});

test("canBypassAllRulesets requires bypass on every ruleset", () => {
  expect(canBypassAllRulesets([])).toBe(false);
  expect(
    canBypassAllRulesets([
      { current_user_can_bypass: "pull_requests_only" },
      { current_user_can_bypass: "always" },
      { current_user_can_bypass: "exempt" },
    ])
  ).toBe(true);
  expect(
    canBypassAllRulesets([
      { current_user_can_bypass: "always" },
      { current_user_can_bypass: "never" },
    ])
  ).toBe(false);
  expect(canBypassAllRulesets([{}])).toBe(false);
});
