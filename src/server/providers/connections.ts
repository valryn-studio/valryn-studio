/**
 * Provider connection status: whether FAL.AI, Local ComfyUI, Modal and RunningHub are set
 * up, tested and available. Read-only; never wakes a Modal GPU and never polls.
 */
import Database from "better-sqlite3";
import { getDb } from "../db/connection";
import { getSetting } from "../db/accessors/settings";
import { getBackend, getBackendByKind } from "../db/accessors/backends";
import { resolveFalApiKey } from "../fal/client";
import { RUNNINGHUB_ORIGIN } from "../runninghub/client";

/** Check whether Modal credentials exist in settings or backends. */
export function isModalConfigured(db?: Database.Database): boolean {
  const targetDb = db || getDb();
  try {
    const tokenId = getSetting("modal_token_id", targetDb);
    const tokenSecret = getSetting("modal_token_secret", targetDb);
    if (tokenId && tokenSecret && tokenId.trim().length > 0 && tokenSecret.trim().length > 0) {
      return true;
    }
    const modalBackend = getBackendByKind("modal", targetDb);
    if (modalBackend) return true;
  } catch {}
  return false;
}

/** Whether a RunningHub API key is saved. */
export function isRunningHubConfigured(db?: Database.Database): boolean {
  try {
    return Boolean(getSetting("runninghub_api_key", db || getDb())?.trim());
  } catch {
    return false;
  }
}

export type ProviderKind = "fal" | "local" | "modal" | "runninghub";
export type ProviderStatus = "available" | "not_setup" | "unavailable" | "not_tested";

export interface ProviderInfo {
  provider: ProviderKind;
  id: string; // connection_id / backend id
  name: string; // "FAL.AI" | "Local" | "Modal" | "RunningHub"
  status: ProviderStatus;
  statusDetail?: string; // e.g. "checked 3 min ago", "Key rejected", "ComfyUI not running", "Not tested"
  last_seen_at?: string | null;
  last_error?: string | null;
  url?: string;
  spend?: {
    type: "balance" | "spend" | "host";
    label: string;
    value?: string | number | null;
  };
}

export interface RememberedProvider {
  provider: ProviderKind;
  connection_id: string;
}

export function formatCheckAge(isoDate?: string | null): string {
  if (!isoDate) return "Never tested";
  try {
    const diffMs = Date.now() - new Date(isoDate).getTime();
    if (isNaN(diffMs) || diffMs < 0) return "Just now";
    const sec = Math.floor(diffMs / 1000);
    if (sec < 60) return "Just now";
    const min = Math.floor(sec / 60);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const days = Math.floor(hr / 24);
    return `${days}d ago`;
  } catch {
    return "Unknown";
  }
}

/**
 * List the supported providers in fixed order: FAL.AI, Local, Modal, RunningHub.
 * Availability per option shows one status from connection's last test result plus free checks.
 * Never wakes a Modal GPU container and never polls periodically.
 * Modal container scaled to zero is Available.
 */
export function listProviders(db?: Database.Database): ProviderInfo[] {
  const targetDb = db || getDb();
  const result: ProviderInfo[] = [];

  // 1. FAL.AI
  const falKey = resolveFalApiKey(targetDb);
  const falBackend = getBackendByKind("fal", targetDb) ||
    getBackend("fal-default", targetDb) || {
      id: "fal-default",
      name: "FAL.AI",
      kind: "fal",
      url: "https://fal.ai",
      is_active: 0,
      last_status: null,
      last_seen_at: null,
      last_error: null,
    };

  let falStatus: ProviderStatus = "not_tested";
  let falDetail = "Not tested";
  if (!falKey) {
    falStatus = "not_setup";
    falDetail = "Not set up";
  } else if (falBackend.last_status === "failed") {
    falStatus = "unavailable";
    falDetail = falBackend.last_error || "Last test failed";
  } else if (falBackend.last_status === "connected") {
    falStatus = "available";
    falDetail = formatCheckAge(falBackend.last_seen_at);
  } else {
    falStatus = "not_tested";
    falDetail = "Not tested";
  }

  result.push({
    provider: "fal",
    id: falBackend.id,
    name: "FAL.AI",
    status: falStatus,
    statusDetail: falDetail,
    last_seen_at: falBackend.last_seen_at,
    last_error: falBackend.last_error,
    url: falBackend.url,
  });

  // 2. Local (ComfyUI at configured URL)
  const localBackend = getBackendByKind("local", targetDb) || getBackend("local-default", targetDb);
  let localStatus: ProviderStatus = "not_tested";
  let localDetail = "Not tested";
  if (!localBackend || !localBackend.url || !localBackend.url.trim()) {
    localStatus = "not_setup";
    localDetail = "Not set up";
  } else if (localBackend.last_status === "failed") {
    localStatus = "unavailable";
    localDetail = localBackend.last_error || "Last test failed";
  } else if (localBackend.last_status === "connected") {
    localStatus = "available";
    localDetail = formatCheckAge(localBackend.last_seen_at);
  } else {
    localStatus = "not_tested";
    localDetail = "Not tested";
  }

  result.push({
    provider: "local",
    id: localBackend?.id || "local-default",
    name: "Local",
    status: localStatus,
    statusDetail: localDetail,
    last_seen_at: localBackend?.last_seen_at || null,
    last_error: localBackend?.last_error || null,
    url: localBackend?.url || undefined,
  });

  // 3. Modal
  const modalConfigured = isModalConfigured(targetDb);
  const modalBackend = getBackendByKind("modal", targetDb) ||
    getBackend("modal-default", targetDb) || {
      id: "modal-default",
      name: "Modal",
      kind: "modal",
      url: "https://valryn-studio.modal.run",
      is_active: 0,
      last_status: null,
      last_seen_at: null,
      last_error: null,
    };

  let modalStatus: ProviderStatus = "not_tested";
  let modalDetail = "Not tested";
  if (!modalConfigured) {
    modalStatus = "not_setup";
    modalDetail = "Not set up";
  } else if (modalBackend.last_status === "failed") {
    modalStatus = "unavailable";
    modalDetail = modalBackend.last_error || "Last test failed";
  } else if (modalBackend.last_status === "connected") {
    modalStatus = "available";
    modalDetail = formatCheckAge(modalBackend.last_seen_at);
  } else {
    modalStatus = "not_tested";
    modalDetail = "Not tested";
  }

  result.push({
    provider: "modal",
    id: modalBackend.id,
    name: "Modal",
    status: modalStatus,
    statusDetail: modalDetail,
    last_seen_at: modalBackend.last_seen_at,
    last_error: modalBackend.last_error,
    url: modalBackend.url,
  });

  // 4. RunningHub: credential-backed like FAL; the row only remembers the last test.
  const rhBackend = getBackendByKind("runninghub", targetDb) || getBackend("runninghub-default", targetDb);
  let rhStatus: ProviderStatus = "not_tested";
  let rhDetail = "Not tested";
  if (!isRunningHubConfigured(targetDb)) {
    rhStatus = "not_setup";
    rhDetail = "Not set up";
  } else if (rhBackend?.last_status === "failed") {
    rhStatus = "unavailable";
    rhDetail = rhBackend.last_error || "Last test failed";
  } else if (rhBackend?.last_status === "connected") {
    rhStatus = "available";
    rhDetail = formatCheckAge(rhBackend.last_seen_at);
  }

  result.push({
    provider: "runninghub",
    id: rhBackend?.id || "runninghub-default",
    name: "RunningHub",
    status: rhStatus,
    statusDetail: rhDetail,
    last_seen_at: rhBackend?.last_seen_at || null,
    last_error: rhBackend?.last_error || null,
    url: rhBackend?.url || RUNNINGHUB_ORIGIN,
  });

  return result;
}
