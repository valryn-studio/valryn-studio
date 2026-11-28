import http from "http";
import https from "https";
import { modalControlPlaneOrigin } from "./client";

/**
 * Is a backend usable — established without spending GPU time.
 *
 * The naive check is `GET /system_stats`, and on a local ComfyUI that is fine:
 * the process is already running and answering costs nothing. On Modal it is
 * the opposite. Any authenticated request to the endpoint wakes a
 * scaled-to-zero container and starts billing, so a health check would cost
 * real money to learn something we mostly already know.
 *
 * The trick is that Modal enforces proxy auth **at its edge**. A deliberately
 * UNAUTHENTICATED request is rejected before any container is scheduled, so the
 * status code alone separates the cases for free:
 *
 *   401 / 403  → the app is deployed and protected. Usable.
 *   404        → nothing is deployed at that name.
 *   DNS / conn → the workspace or app name is wrong, or Modal is down.
 *
 * We never send credentials here, precisely so a container can never boot.
 */

export type ContainerState = "active" | "stopped" | "unknown";

export interface BackendAvailability {
  /** The app exists and is reachable. Says nothing about a container running. */
  deployed: boolean;
  /**
   * Whether a worker is currently warm. Inferred from recent activity, never
   * probed — asking would be the very thing that wakes it.
   */
  container: ContainerState;
  status?: number;
  reason?: string;
  /** True when the answer cost no GPU seconds. Always true today. */
  free: boolean;
}

/** Modal keeps a container alive this long after its last input. */
export const MODAL_SCALEDOWN_WINDOW_MS = 30_000;

function headRequest(url: string, timeoutMs = 6000): Promise<{ status: number }> {
  return new Promise((resolve, reject) => {
    let target: URL;
    try {
      target = new URL(url);
    } catch {
      return reject(new Error("Malformed backend URL"));
    }
    const client = target.protocol === "https:" ? https : http;
    const req = client.request(
      target,
      { method: "GET", timeout: timeoutMs, headers: { "User-Agent": "valryn-studio" } },
      (res) => {
        // The body is irrelevant; the status line is the whole signal.
        res.resume();
        resolve({ status: res.statusCode || 0 });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("Timed out"));
    });
    req.end();
  });
}

export function deriveModalJobControlEdgeUrl(backendUrl: string): string {
  const origin = modalControlPlaneOrigin(backendUrl);
  return origin ? `${origin}/` : backendUrl;
}

/**
 * Infer whether a container is warm from when work last completed. Free, and
 * honest about being an inference — the alternative is a request that wakes it.
 */
export function inferContainerState(
  kind: "modal" | "local",
  lastActivityAt: number | null,
  now = Date.now()
): ContainerState {
  if (kind === "local") return "active"; // A local ComfyUI is either up or not.
  if (!lastActivityAt) return "stopped";
  return now - lastActivityAt < MODAL_SCALEDOWN_WINDOW_MS ? "active" : "stopped";
}

export async function checkAvailability(
  backend: { kind: "modal" | "local"; url: string },
  lastActivityAt: number | null = null
): Promise<BackendAvailability> {
  if (!backend.url) {
    return { deployed: false, container: "unknown", free: true, reason: "No endpoint configured." };
  }

  const container = inferContainerState(backend.kind, lastActivityAt);

  try {
    const edgeUrl = backend.kind === "modal" ? deriveModalJobControlEdgeUrl(backend.url) : backend.url;
    const { status } = await headRequest(edgeUrl);

    if (backend.kind === "modal") {
      // Rejected at the edge means the app is there and guarded — exactly what
      // we want to see, and no container was scheduled to produce it.
      if (status === 401 || status === 403) {
        return { deployed: true, container, status, free: true };
      }
      if (status === 404) {
        return {
          deployed: false,
          container: "stopped",
          status,
          free: true,
          reason: "No Valryn app deployed in this workspace. Run the deploy step.",
        };
      }
      // A 2xx means the endpoint answered without auth, which is its own problem.
      if (status >= 200 && status < 300) {
        return {
          deployed: true,
          container,
          status,
          free: true,
          reason: "Endpoint answered without authentication — proxy auth is not enabled.",
        };
      }
      return { deployed: false, container, status, free: true, reason: `Unexpected status ${status}.` };
    }

    // Local ComfyUI: any answer at all means the process is up.
    return { deployed: status > 0, container, status, free: true };
  } catch (err: any) {
    return {
      deployed: false,
      container: "stopped",
      free: true,
      reason: err?.message || "No response",
    };
  }
}
