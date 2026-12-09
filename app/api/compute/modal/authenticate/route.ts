import { NextResponse } from "next/server";
import { runModalCli } from "@/src/server/compute/modal-cli";
import { readModalProfiles } from "@/src/server/compute/modal-config";
import { getSetting, setSetting } from "@/src/server/db/accessors/settings";
import { upsertBackend } from "@/src/server/db/accessors/backends";
import { logInfo, logWarn } from "@/src/server/logs";
import { revokeProxyToken } from "@/src/server/compute/modal-tokens";
import { redactProviderMessage } from "@/src/server/providers/redact";

export async function POST() {
  const auth = await runModalCli(["token", "new", "--no-verify"], 5 * 60_000);
  if (!auth.ok) {
    logWarn("modal", "Browser authentication did not complete", auth.error);
    return NextResponse.json(
      { error: redactProviderMessage(auth.error) || "Modal sign-in did not complete." },
      { status: 502 }
    );
  }

  const report = readModalProfiles();
  const profile = report.profiles.find((p) => p.active) ?? report.profiles[0];
  if (!profile?.workspace) {
    return NextResponse.json(
      { error: `Signed in, but no workspace was written to ${report.path}.` },
      { status: 502 }
    );
  }

  /*
    Mint the proxy token now rather than on first use. Its secret is shown once
    and is unrecoverable afterwards, so there is no "look it up later" path —
    creating it here is what keeps the user out of the credential business
    entirely.
  */
  const minted = await runModalCli(["workspace", "proxy-tokens", "create", "--json"]);
  if (!minted.ok) {
    return NextResponse.json(
      { error: redactProviderMessage(minted.error) || "Signed in, but could not create a proxy token." },
      { status: 502 }
    );
  }

  let pair: any;
  try {
    pair = JSON.parse(minted.stdout.trim());
  } catch {
    return NextResponse.json({ error: "Unexpected output from the Modal CLI." }, { status: 502 });
  }
  if (!pair["Modal-Key"]?.startsWith("wk-")) {
    return NextResponse.json({ error: "Modal did not return a proxy token." }, { status: 502 });
  }

  const oldTokenId = getSetting("modal_token_id");
  if (oldTokenId?.startsWith("wk-") && oldTokenId !== pair["Modal-Key"]) {
    // Non-blocking cleanup of the previous proxy token.
    void revokeProxyToken(oldTokenId);
  }

  const workspace = profile.workspace;
  const slug = workspace.trim().toLowerCase().replace(/[^a-z0-9-]/g, "-");

  setSetting("modal_workspace", workspace);
  /*
    Both token ids are stored for display, neither secret is. Modal shows the
    same two things on its own dashboard, so naming them the same way lets the
    user match what is here against what is there — and revoke the right one.

    `modal_api_token_id` is display-only. The API secret stays in ~/.modal.toml
    and is read from disk when the CLI needs it; it is never copied into the DB.
  */
  if (profile.token_id) setSetting("modal_api_token_id", profile.token_id);
  setSetting("modal_token_id", pair["Modal-Key"]);
  setSetting("modal_token_secret", pair["Modal-Secret"]);

  upsertBackend({
    id: `modal-${slug}`,
    name: "Modal",
    kind: "modal",
    url: `https://${slug}--valryn-studio-job-control.modal.run`,
    is_active: 0,
    last_status: "configured",
  });

  logInfo(
    "modal",
    `Signed in as ${workspace}`,
    `api ${profile.token_id ?? "?"} · proxy ${pair["Modal-Key"]}`
  );
  return NextResponse.json({
    workspace,
    api_token_id: profile.token_id ?? null,
    proxy_token_id: pair["Modal-Key"],
  });
}

export const dynamic = "force-dynamic";
