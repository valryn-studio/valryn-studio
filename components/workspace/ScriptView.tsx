"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Icon, ICON_STROKE } from "../ui/icons";
import { Inline, Markdown, parseMarkdown, plainText, type Block } from "../ui/Markdown";
import { Tabs } from "../ui/Tabs";
import { mediaRequestUrl, stillPreviewUrl } from "@/src/media/media-url";
import type { WorkspaceProject } from "./useWorkspaceData";
import { useT } from "@/src/i18n";
import { useUnsavedGuard } from "../ui/useUnsavedGuard";

export interface ScriptShot {
  id: string;
  folder?: string;
  duration_s: number;
  take_count?: number;
  opening_storyboard?: { file_path: string } | null;
  current_take?: { thumb_path?: string | null } | null;
}

/** Each shot by the number its folder carries, as scripts write it: `1.5` is `scenes/01-…/shots/05-…`. Two shots with one number are neither. */
export function shotsByNumber<T extends { folder?: string }>(shots: T[]): Map<string, T> {
  const found = new Map<string, T | null>();
  for (const shot of shots) {
    const parts = /^scenes\/0*(\d+)([a-z]?)(?![a-z0-9])[^/]*\/shots\/0*(\d+)([a-z]?)(?![a-z0-9])/i.exec(shot.folder ?? "");
    if (!parts) continue;
    const number = `${parts[1]}${parts[2]}.${parts[3]}${parts[4]}`.toLowerCase();
    found.set(number, found.has(number) ? null : shot);
  }
  return new Map([...found].filter((entry): entry is [string, T] => entry[1] !== null));
}

/** The shot number a line of the script opens with: `6.3`, or `06-03` as the folders write it (two digits each, so `3-5 people` and dates are not shots). */
export const shotNumberOf = (line: string) => {
  const text = plainText(line);
  const dotted = /^(\d+[a-z]?\.\d+[a-z]?)(?![\d.]*\w)(?!\s*s\b)/i.exec(text);
  if (dotted) return dotted[1].toLowerCase();
  const dashed = /^(\d{2}[a-z]?)-(\d{2}[a-z]?)(?![\d.]*\w)(?!-)(?!\s*s\b)/i.exec(text);
  return dashed ? `${dashed[1].replace(/^0/, "")}.${dashed[2].replace(/^0/, "")}`.toLowerCase() : null;
};

/** The first line of the script that names each shot: its row. Later mentions (its narration, a note) stay lines. */
export function shotLines<T extends { id: string }>(script: string, numbered: Map<string, T>): Map<string, T> {
  const lines = new Map<string, T>();
  const seen = new Set<string>();
  const take = (line: string) => {
    const number = shotNumberOf(line);
    const shot = number ? numbered.get(number) : undefined;
    if (!shot || seen.has(shot.id)) return;
    seen.add(shot.id);
    lines.set(line, shot);
  };
  const walk = (blocks: Block[]) => {
    for (const block of blocks) {
      if (block.kind === "heading") take(block.text);
      else if (block.kind === "list")
        for (const item of block.items) {
          take(item.text);
          walk(item.children);
        }
      else if (block.kind === "quote") walk(block.blocks);
    }
  };
  walk(parseMarkdown(script));
  return lines;
}

export function ScriptView({
  project,
  active,
  onSaved,
  shots = [],
  onOpenShot,
  shotHref,
}: {
  project: WorkspaceProject;
  active: boolean;
  onSaved: () => void;
  shots?: ScriptShot[];
  onOpenShot?: (id: string) => void;
  shotHref?: (id: string) => string | undefined;
}) {
  const t = useT();
  const [editing, setEditing] = useState<{ script: boolean; look: boolean }>({ script: false, look: false });
  const [text, setText] = useState(project.script_text ?? "");
  const [saved, setSaved] = useState(project.script_text ?? "");
  // null: this project has no folder, so there is no look.md to show.
  const [look, setLook] = useState<string | null>(null);
  const [savedLook, setSavedLook] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const draft = useRef(text);
  const baseline = useRef(saved);
  const lookDraft = useRef<string | null>(null);
  const lookBaseline = useRef<string | null>(null);

  useEffect(() => {
    const incoming = project.script_text ?? "";
    // Folder updates may arrive while typing. Preserve the user's draft.
    if (draft.current === baseline.current) {
      draft.current = incoming;
      baseline.current = incoming;
      setText(incoming);
      setSaved(incoming);
    }
  }, [project.script_text]);

  const loadLook = useCallback(async () => {
    try {
      const response = await fetch(`/api/projects/${project.id}/look`);
      if (response.status === 404) {
        lookDraft.current = lookBaseline.current = null;
        setLook(null);
        setSavedLook(null);
        return;
      }
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || t("script.loadLookFailed"));
      // The agent may edit look.md at any time. Preserve the user's draft.
      if (lookDraft.current === lookBaseline.current) {
        lookDraft.current = lookBaseline.current = data.look;
        setLook(data.look);
        setSavedLook(data.look);
      }
    } catch (err) {
      setError((err as Error).message);
    }
  }, [project.id, t]);

  useEffect(() => {
    if (active) void loadLook();
  }, [active, project, loadLook]);
  useEffect(() => {
    if (!active) return;
    const onFocus = () => {
      void loadLook();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [active, loadLook]);

  const scriptDirty = text !== saved;
  const lookDirty = look !== null && look !== savedLook;
  useUnsavedGuard(scriptDirty || lookDirty);

  /** One write at a time; what was typed meanwhile goes after it. */
  const running = useRef<Promise<void> | null>(null);
  /** Saves what differs from the text last read, against that text, so an edit by the agent is refused and never overwritten. */
  const commit = async (): Promise<void> => {
    while (running.current) await running.current;
    const script = draft.current !== baseline.current;
    const lookChanged = lookDraft.current !== null && lookDraft.current !== lookBaseline.current;
    if (!script && !lookChanged) return;
    const put = async (url: string, method: string, body: object, failed: string) => {
      const response = await fetch(url, { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || failed);
    };
    const write = async () => {
      setSaving(true);
      setError("");
      setMessage("");
      const errors: string[] = [];
      if (script) {
        const submitted = draft.current;
        try {
          await put(
            `/api/projects/${project.id}`,
            "PATCH",
            { script_text: submitted, expected_script: baseline.current },
            t("script.saveScriptFailed"),
          );
          baseline.current = submitted;
          setSaved(submitted);
        } catch (err) {
          errors.push((err as Error).message);
        }
      }
      if (lookChanged) {
        const submitted = lookDraft.current;
        try {
          await put(
            `/api/projects/${project.id}/look`,
            "PUT",
            { look: submitted, expected: lookBaseline.current ?? "" },
            t("script.saveLookFailed"),
          );
          lookBaseline.current = submitted;
          setSavedLook(submitted);
        } catch (err) {
          errors.push((err as Error).message);
        }
      }
      setSaving(false);
      if (errors.length) setError(errors.join(" "));
      else setMessage(t("common.saved"));
      if (errors.length < Number(script) + Number(lookChanged)) onSaved();
    };
    running.current = write().finally(() => {
      running.current = null;
    });
    await running.current;
  };
  // Leaving the page with the editor still focused saves too.
  const flush = useRef(commit);
  flush.current = commit;
  useEffect(() => () => void flush.current(), []);

  const numbered = useMemo(() => shotsByNumber(shots), [shots]);
  const rows = useMemo(() => shotLines(text, numbered), [text, numbered]);
  const shotRow = (line: string) => {
    const shot = rows.get(line);
    return shot ? <ShotRow shot={shot} line={line} href={shotHref?.(shot.id)} onOpen={onOpenShot} /> : null;
  };

  const editor =
    "flex-1 min-h-48 w-full resize-none rounded-block border border-hairline bg-surface-1 p-5 text-base leading-relaxed text-ink font-sans focus:outline-none focus:border-ink-faint";
  const label = "block text-2xs uppercase tracking-wider text-ink-dim";
  /** One document: read as a page, or its plain text in an editor. An empty one opens in the editor. */
  const pane = (which: "script" | "look", value: string, change: (next: string) => void) => {
    const name = t(which === "script" ? "script.title" : "script.look");
    const writing = editing[which] || !value.trim();
    const open = (next: boolean) => setEditing((current) => ({ ...current, [which]: next }));
    return (
      <>
        <div className="flex min-h-8 flex-none items-center justify-between gap-2">
          <h3 className={label}>{name}</h3>
          {value.trim() && (
            <Tabs
              label={name}
              tabs={[
                { value: "read", label: t("script.read") },
                { value: "edit", label: t("script.edit") },
              ]}
              value={writing ? "edit" : "read"}
              onChange={(next) => open(next === "edit")}
            />
          )}
        </div>
        {writing ? (
          <textarea
            aria-label={t(which === "script" ? "script.scriptAria" : "script.lookAria")}
            value={value}
            autoFocus={editing[which]}
            onFocus={() => {
              if (!editing[which]) open(true);
            }}
            onChange={(event) => {
              change(event.target.value);
              setMessage("");
            }}
            onBlur={() => void commit()}
            placeholder={t(which === "script" ? "script.placeholder" : "script.lookPlaceholder")}
            className={editor}
          />
        ) : (
          <div
            data-testid={`${which}-page`}
            title={t("script.clickToEdit")}
            className="flex-1 min-h-0 cursor-text overflow-y-auto rounded-block bg-surface-1 px-5 py-6 sm:px-8"
            onClick={(event) => {
              // A click opens the editor; selecting text to copy, or following a link or a shot, does not.
              if ((event.target as HTMLElement).closest("a, button") || !(window.getSelection()?.isCollapsed ?? true)) return;
              open(true);
            }}
          >
            <div className="mx-auto max-w-[75ch] pb-8">
              <Markdown text={value} item={which === "script" ? shotRow : undefined} />
            </div>
          </div>
        )}
      </>
    );
  };

  return (
    <section className="flex flex-1 flex-col min-h-0 p-6 gap-4 select-text">
      <div className="flex items-center justify-between gap-4">
        <h2 className="text-lg font-light text-ink">{t("script.title")}</h2>
        <span role="status" className="text-xs text-ink-dim">
          {saving ? t("common.saving") : scriptDirty || lookDirty ? t("common.unsavedChanges") : message}
        </span>
      </div>
      {error && (
        <p role="alert" className="text-xs text-fail">
          {error}
        </p>
      )}
      <div className="flex flex-1 min-h-0 flex-col xl:flex-row gap-4 overflow-y-auto xl:overflow-visible">
        <div className="flex flex-col gap-2 min-h-[60vh] xl:min-h-0 xl:flex-[3]">
          {pane("script", text, (next) => {
            draft.current = next;
            setText(next);
          })}
        </div>
        {look !== null && (
          <div className="flex flex-col gap-2 min-h-[40vh] xl:min-h-0 xl:flex-[2]">
            {pane("look", look, (next) => {
              lookDraft.current = next;
              setLook(next);
            })}
          </div>
        )}
      </div>
    </section>
  );
}

/** A shot of the film on its line of the script: its storyboard (or take), length and takes; a click opens the shot. */
function ShotRow({ shot, line, href, onOpen }: { shot: ScriptShot; line: string; href?: string; onOpen?: (id: string) => void }) {
  const t = useT();
  const thumb = shot.opening_storyboard?.file_path
    ? stillPreviewUrl(shot.opening_storyboard.file_path)
    : shot.current_take?.thumb_path
      ? mediaRequestUrl(shot.current_take.thumb_path)
      : null;
  return (
    <a
      href={href ?? "#"}
      onClick={(event) => {
        // A modified click follows the link to a new tab.
        if (!onOpen || event.metaKey || event.ctrlKey || event.shiftKey || event.button) return;
        event.preventDefault();
        onOpen(shot.id);
      }}
      className="flex items-start gap-4 rounded-block p-2 -mx-2 hover:bg-surface-2 cursor-pointer"
    >
      <span className="flex h-16 w-28 flex-none items-center justify-center overflow-hidden rounded-lg bg-surface-2">
        {thumb ? (
          <img src={thumb} alt="" loading="lazy" className="h-full w-full object-cover" />
        ) : (
          <Icon.film size={18} strokeWidth={ICON_STROKE} className="text-ink-faint" />
        )}
      </span>
      <span className="min-w-0 flex-1">
        <span className="block whitespace-pre-line break-words">
          <Inline text={line} />
        </span>
        <span className="block font-mono text-xs text-ink-dim">
          {t("script.shotLength", { seconds: shot.duration_s })} ·{" "}
          {t(shot.take_count === 1 ? "script.takes_one" : "script.takes_other", { count: shot.take_count ?? 0 })}
        </span>
      </span>
    </a>
  );
}
