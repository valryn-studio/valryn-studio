import { NextResponse } from "next/server";
import { checkAvailability } from "@/src/server/comfy/availability";
import { ComfyClient, isModalApiToken, MODAL_TOKEN_KIND_HINT } from "@/src/server/comfy/client";
import {
  REQUIRED_NODES,
  loadConnectionModels,
  collectAvailableFiles,
  probeModalVolume,
} from "@/src/server/comfy/preflight";
import { getQueueWorker } from "@/src/server/queue/worker";
import { getSetting } from "@/src/server/db/accessors/settings";
import { getBackend, getBackendByKind, updateBackendTestStatus, upsertBackend } from "@/src/server/db/accessors/backends";
import { getDb } from "@/src/server/db/connection";
import { resolveFalApiKey, testFalApiKey } from "@/src/server/fal/client";
import { isModalConfigured } from "@/src/server/providers/routing";
import { redactSecrets } from "@/src/server/providers/redact";
import { RunningHubClient, RUNNINGHUB_ORIGIN } from "@/src/server/runninghub/client";

/**
 * Unified connection testing across connections: one test per connection,
 * running every free check in one pass. Never wakes a Modal GPU container.
 * A provider's error text can echo a credential, so what the test reports is
 * redacted on its way out, as the stored status is.
 */
export async function POST(request: Request) {
  const response = await testConnection(request);
  const body = await response.json();
  for (const key of ["error", "reason"]) if (typeof body[key] === "string") body[key] = redactSecrets(body[key]);
  if (Array.isArray(body.failed_checks)) body.failed_checks = body.failed_checks.map((check: unknown) => typeof check === "string" ? redactSecrets(check) : check);
  return NextResponse.json(body, { status: response.status });
}

async function testConnection(request: Request): Promise<Response> {
  try {
    const body = await request.json().catch(() => ({}));
    const db = getDb();

    // Determine connection kind & target backend
    let connectionId: string | undefined = body.connection_id ? String(body.connection_id) : undefined;
    let backend = connectionId ? getBackend(connectionId, db) : null;

    let kind: "modal" | "local" | "fal" | "runninghub" =
      body.kind === "fal" || backend?.kind === "fal" || (!backend && connectionId?.startsWith("fal"))
        ? "fal"
        : body.kind === "runninghub" || backend?.kind === "runninghub" || (!backend && connectionId?.startsWith("runninghub"))
        ? "runninghub"
        : body.kind === "modal" || backend?.kind === "modal"
        ? "modal"
        : "local";

    if (!backend) {
      backend = getBackendByKind(kind, db) ?? null;
      if (backend) connectionId = backend.id;
    }

    // Always the stored address. Testing a caller-supplied URL and recording the
    // result on the stored connection let an unsaved edit mark it Connected.
    const url = backend?.url ? backend.url.trim().replace(/\/+$/, "") : "";

    // 1. FAL.AI
    if (kind === "fal") {
      if (!backend) {
        backend = getBackend("fal-default", db);
        if (!backend) {
          upsertBackend(
            {
              id: "fal-default",
              name: "FAL.AI",
              kind: "fal",
              url: "https://queue.fal.run",
              is_active: 0,
              last_status: null,
              last_error: null,
            },
            db
          );
          backend = getBackend("fal-default", db);
        }
      }

      const falKey = resolveFalApiKey(db);
      if (!falKey) {
        const error = "FAL API key is not configured in Settings";
        if (backend) {
          updateBackendTestStatus(backend.id, "failed", undefined, error, db);
        }
        return NextResponse.json({
          ok: false,
          reachable: false,
          free: true,
          error,
          failed_checks: [error],
          checked_at: new Date().toISOString(),
        });
      }

      const result = await testFalApiKey(falKey);
      const ok = result.valid;
      const error = ok ? undefined : (result.error || "Key rejected");
      if (backend) {
        updateBackendTestStatus(backend.id, ok ? "connected" : "failed", undefined, error || null, db);
      }
      return NextResponse.json({
        ok,
        reachable: ok,
        free: true,
        error: ok ? undefined : error,
        failed_checks: ok ? [] : [error!],
        checked_at: new Date().toISOString(),
      });
    }

    // 2. RunningHub: the account read is free and runs nothing.
    if (kind === "runninghub") {
      if (!backend) {
        upsertBackend({ id: "runninghub-default", name: "RunningHub", kind: "runninghub", url: RUNNINGHUB_ORIGIN, is_active: 0, last_status: null, last_error: null }, db);
        backend = getBackend("runninghub-default", db);
      }
      const key = getSetting("runninghub_api_key", db)?.trim();
      let error: string | undefined;
      let account: { credits: number | null; runningTasks: number | null } | null = null;
      if (!key) error = "RunningHub API key is not configured in Settings";
      else {
        try { account = await new RunningHubClient(key).account(); }
        catch (err: any) { error = err?.message || "Key rejected"; }
      }
      if (backend) updateBackendTestStatus(backend.id, error ? "failed" : "connected", undefined, error ?? null, db);
      return NextResponse.json({
        ok: !error,
        reachable: !error,
        free: true,
        error,
        failed_checks: error ? [error] : [],
        ...(account ? { credits: account.credits, running_tasks: account.runningTasks } : {}),
        checked_at: new Date().toISOString(),
      });
    }

    // 3. LOCAL / COMFYUI
    if (kind === "local") {
      const localUrl = url || "http://127.0.0.1:8188";

      try {
        const client = new ComfyClient(localUrl);

        // Check if reachable and running
        try {
          await client.getSystemStats();
        } catch {
          const error = "ComfyUI not running";
          if (backend) {
            updateBackendTestStatus(backend.id, "failed", undefined, error, db);
          }
          return NextResponse.json({
            ok: false,
            reachable: false,
            free: true,
            error,
            failed_checks: [error],
            checked_at: new Date().toISOString(),
          });
        }

        // Running: check required nodes and models
        const objectInfo = await client.getObjectInfo();
        const availableNodes = Object.keys(objectInfo);
        const missingNodes = REQUIRED_NODES.filter((n) => !availableNodes.includes(n));
        const configuredModels = loadConnectionModels();
        const availableFiles = collectAvailableFiles(objectInfo);
        const missingFiles = configuredModels
          .filter((m) => !availableFiles.has(m.filename))
          .map((m) => m.filename);

        const failedChecks: string[] = [];
        if (missingNodes.length > 0) {
          failedChecks.push(`Missing required nodes: ${missingNodes.join(", ")}`);
        }
        if (missingFiles.length > 0) {
          failedChecks.push(`Missing model files: ${missingFiles.join(", ")}`);
        }

        if (failedChecks.length > 0) {
          const error = failedChecks[0];
          if (backend) {
            updateBackendTestStatus(backend.id, "failed", undefined, error, db);
          }
          return NextResponse.json({
            ok: false,
            reachable: true,
            free: true,
            error,
            failed_checks: failedChecks,
            checked_at: new Date().toISOString(),
          });
        }

        if (backend) {
          updateBackendTestStatus(backend.id, "connected", undefined, null, db);
        }
        return NextResponse.json({
          ok: true,
          reachable: true,
          free: true,
          checked_at: new Date().toISOString(),
        });
      } catch (err: any) {
        const error = err.message || "ComfyUI not running";
        if (backend) {
          updateBackendTestStatus(backend.id, "failed", undefined, error, db);
        }
        return NextResponse.json({
          ok: false,
          reachable: false,
          free: true,
          error,
          failed_checks: [error],
          checked_at: new Date().toISOString(),
        });
      }
    }

    // 4. MODAL
    if (kind === "modal") {
      const modalUrl = url || backend?.url || "";

      // 1. Credentials present
      if (!isModalConfigured(db)) {
        const error = "Modal credentials not configured in Settings or ~/.modal.toml";
        if (backend) {
          updateBackendTestStatus(backend.id, "failed", undefined, error, db);
        }
        return NextResponse.json({
          ok: false,
          reachable: false,
          free: true,
          error,
          failed_checks: [error],
          checked_at: new Date().toISOString(),
        });
      }

      /*
        Name a wrong-kind credential before anything reaches the network.

        A Modal *API* token and a *workspace* token are both accepted here, and
        both the deployment and the check-status endpoint answer the wrong one
        with a plain 401 — indistinguishable from a typo, an undeployed app or
        an outage. Saying which it is turns three dead ends into one fixable
        message. This guard used to live only in the models-preflight route,
        which nothing called.
      */
      if (isModalApiToken(getSetting("modal_token_id", db))) {
        if (backend) {
          updateBackendTestStatus(backend.id, "failed", undefined, MODAL_TOKEN_KIND_HINT, db);
        }
        return NextResponse.json({
          ok: false,
          reachable: false,
          free: true,
          error: MODAL_TOKEN_KIND_HINT,
          failed_checks: [MODAL_TOKEN_KIND_HINT],
          checked_at: new Date().toISOString(),
        });
      }

      // 2. App deployed and reachable through free CPU/edge path
      const availability = await checkAvailability(
        { kind: "modal", url: modalUrl },
        getQueueWorker().lastActivityAt
      );
      if (!availability.deployed) {
        const error = availability.reason || "Modal app not deployed";
        if (backend) {
          updateBackendTestStatus(backend.id, "failed", undefined, error, db);
        }
        return NextResponse.json({
          ok: false,
          reachable: false,
          free: true,
          error,
          failed_checks: [error],
          checked_at: new Date().toISOString(),
        });
      }

      // 3. Required model files on Volume + cached node verification from boot record (CPU path)
      const modalTokenId = getSetting("modal_token_id", db);
      const modalTokenSecret = getSetting("modal_token_secret", db);
      const configuredModels = loadConnectionModels();
      const volumeReport = await probeModalVolume(modalUrl, configuredModels, {
        modalTokenId,
        modalTokenSecret,
      });

      if (!volumeReport) {
        const error = "Modal check-status endpoint not reachable";
        if (backend) {
          updateBackendTestStatus(backend.id, "failed", undefined, error, db);
        }
        return NextResponse.json({
          ok: false,
          reachable: true,
          free: true,
          error,
          failed_checks: [error],
          checked_at: new Date().toISOString(),
        });
      }

      const missingFiles = volumeReport.models.filter((m) => !m.present).map((m) => m.filename);
      const failedChecks: string[] = [];
      if (missingFiles.length > 0) {
        failedChecks.push(`Missing model files: ${missingFiles.join(", ")}`);
      }
      if (volumeReport.missing_nodes && volumeReport.missing_nodes.length > 0) {
        failedChecks.push(`Missing required nodes: ${volumeReport.missing_nodes.join(", ")}`);
      }

      if (failedChecks.length > 0) {
        const error = failedChecks[0];
        if (backend) {
          updateBackendTestStatus(backend.id, "failed", undefined, error, db);
        }
        return NextResponse.json({
          ok: false,
          reachable: true,
          free: true,
          error,
          failed_checks: failedChecks,
          nodes_verified: volumeReport.nodes_verified,
          nodes_verified_at: volumeReport.nodes_verified_at,
          checked_at: new Date().toISOString(),
        });
      }

      if (backend) {
        updateBackendTestStatus(backend.id, "connected", undefined, null, db);
      }
      return NextResponse.json({
        ok: true,
        reachable: true,
        free: true,
        nodes_verified: volumeReport.nodes_verified,
        nodes_verified_at: volumeReport.nodes_verified_at,
        checked_at: new Date().toISOString(),
      });
    }

    return NextResponse.json(
      { ok: false, reachable: false, free: true, error: "Unsupported connection kind" },
      { status: 400 }
    );
  } catch (error: any) {
    return NextResponse.json(
      { ok: false, reachable: false, free: true, error: error.message },
      { status: 200 }
    );
  }
}
