"use client";

import React, { useEffect, useState } from "react";
import { Icon, ICON_STROKE } from "../../ui/icons";
import { SearchField } from "../../ui/SearchField";
import { callOp } from "../../ui/ops";
import { DRAG_TYPE, type DraggedMedia } from "./TimelinePanel";
import { MotionCatalog, MotionThumb } from "./MotionCatalog";
import { useT } from "@/src/i18n";

/*
  The Motion tab of the media bin: the motion catalog's items that render as
  they are (blocks, and components that are compositions of their own),
  searched in English, with Browse for the whole catalog, and the overlays
  this project has rendered. Adding an item asks for its variables (and its
  photo, for one that shows a photo), then the editor copies it into a
  composition, renders it as a transparent overlay (free, on this machine)
  and lays it on a layer at the playhead.
*/

export interface MotionItem {
  name: string;
  title: string;
  description: string;
  duration_s: number | null;
  type: string;
  poster: string | null;
  preview: string | null;
  mountable: boolean;
  has_photo: boolean;
  variables: Array<{ id: string; type: string; label?: string; default?: unknown; options?: Array<{ value: string; label?: string }> }>;
}

interface Render {
  path: string;
  composition: string;
  target: string;
}

export function MotionBin({
  projectId,
  onAdd,
}: {
  projectId: string;
  onAdd: (item: MotionItem, values: Record<string, string>, photo?: string) => Promise<void>;
}) {
  const t = useT();
  const [query, setQuery] = useState("");
  const [items, setItems] = useState<MotionItem[] | null>(null);
  const [renders, setRenders] = useState<Render[]>([]);
  const [open, setOpen] = useState<MotionItem | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [photos, setPhotos] = useState<string[]>([]);
  const [photo, setPhoto] = useState("");
  const [browsing, setBrowsing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    const timer = setTimeout(() => {
      void callOp<{ items: MotionItem[] }>(projectId, "search_motion_catalog", {
        query: query.trim() || undefined,
        mountable: true,
        limit: 60,
      })
        .then((found) => {
          if (live) setItems(found.items);
        })
        .catch((err) => {
          if (live) setError(err?.message || t("motion.catalogFailed"));
        });
    }, 200);
    return () => {
      live = false;
      clearTimeout(timer);
    };
  }, [projectId, query, t]);

  // An item that shows a photo picks one of the project's stills.
  useEffect(() => {
    if (!open?.has_photo) return;
    let live = true;
    void callOp<{ media: Array<{ path: string }> }>(projectId, "list_media", { kind: "image", limit: 200 })
      .then((listed) => {
        if (live) setPhotos(listed.media.map((entry) => entry.path));
      })
      .catch(() => {
        if (live) setPhotos([]);
      });
    return () => {
      live = false;
    };
  }, [projectId, open]);

  const loadRenders = () =>
    callOp<{ compositions: Array<{ renders: Render[] }> }>(projectId, "list_motion")
      .then((listed) => setRenders(listed.compositions.flatMap((entry) => entry.renders).filter((render) => render.target === "overlay")))
      .catch(() => {});
  useEffect(() => {
    void loadRenders();
  }, [projectId]); // eslint-disable-line react-hooks/exhaustive-deps

  const choose = (item: MotionItem) => {
    setOpen(item);
    setValues({});
    setPhoto("");
    setBrowsing(false);
  };

  const add = async () => {
    if (!open) return;
    setBusy(true);
    setError(null);
    try {
      await onAdd(open, values, photo || undefined);
      setOpen(null);
      await loadRenders();
    } catch (err: any) {
      setError(err?.message || t("motion.addFailed"));
    } finally {
      setBusy(false);
    }
  };

  const field = "w-full rounded-full border border-hairline bg-surface-1 px-2.5 py-1 text-xs text-ink outline-none focus:border-accent/60";

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div className="flex flex-none items-center gap-1.5 p-2">
        <div className="min-w-0 flex-1">
          <SearchField value={query} onChange={setQuery} placeholder={t("motion.search")} />
        </div>
        <button
          type="button"
          onClick={() => setBrowsing(true)}
          aria-label={t("motion.browse")}
          title={t("motion.browse")}
          className="flex-none rounded-full p-1.5 text-ink-dim hover:bg-surface-2 hover:text-ink cursor-pointer"
        >
          <Icon.grid size={14} strokeWidth={ICON_STROKE} />
        </button>
      </div>
      {browsing && <MotionCatalog projectId={projectId} onUse={choose} onClose={() => setBrowsing(false)} />}
      <div className="min-h-0 flex-1 overflow-y-auto px-1 pb-2">
        {error && (
          <p role="alert" className="p-2 text-2xs text-fail">
            {error}
          </p>
        )}
        {open && (
          <div className="m-1 space-y-2 rounded-block border border-hairline bg-surface-2 p-2">
            <MotionThumb item={open} className="aspect-video w-full rounded-lg" />
            <p className="text-xs text-ink">{open.title}</p>
            {open.has_photo && (
              <label className="block space-y-0.5">
                <span className="text-2xs text-ink-faint">{t("motion.photo")}</span>
                <select value={photo} onChange={(event) => setPhoto(event.target.value)} className={field}>
                  <option value="">{t("motion.photoNone")}</option>
                  {photos.map((path) => (
                    <option key={path} value={path}>
                      {path}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {open.variables
              .filter((variable) => ["string", "number", "enum"].includes(variable.type))
              .map((variable) => (
                <label key={variable.id} className="block space-y-0.5">
                  <span className="text-2xs text-ink-faint">{variable.label ?? variable.id}</span>
                  {variable.type === "enum" && variable.options?.length ? (
                    <select
                      value={values[variable.id] ?? String(variable.default ?? "")}
                      onChange={(event) => setValues((current) => ({ ...current, [variable.id]: event.target.value }))}
                      className={field}
                    >
                      {variable.options.map((option) => (
                        <option key={option.value} value={option.value}>
                          {option.label ?? option.value}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <input
                      value={values[variable.id] ?? String(variable.default ?? "")}
                      onChange={(event) => setValues((current) => ({ ...current, [variable.id]: event.target.value }))}
                      className={field}
                    />
                  )}
                </label>
              ))}
            <div className="flex gap-2">
              <button
                type="button"
                disabled={busy || (open.has_photo && !photo)}
                onClick={() => void add()}
                className="inline-flex items-center gap-1 rounded-full bg-accent px-3 py-1 text-xs font-medium text-bg hover:bg-accent-hover disabled:opacity-50 cursor-pointer"
              >
                {busy && <Icon.spinner size={11} className="animate-spin" />}
                {busy ? t("motion.rendering") : t("motion.addOverlay")}
              </button>
              <button
                type="button"
                disabled={busy}
                onClick={() => setOpen(null)}
                className="rounded-full px-3 py-1 text-xs text-ink-dim hover:text-ink cursor-pointer"
              >
                {t("common.cancel")}
              </button>
            </div>
          </div>
        )}
        {renders.length > 0 && <p className="px-2 pt-1 text-2xs text-ink-faint">{t("motion.renderedOverlays")}</p>}
        <ul>
          {renders.map((render) => {
            const media: DraggedMedia = { path: render.path, kind: "video", duration_s: null };
            return (
              <li
                key={render.path}
                draggable
                onDragStart={(event) => {
                  event.dataTransfer.setData(DRAG_TYPE, JSON.stringify(media));
                  event.dataTransfer.effectAllowed = "copy";
                }}
                className="flex items-center gap-2 rounded-md px-1.5 py-1 text-xs text-ink hover:bg-surface-2 cursor-grab"
                title={t("motion.dragOntoLayer", { path: render.path })}
              >
                <Icon.layers size={13} strokeWidth={ICON_STROKE} className="flex-none text-ink-faint" />
                <span className="truncate">
                  {render.composition.split("/").pop()} · {render.path.split("/").pop()}
                </span>
              </li>
            );
          })}
        </ul>
        {!items && !error && <p className="p-2 text-2xs text-ink-faint">{t("common.loading")}</p>}
        {items?.length === 0 && <p className="p-2 text-2xs text-ink-faint">{t("motion.noMatch")}</p>}
        <ul>
          {items?.map((item) => (
            <li key={item.name} className="group flex items-center gap-2 rounded-md px-1.5 py-1 hover:bg-surface-2">
              <MotionThumb item={item} className="h-9 w-16 flex-none rounded" />
              <div className="min-w-0 flex-1">
                <p className="truncate text-xs text-ink" title={item.description}>
                  {item.title}
                </p>
                <p className="truncate text-2xs font-mono text-ink-faint">
                  {item.duration_s ? t("bin.seconds", { seconds: Math.round(item.duration_s * 10) / 10 }) : ""} · {item.name}
                </p>
              </div>
              <button
                type="button"
                aria-label={t("motion.add", { title: item.title })}
                onClick={() => choose(item)}
                className="flex-none rounded-full p-1 text-ink-faint opacity-0 hover:bg-surface-1 hover:text-ink group-hover:opacity-100 focus:opacity-100 cursor-pointer"
              >
                <Icon.plus size={13} strokeWidth={ICON_STROKE} />
              </button>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
