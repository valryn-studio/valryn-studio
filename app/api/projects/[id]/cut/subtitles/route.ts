import { NextResponse } from "next/server";
import { getProjectRoot } from "@/src/server/project-fs/registry";
import { addSubtitleFile } from "@/src/server/project-fs/cut-edit";

export const dynamic = "force-dynamic";

type Context = { params: Promise<{ id: string }> };

/** An uploaded subtitle file is text; anything larger is not one. */
const MAX_SRT_BYTES = 2 * 1024 * 1024;

const fail = (error: any) =>
  NextResponse.json({ error: error?.message || "The subtitles could not be read." }, { status: error?.status || 500 });

async function rootOf(context: Context) {
  const { id } = await context.params;
  const project = getProjectRoot(id);
  if (!project) throw Object.assign(new Error("Project folder not found."), { status: 404 });
  return { id, root: project.absolute_path };
}

/**
 * Upload an .srt (`multipart/form-data`, field `file`, and `language` for a
 * version other than the main one) into subtitles/ and lay it over the cut. Listing, choosing and making subtitles from the cut are ops
 * (`list_subtitle_files`, `set_subtitles`, `export_srt`); an upload stays a
 * route of its own because its body is a file, not JSON.
 */
export async function POST(request: Request, context: Context) {
  try {
    const { id, root } = await rootOf(context);
    // Refused before the body is read, so an oversized upload is never buffered.
    if (Number(request.headers.get("content-length") || 0) > MAX_SRT_BYTES + 64 * 1024) {
      return NextResponse.json({ error: "That file is too large to be subtitles." }, { status: 413 });
    }
    const form = await request.formData().catch(() => null);
    const file = form?.get("file");
    if (!(file instanceof File)) return NextResponse.json({ error: "Send an .srt file as file." }, { status: 400 });
    if (!/\.srt$/i.test(file.name)) return NextResponse.json({ error: "Subtitles must be an .srt file." }, { status: 400 });
    if (file.size > MAX_SRT_BYTES) return NextResponse.json({ error: "That file is too large to be subtitles." }, { status: 413 });
    return NextResponse.json(
      await addSubtitleFile(root, id, file.name, await file.text(), String(form?.get("language") ?? "") || undefined),
    );
  } catch (error) {
    return fail(error);
  }
}
