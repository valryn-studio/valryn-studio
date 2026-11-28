/**
 * The app-wide selected generation provider, and the model it fixes.
 */
import Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { getSetting, setSetting } from "../db/accessors/settings";
import { getBackend, getBackendByKind } from "../db/accessors/backends";
import { listProviders, type ProviderKind, type RememberedProvider } from "./connections";
import { generationCall } from "./call";

/**
 * Get the application-wide remembered generation provider, or, inside a
 * generation call that renders on another one (call.ts), that provider.
 * Strictly read-only: performs no writes and runs no migration.
 */
export function getRememberedProvider(db?: Database.Database): RememberedProvider {
  const targetDb = db || getDb();
  const named = generationCall.getStore()?.provider;
  if (named) {
    const connection = getBackendByKind(named, targetDb) ?? getBackend(`${named}-default`, targetDb);
    return { provider: named, connection_id: connection?.id ?? `${named}-default` };
  }
  const raw = getSetting("generation_provider", targetDb);

  let connectionId: string | null = null;
  if (raw) {
    try {
      const parsed = JSON.parse(raw);
      connectionId = parsed.connection_id || null;
    } catch {
      connectionId = raw;
    }
  }

  // Nothing chosen yet: Local, which is free. A paid provider renders only once the user picks it.
  if (!connectionId) {
    connectionId = (getBackendByKind("local", targetDb) ?? getBackend("local-default", targetDb))?.id ?? "local-default";
  }

  const backend = getBackend(connectionId, targetDb);
  let provider: ProviderKind = "local";
  if (backend) {
    provider = backend.kind as ProviderKind;
  } else if (connectionId.startsWith("modal")) {
    provider = "modal";
  } else if (connectionId.startsWith("fal")) {
    provider = "fal";
  } else if (connectionId.startsWith("runninghub")) {
    provider = "runninghub";
  }

  return { provider, connection_id: connectionId };
}

/**
 * Set the application-wide remembered generation provider.
 * Switching providers marks open assistant proposals for a different provider as stale.
 */
export function setRememberedProvider(
  connectionIdOrProvider: string,
  db?: Database.Database
): RememberedProvider {
  const targetDb = db || getDb();
  const kindAliases: Record<string, ProviderKind> = {
    fal: "fal",
    "FAL.AI": "fal",
    local: "local",
    Local: "local",
    modal: "modal",
    Modal: "modal",
    runninghub: "runninghub",
    RunningHub: "runninghub",
  };

  /*
    The selection must name a connection that exists. An unknown id used to be
    stored as-is, with its kind guessed from the prefix; every job queued after
    that pinned the missing id and paused as "deleted" forever.
  */
  const alias = kindAliases[connectionIdOrProvider];
  const backend = alias
    ? getBackendByKind(alias, targetDb) ?? getBackend(`${alias}-default`, targetDb)
    : getBackend(connectionIdOrProvider, targetDb);
  if (!backend) {
    const err: any = new Error(`Unknown connection '${connectionIdOrProvider}'.`);
    err.status = 400;
    throw err;
  }
  const provider = backend.kind as ProviderKind;
  const connection_id = backend.id;

  const item = listProviders(targetDb).find((p) => p.provider === provider);
  if (!item || item.status === "not_setup") {
    const err: any = new Error(`${item?.name ?? provider} isn't set up: Configure it in Settings`);
    err.status = 409;
    throw err;
  }

  setSetting("generation_provider", JSON.stringify({ connection_id }), targetDb);
  return { provider, connection_id };
}


/** Return model name implied by provider for the given media kind. */
export { getProviderModelLabel, getProviderDisplayName } from "../../providers/labels";
