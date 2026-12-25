import { useEffect, type RefObject } from "react";

/*
  Media elements loaded only while they are needed. A browser gives one site
  six connections, and an element removed from the page keeps downloading on
  its own until it is collected, so whatever plays next waits behind files
  nobody is watching. Letting go of the source frees the connection at once.
*/

/** Load `src` in an element, unless it holds it already. */
export function holdMedia(el: HTMLMediaElement | HTMLImageElement, src: string) {
  if (el.getAttribute("src") !== src) el.setAttribute("src", src);
}

/** Drop an element's file and the request behind it. */
export function releaseMedia(el: HTMLMediaElement | HTMLImageElement) {
  if (!el.hasAttribute("src")) return;
  if (el instanceof HTMLMediaElement) el.pause();
  el.removeAttribute("src");
  if (el instanceof HTMLMediaElement) el.load();
}

/** Release the element when its component goes away. For a source set by hand (holdMedia), or an element that never changes its file. */
export function useReleaseOnUnmount(ref: RefObject<HTMLMediaElement | HTMLImageElement | null>) {
  useEffect(() => {
    const el = ref.current;
    return () => {
      if (el) releaseMedia(el);
    };
  }, [ref]);
}
