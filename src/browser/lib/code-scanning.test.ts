import { expect, test } from "bun:test";
import {
  findAlertsAt,
  locationKey,
  resolveGitHubHref,
  snippetLines,
  stripLocationLinks,
  type CodeScanningAlert,
} from "./code-scanning";

const alert = (
  number: number,
  path: string,
  line: number,
  col: number
): CodeScanningAlert => ({
  number,
  state: "open",
  html_url: `https://github.com/o/r/security/code-scanning/${number}`,
  most_recent_instance: {
    location: {
      path,
      start_line: line,
      end_line: line,
      start_column: col,
      end_column: col + 5,
    },
  },
});

test("findAlertsAt matches annotations by location and stops paginating once all are found", async () => {
  const pages = [
    [alert(3, "a.cs", 10, 50), alert(2, "a.cs", 10, 1)],
    [alert(1, "b.cs", 4, 1)],
    [alert(0, "c.cs", 1, 1)],
  ];
  const requested: number[] = [];
  const annotations = [
    // Same line, different columns: distinct alerts
    {
      path: "a.cs",
      start_line: 10,
      end_line: 10,
      start_column: 1,
      end_column: 6,
    },
    {
      path: "b.cs",
      start_line: 4,
      end_line: 4,
      start_column: 1,
      end_column: 6,
    },
  ];
  const found = await findAlertsAt(
    annotations,
    async (page) => {
      requested.push(page);
      return pages[page - 1] ?? [];
    },
    2
  );
  expect(requested).toEqual([1, 2]);
  expect(found.get(locationKey(annotations[0]))?.number).toBe(2);
  expect(found.get(locationKey(annotations[1]))?.number).toBe(1);
});

test("findAlertsAt stops at the last short page when an annotation has no alert", async () => {
  const requested: number[] = [];
  const found = await findAlertsAt(
    [{ path: "x.cs", start_line: 1 }],
    async (page) => {
      requested.push(page);
      return page === 1 ? [alert(1, "a.cs", 1, 1)] : [];
    },
    2
  );
  expect(requested).toEqual([1]);
  expect(found.size).toBe(0);
});

test("stripLocationLinks keeps link text for numbered related-location links", () => {
  expect(
    stripLocationLinks(
      "Guards a sensitive [action](1), see [docs](https://x.y)."
    )
  ).toBe("Guards a sensitive action, see [docs](https://x.y).");
});

test("snippetLines marks hit lines and clamps to the file", () => {
  expect(snippetLines("a\nb\nc\nd", 1, 2, 1)).toEqual([
    { line: 1, text: "a", hit: true },
    { line: 2, text: "b", hit: true },
    { line: 3, text: "c", hit: false },
  ]);
});

test("resolveGitHubHref makes root-relative links absolute to github.com", () => {
  expect(resolveGitHubHref("/o/r/security/code-scanning?query=pr%3A1")).toBe(
    "https://github.com/o/r/security/code-scanning?query=pr%3A1"
  );
  expect(resolveGitHubHref("//cdn.example/x")).toBe("//cdn.example/x");
  expect(resolveGitHubHref("#anchor")).toBe("#anchor");
  expect(resolveGitHubHref("https://a.b/c")).toBe("https://a.b/c");
});
