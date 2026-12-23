"use client";

import React from "react";
import { stillPreviewUrl } from "@/src/media/media-url";

interface Face {
  id: string;
  name: string;
  primary_thumb_path?: string | null;
  image_path?: string | null;
}

/** A character sheet has the head on its left and the figures beside it; any other still is centred. */
const isSheet = (path: string) => /\/sheet[^/]*$/.test(path);

/** Who is in it, as one row of round pictures; the name shows on hover. */
export function Faces({ people, max, size = "small" }: { people: Face[]; max: number; size?: "small" | "large" }) {
  if (!people.length) return null;
  const box = size === "large" ? "w-9 h-9 text-xs" : "w-5 h-5 text-2xs";
  const rest = people.slice(max);
  return (
    <ul className={`flex flex-none items-center ${size === "large" ? "-space-x-1.5" : "-space-x-1"}`}>
      {people.slice(0, max).map((person) => {
        const thumb = person.primary_thumb_path || person.image_path;
        return (
          <li
            key={person.id}
            title={person.name}
            className={`${box} pointer-events-auto flex-none overflow-hidden rounded-full border border-surface-1 bg-surface-2 flex items-center justify-center text-ink-dim`}
          >
            {thumb ? (
              <img
                src={stillPreviewUrl(thumb)}
                alt={person.name}
                loading="lazy"
                className={`h-full w-full object-cover ${isSheet(thumb) ? "object-left-top" : "object-top"}`}
              />
            ) : (
              <span aria-label={person.name}>{person.name.slice(0, 1)}</span>
            )}
          </li>
        );
      })}
      {rest.length > 0 && (
        <li title={rest.map((person) => person.name).join(", ")} className="pointer-events-auto pl-2.5 font-mono text-2xs text-ink-faint">
          +{rest.length}
        </li>
      )}
    </ul>
  );
}
