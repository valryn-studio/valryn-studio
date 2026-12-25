"use client";

import React from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { useT } from "@/src/i18n";
import type { DraftNote } from "./DraftsView";

/** What was said on a note, oldest first: the note, each reply and what the user sent back, then the reply that stands. The agent's replies sit in a box of their own under its name. */
export function NoteWords({ note }: { note: Pick<DraftNote, "text" | "reply" | "follow_ups"> }) {
  const t = useT();
  const asked = "whitespace-pre-wrap break-words text-xs text-ink";
  const reply = (text: string) => (
    <div className="space-y-0.5 rounded-md bg-bg p-2">
      <p className="flex items-center gap-1 text-2xs text-brass">
        <Icon.assistant size={12} strokeWidth={ICON_STROKE} />
        {t("drafts.agent")}
      </p>
      <p className="whitespace-pre-wrap break-words text-xs text-ink-dim">{text}</p>
    </div>
  );
  return (
    <>
      <p className={asked}>{note.text}</p>
      {note.follow_ups?.map((sent) => (
        <React.Fragment key={sent.at}>
          {sent.reply && reply(sent.reply)}
          <p className={asked}>{sent.text}</p>
        </React.Fragment>
      ))}
      {note.reply && reply(note.reply)}
    </>
  );
}
