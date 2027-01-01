import { NextResponse } from "next/server";
import { redactProviderMessage } from "@/src/server/providers/redact";
import { getDb } from "@/src/server/db/connection";
import { getAllSettings, setSetting } from "@/src/server/db/accessors/settings";
import { isModalApiToken, MODAL_TOKEN_KIND_HINT } from "@/src/server/comfy/client";
import { listProviders, getRememberedProvider } from "@/src/server/providers/routing";
import { API_ORIGIN } from "@/src/server/project-fs/scaffold";

/** Keys the UI is allowed to write. Anything else is app-managed. */
const WRITABLE_KEYS = new Set([
  "dispatch_strict_order",
  "auto_check_updates",
  // Modal credentials, entered by hand when the CLI config is not present.
  // Sign-in through the CLI is POST /api/compute/modal/authenticate.
  "modal_workspace",
  "modal_token_id",
  "modal_token_secret",
  // FAL.AI API Key for cloud background removal and tools
  "fal_api_key",
  // RunningHub: the key, and optionally the workflow id every task names and the plan's price per credit.
  "runninghub_api_key",
  "runninghub_workflow_id",
  "runninghub_credit_usd",
]);

/**
 * Keys never sent to the browser. The client decides *whether* credentials are
 * configured, never what they are — the server re-reads them when it
 * authenticates. `settings` is a flat key/value table, so this has to be a
 * denylist applied on the way out.
 */
// Token *ids* are not secrets — they are shown so the user can match them
// against Modal's dashboard and revoke the right one.
const SECRET_KEYS = new Set(["modal_token_secret", "fal_api_key", "runninghub_api_key"]);

function redact(settings: Record<string, string>): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const [key, value] of Object.entries(settings)) {
    safe[key] = SECRET_KEYS.has(key) ? (value ? "__set__" : "") : value;
  }
  return safe;
}

function publicSettings(db = getDb()) {
  const settings = getAllSettings(db);
  return {
    settings: redact(settings),
    generationProvider: getRememberedProvider(db),
    providers: listProviders(db),
    agent_api: {
      endpoint: API_ORIGIN,
      last_client: settings.agent_last_client || null,
      last_seen_at: settings.agent_last_seen_at || null,
    },
  };
}

export async function GET() {
  try {
    return NextResponse.json(publicSettings(getDb()));
  } catch (error: any) {
    return NextResponse.json({ error: redactProviderMessage(error.message) }, { status: 500 });
  }
}

export async function PATCH(request: Request) {
  try {
    const body = await request.json();
    const db = getDb();

    /*
      Reject the wrong credential kind here rather than storing it. Modal API
      tokens (ak-/as-) authenticate the CLI; only proxy tokens (wk-/ws-) work on
      an HTTP endpoint, and sending the former yields a bare 401 that looks
      exactly like a typo or an outage. Saving them silently is what cost a long
      debugging session — mint the right pair with
      `modal workspace proxy-tokens create`.
    */
    if (isModalApiToken(String((body || {}).modal_token_id ?? ""))) {
      return NextResponse.json({ error: MODAL_TOKEN_KIND_HINT }, { status: 400 });
    }

    const entries = Object.entries(body || {});
    const invalid = entries.find(([key]) => !WRITABLE_KEYS.has(key));
    if (invalid) {
      return NextResponse.json({ error: `Setting "${invalid[0]}" is not writable.` }, { status: 400 });
    }

    db.transaction(() => {
      // The provider is chosen through set_provider, never written here.
      for (const [key, value] of entries) setSetting(key, String(value), db);
    })();

    return NextResponse.json(publicSettings(db));
  } catch (error: any) {
    const status = Number(error?.status);
    return NextResponse.json({ error: redactProviderMessage(error.message) }, { status: status >= 400 && status < 500 ? status : 500 });
  }
}
