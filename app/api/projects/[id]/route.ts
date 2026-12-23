import { NextResponse } from "next/server";
import { getProject, updateProject } from "@/src/server/db/accessors/projects";
import { routeError } from "@/src/server/route-error";

export async function GET(_request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const project = getProject(id);
    if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    return NextResponse.json({ project });
  } catch (error) {
    return routeError(error);
  }
}

export async function PATCH(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = await request.json();
    // Like look.md: a script saved from an editor opened on an older script.md is refused, not written over the newer one.
    if (typeof body.script_text === "string" && typeof body.expected_script === "string") {
      const current = getProject(id);
      if (!current) return NextResponse.json({ error: "Project not found" }, { status: 404 });
      if ((current.script_text ?? "") !== body.expected_script) {
        return NextResponse.json(
          { error: "script.md changed on disk since it was opened. Reload the page to see the new version before saving." },
          { status: 409 },
        );
      }
    }

    const project = updateProject(id, {
      name: body.name,
      aspect_ratio: body.aspect_ratio,
      video_quality: body.video_quality,
      image_quality: body.image_quality,
      style_preset: body.style_preset,
      audio_dialogue: body.audio_dialogue,
      audio_music: body.audio_music,
      audio_sfx: body.audio_sfx,
      narrator: body.narrator,
      music_engine: body.music_engine,
      image_engine: body.image_engine,
      video_engine: body.video_engine,
      script_text: body.script_text,
    });

    if (!project) return NextResponse.json({ error: "Project not found" }, { status: 404 });
    return NextResponse.json({ project });
  } catch (error) {
    return routeError(error);
  }
}
