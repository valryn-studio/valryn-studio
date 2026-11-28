"use client";

import React, { useEffect, useRef, useState } from "react";

/**
 * A picture that is still loading shows a soft pulse in its place, then fades
 * in, so a frame on its way never reads as a frame with nothing in it. A
 * picture that fails stops the pulse; what to show then is the caller's.
 * It fills its positioned parent.
 */
export function LoadingImage({ className = "", alt = "", onLoad, onError, ...props }: React.ImgHTMLAttributes<HTMLImageElement>) {
  const [settled, setSettled] = useState(false);
  const img = useRef<HTMLImageElement>(null);
  useEffect(() => {
    // One already in the cache can finish before React listens for it.
    setSettled(Boolean(img.current?.complete && img.current.naturalWidth > 0));
  }, [props.src]);
  return (
    <>
      {!settled && <span data-loading className="pointer-events-none absolute inset-0 animate-pulse bg-surface-2/70" aria-hidden />}
      {/* eslint-disable-next-line @next/next/no-img-element -- a plain preview image; sizing is the server's */}
      <img
        ref={img}
        {...props}
        alt={alt}
        onLoad={(event) => { setSettled(true); onLoad?.(event); }}
        onError={(event) => { setSettled(true); onError?.(event); }}
        // A caller's own transition (a hover zoom) is kept and must name opacity; else the fade is the only one.
        className={`${className} ${/\btransition/.test(className) ? "" : "transition-opacity duration-300"} ${settled ? "opacity-100" : "opacity-0"}`}
      />
    </>
  );
}
