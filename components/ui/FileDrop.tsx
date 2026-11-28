"use client";

import React, { useRef, useState } from "react";
import { Icon, ICON_STROKE } from "./icons";

/**
 * Files dropped on a library. Only a drag carrying files counts, so moving a
 * card inside the page never shows the overlay, and the enter/leave count
 * keeps it up while the pointer crosses the children.
 */
export function useFileDrop(onFiles: (files: File[]) => void | Promise<void>) {
  const [dragging, setDragging] = useState(false);
  const targets = useRef(0);
  const carriesFiles = (e: React.DragEvent) => e.dataTransfer.types.includes("Files");

  const dropProps = {
    onDragEnter: (e: React.DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      targets.current++;
      setDragging(true);
    },
    onDragOver: (e: React.DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (e: React.DragEvent) => {
      if (!carriesFiles(e)) return;
      e.preventDefault();
      targets.current--;
      if (targets.current <= 0) {
        targets.current = 0;
        setDragging(false);
      }
    },
    onDrop: async (e: React.DragEvent) => {
      e.preventDefault();
      targets.current = 0;
      setDragging(false);
      if (e.dataTransfer.files && e.dataTransfer.files.length > 0) await onFiles(Array.from(e.dataTransfer.files));
    },
  };
  return { dragging, dropProps };
}

/** What a library shows over itself while files are dragged across it. */
export function FileDropOverlay({ title, hint }: { title: string; hint: string }) {
  return (
    <div className="absolute inset-0 z-50 bg-bg/90 backdrop-blur-md flex flex-col items-center justify-center p-6 border-2 border-dashed border-accent/60 rounded-2xl m-3 pointer-events-none transition-all animate-in fade-in duration-200">
      <div className="w-16 h-16 rounded-full bg-surface-2 border border-hairline flex items-center justify-center text-accent mb-3 animate-bounce shadow-lg">
        <Icon.upload size={26} strokeWidth={ICON_STROKE} />
      </div>
      <p className="text-sm font-medium text-ink">{title}</p>
      <p className="text-xs text-ink-dim mt-1">{hint}</p>
    </div>
  );
}
