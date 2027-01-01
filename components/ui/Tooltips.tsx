"use client";

import { useEffect } from "react";

const DELAY_MS = 350;
/** Moving on to the next control this soon shows its tooltip at once. */
const WARM_MS = 400;

/**
 * Draws every `title` in the app as Valryn's own tooltip, sooner than the
 * browser would, on hover and on keyboard focus. Mounted once, in the layout:
 * components only write `title`. The attribute is emptied while the pointer is
 * on its element, so the browser does not draw a second one, and put back after.
 */
export function Tooltips() {
  useEffect(() => {
    const tip = document.createElement("div");
    tip.setAttribute("role", "tooltip");
    tip.setAttribute("popover", "manual");
    tip.className =
      "pointer-events-none fixed inset-auto m-0 max-w-xs whitespace-pre-line break-words rounded-lg border border-hairline bg-surface-2 px-2 py-1 text-2xs text-ink shadow-lg";
    document.body.append(tip);

    let owner: Element | null = null;
    let text = "";
    let named = false;
    let shown = false;
    let hiddenAt = -Infinity;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const hide = () => {
      clearTimeout(timer);
      if (shown) {
        tip.hidePopover?.();
        hiddenAt = performance.now();
      }
      shown = false;
    };
    const release = () => {
      hide();
      if (owner) {
        // One React wrote or removed meanwhile is newer.
        if (owner.getAttribute("title") === "") owner.setAttribute("title", text);
        if (named) owner.removeAttribute("aria-label");
      }
      owner = null;
      named = false;
    };
    const show = (x: number | null, y: number) => {
      if (!owner?.isConnected) return release();
      tip.textContent = text;
      tip.showPopover?.();
      shown = true;
      const box = owner.getBoundingClientRect();
      const size = tip.getBoundingClientRect();
      // A control's tooltip hangs under it; a large card's follows the pointer.
      const large = x !== null && (box.height > 80 || box.width > 400);
      const below = large ? y + 18 : box.bottom + 6;
      const above = large ? y - 6 - size.height : box.top - 6 - size.height;
      const left = (large ? x! : box.left + box.width / 2) - size.width / 2;
      tip.style.left = `${Math.max(6, Math.min(left, innerWidth - size.width - 6))}px`;
      tip.style.top = `${Math.max(6, below + size.height > innerHeight - 6 ? above : below)}px`;
    };
    const enter = (target: EventTarget | null, x: number | null, y: number) => {
      const el = target instanceof Element ? target : null;
      // An open dropdown's list is inside it: its tooltip would cover the options.
      const found = el?.closest("option") ? null : (el?.closest("[title]") ?? null);
      // Still inside the same one, whose title is emptied.
      if (found && found === owner && !found.getAttribute("title")) return;
      release();
      const words = found?.getAttribute("title");
      if (!found || !words) return;
      owner = found;
      text = words;
      // An icon named only by its title keeps its name.
      named = !found.hasAttribute("aria-label") && !found.hasAttribute("aria-labelledby") && !found.textContent?.trim();
      if (named) found.setAttribute("aria-label", words);
      found.setAttribute("title", "");
      timer = setTimeout(() => show(x, y), performance.now() - hiddenAt < WARM_MS ? 0 : DELAY_MS);
    };

    const over = (event: PointerEvent) => {
      if (event.pointerType !== "touch") enter(event.target, event.clientX, event.clientY);
    };
    const focus = (event: FocusEvent) => {
      if (event.target instanceof Element && event.target.matches(":focus-visible")) enter(event.target, null, 0);
    };
    const key = (event: KeyboardEvent) => {
      if (event.key === "Escape") hide();
    };
    const events: Array<[string, (event: any) => void]> = [
      ["pointerover", over],
      ["pointerdown", hide],
      ["wheel", hide],
      ["dragstart", hide],
      ["focusin", focus],
      ["focusout", release],
      ["keydown", key],
    ];
    events.forEach(([name, run]) => document.addEventListener(name, run, { capture: true, passive: true }));
    document.documentElement.addEventListener("pointerleave", release);
    return () => {
      release();
      events.forEach(([name, run]) => document.removeEventListener(name, run, { capture: true }));
      document.documentElement.removeEventListener("pointerleave", release);
      tip.remove();
    };
  }, []);
  return null;
}
