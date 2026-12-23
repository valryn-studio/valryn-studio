import { NextResponse } from "next/server";
import { getDb } from "@/src/server/db/connection";
import { withRequestPolicy } from "@/src/server/request-policy";
import { modalEstimateForSettings } from "@/src/server/compute/modal-estimate";
import { routeError } from "@/src/server/route-error";

export const dynamic = "force-dynamic";

/** The Modal or RunningHub forecast intake will reserve for these Create bar settings; null when no measured job bounds it. */
async function handleGET(request: Request) {
  try {
    const params = new URL(request.url).searchParams;
    return NextResponse.json(
      modalEstimateForSettings(
        {
          kind: params.get("kind"),
          aspectRatio: params.get("aspect_ratio"),
          quality: params.get("quality"),
          durationS: params.get("duration_s"),
          references: params.get("references"),
          characters: params.get("characters"),
          provider: params.get("provider"),
          turbo: params.get("turbo") === "1",
          engine: params.get("engine"),
        },
        getDb(),
      ),
    );
  } catch (error) {
    return routeError(error);
  }
}

export const GET = withRequestPolicy(handleGET);
