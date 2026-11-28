import fs from "fs";
import os from "os";
import path from "path";

/**
 * Read the Modal CLI's own credentials off this machine.
 *
 * Modal stores one profile per workspace in `~/.modal.toml`, keyed by workspace
 * name, with the token pair inside:
 *
 *   [example-ws]
 *   token_id = "ak-…"
 *   token_secret = "as-…"
 *   active = true
 *
 * This matters because the workspace is **not** encoded in the token. Modal's
 * own CLI learns it by calling `WorkspaceNameLookup` over gRPC — and the
 * `modal_proto` package ships only generated Python, no `.proto`, so a Node
 * server cannot make that call without reconstructing the schema by hand.
 *
 * Reading the file the CLI already wrote gets us the workspace *and* both
 * tokens with nothing typed at all.
 *
 * Lives here rather than in the route because a Next route file may only export
 * route handlers — exporting a helper from one fails the production build with
 * a type error that `tsc --noEmit` does not catch.
 */

export interface ModalProfile {
  workspace: string;
  token_id: string;
  has_secret: boolean;
  active: boolean;
}

/** Minimal reader for the profile-of-scalars shape Modal writes. */
export function parseModalToml(text: string): ModalProfile[] {
  const profiles: ModalProfile[] = [];
  let current: { name: string; values: Record<string, string> } | null = null;

  const flush = () => {
    if (!current) return;
    const { name, values } = current;
    if (values.token_id) {
      profiles.push({
        workspace: name,
        token_id: values.token_id,
        has_secret: Boolean(values.token_secret),
        active: values.active === "true",
      });
    }
    current = null;
  };

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const section = /^\[([^\]]+)\]$/.exec(line);
    if (section) {
      flush();
      current = { name: section[1].trim(), values: {} };
      continue;
    }

    const pair = /^([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line);
    if (pair && current) {
      current.values[pair[1]] = pair[2].trim().replace(/^["']|["']$/g, "");
    }
  }
  flush();
  return profiles;
}

export function modalConfigPath(): string {
  return process.env.MODAL_CONFIG_PATH || path.join(os.homedir(), ".modal.toml");
}

export function readModalProfiles(): { found: boolean; path: string; profiles: ModalProfile[]; error?: string } {
  const file = modalConfigPath();
  try {
    if (!fs.existsSync(file)) return { found: false, path: file, profiles: [] };
    const profiles = parseModalToml(fs.readFileSync(file, "utf-8"));
    return { found: profiles.length > 0, path: file, profiles };
  } catch (err: any) {
    return { found: false, path: file, profiles: [], error: err?.message || "Could not read Modal config." };
  }
}
