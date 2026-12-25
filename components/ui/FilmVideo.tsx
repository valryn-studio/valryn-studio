"use client";

import React, { useEffect, useImperativeHandle, useRef } from "react";
import { holdMedia, releaseMedia } from "./media-hold";

/** A `<video>` for a long file: taken off the page, it stops downloading at once instead of holding a connection the next film needs. */
export function FilmVideo({ ref, src, ...props }: Omit<React.ComponentProps<"video">, "src"> & { src: string }) {
  const video = useRef<HTMLVideoElement>(null);
  useImperativeHandle(ref, () => video.current!, []);
  useEffect(() => {
    const el = video.current!;
    // Strict Mode runs this twice on one element, whose source the first cleanup took.
    holdMedia(el, src);
    return () => releaseMedia(el);
  }, [src]);
  return <video ref={video} src={src} {...props} />;
}
