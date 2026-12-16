import { expect, test } from "bun:test";
import { hasFindModifier, symbolAt } from "./find-symbol";

test("finds the clicked identifier within an expression", () => {
  const line = "obj.$café_2(42)";
  expect(symbolAt(line, 0)).toBe("obj");
  expect(symbolAt(line, 3)).toBeUndefined();
  expect(symbolAt(line, 4)).toBe("$café_2");
  expect(symbolAt(line, 10)).toBe("$café_2");
  expect(symbolAt(line, 11)).toBeUndefined();
  expect(symbolAt(line, 12)).toBeUndefined();
  expect(symbolAt("  _name", 1)).toBeUndefined();
});

test("the search cursor and click share the same modifier shortcut", () => {
  const keys = {
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    altKey: false,
  };
  expect(hasFindModifier(keys)).toBe(false);
  expect(hasFindModifier({ ...keys, ctrlKey: true })).toBe(true);
  expect(hasFindModifier({ ...keys, metaKey: true })).toBe(true);
  expect(hasFindModifier({ ...keys, ctrlKey: true, shiftKey: true })).toBe(
    false
  );
  expect(hasFindModifier({ ...keys, ctrlKey: true, altKey: true })).toBe(false);
});
