import { NextResponse } from "next/server";
import { clampDuration, DEFAULT_DURATION_S } from "@/src/server/comfy/dims";
import { listShots, createShot, getShot } from "@/src/server/db/accessors/shots";
import { listScenes, createScene } from "@/src/server/db/accessors/scenes";
import { projectModel } from "@/src/server/project-fs/model";

export async function GET(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const { searchParams } = new URL(request.url);
    const sceneId = searchParams.get("sceneId") || undefined;

    const shots = listShots(id, sceneId);
    return NextResponse.json({ shots });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}

export async function POST(request: Request, { params }: { params: Promise<{ id: string }> }) {
  try {
    const { id } = await params;
    const body = await request.json();

    let sceneId = body.scene_id;
    if (sceneId) {
      if (!projectModel(id)?.scenes.some((scene) => scene.id === sceneId)) return NextResponse.json({ error: "Scene not found in this project" }, { status: 404 });
    }
    if (!sceneId) {
      // Find default or first scene
      const scenes = listScenes(id);
      if (scenes.length === 0) {
        const newScene = createScene(id, "Scene 1");
        sceneId = newScene.id;
      } else {
        sceneId = scenes[0].id;
      }
    }

    const shot = createShot({
      project_id: id,
      scene_id: sceneId,
      mode: body.mode || "Ref2VA",
      duration_s: clampDuration(body.duration_s ?? DEFAULT_DURATION_S),
      intent: body.intent || { action: "" },
      status: body.status,
    });

    /*
      No prompt is seeded onto the row.

      A shot's prompt is drafted where it is shown - in the create bar, from the
      project's style, the shot's description, its framing and the reference
      labels the composer allocates - and it is redrafted whenever any of those
      change. Seeding `prompt_override` here froze a draft taken before the
      shot's references existed, and because a stored override is sent verbatim
      that frozen text won every later generation, citing none of the pictures
      the graph went on to wire up.

      `prompt_override` still exists and is still honoured: it is what a JSON
      import carries. It is simply no longer written by the act of creating a
      shot.
    */

    return NextResponse.json({ shot: getShot(shot.id, undefined, id) }, { status: 201 });
  } catch (error: any) {
    return NextResponse.json({ error: error.message }, { status: error.status || 500 });
  }
}
