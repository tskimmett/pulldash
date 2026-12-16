import { useEffect, type MouseEvent, type RefObject } from "react";

export function symbolAt(text: string, offset: number): string | undefined {
  for (const match of text.matchAll(/[$\p{ID_Continue}]+/gu)) {
    if (match.index > offset) break;
    if (offset < match.index + match[0].length) {
      return /^[$_\p{ID_Start}]/u.test(match[0]) ? match[0] : undefined;
    }
  }
}

function clickedSymbol(code: Element, x: number, y: number) {
  const caret = document.caretPositionFromPoint?.(x, y);
  const fallback = caret ? null : document.caretRangeFromPoint?.(x, y);
  const node = caret?.offsetNode ?? fallback?.startContainer;
  const offset = caret?.offset ?? fallback?.startOffset;
  if (!(node instanceof Text) || offset === undefined || !code.contains(node))
    return;

  // The caret is the nearest insertion point. Check both adjacent characters
  // so the right half of a symbol works and trailing blank space doesn't.
  const range = document.createRange();
  for (const index of [offset, offset - 1]) {
    if (index < 0 || index >= node.length) continue;
    range.setStart(node, index);
    range.setEnd(node, index + 1);
    const rect = range.getBoundingClientRect();
    if (x < rect.left || x >= rect.right || y < rect.top || y >= rect.bottom)
      continue;

    // Syntax highlighting and inline edits can split a name across spans.
    range.selectNodeContents(code);
    range.setEnd(node, index);
    return symbolAt(code.textContent ?? "", range.toString().length);
  }
}

export function hasFindModifier(
  event: Pick<KeyboardEvent, "ctrlKey" | "metaKey" | "shiftKey" | "altKey">
) {
  return (event.ctrlKey || event.metaKey) && !event.shiftKey && !event.altKey;
}

export function useFindSymbolCursor(container: RefObject<HTMLElement | null>) {
  useEffect(() => {
    const update = (event: KeyboardEvent | PointerEvent) => {
      container.current?.toggleAttribute(
        "data-find-symbol",
        hasFindModifier(event)
      );
    };
    const clear = () => container.current?.removeAttribute("data-find-symbol");
    window.addEventListener("keydown", update, true);
    window.addEventListener("keyup", update, true);
    // The modifier may already be held when the pointer enters the window.
    window.addEventListener("pointerover", update);
    window.addEventListener("blur", clear);
    return () => {
      window.removeEventListener("keydown", update, true);
      window.removeEventListener("keyup", update, true);
      window.removeEventListener("pointerover", update);
      window.removeEventListener("blur", clear);
    };
  }, [container]);
}

export function findSymbolOnClick(
  input: RefObject<HTMLInputElement | null>,
  open: (symbol: string) => void
) {
  return (event: MouseEvent) => {
    if (
      !hasFindModifier(event) ||
      event.button !== 0 ||
      !(event.target instanceof Element)
    )
      return;
    const code = event.target.closest("[data-find-code]");
    if (!code || window.getSelection()?.toString()) return;
    const symbol = clickedSymbol(code, event.clientX, event.clientY);
    if (!symbol) return;
    event.preventDefault();
    event.stopPropagation();
    open(symbol);
    requestAnimationFrame(() => input.current?.select());
  };
}
