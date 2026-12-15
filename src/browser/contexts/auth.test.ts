import { test, expect } from "bun:test";
import { hasRequiredScopes, isFineGrainedToken } from "./auth";

test("hasRequiredScopes: tokens need full repo", () => {
  expect(hasRequiredScopes("read:user, repo")).toBe(true);
  expect(hasRequiredScopes("public_repo, read:user")).toBe(false);
  expect(hasRequiredScopes(null)).toBe(false);
});

test("isFineGrainedToken tells token types apart", () => {
  expect(isFineGrainedToken("github_pat_x")).toBe(true);
  expect(isFineGrainedToken("ghp_x")).toBe(false);
});
