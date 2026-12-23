import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import { migrate } from "../src/server/db/migrate";
import { setSetting } from "../src/server/db/accessors/settings";
import * as settingsAccessor from "../src/server/db/accessors/settings";
import { upsertBackend } from "../src/server/db/accessors/backends";
import {
  listProviders,
  getRememberedProvider,
  setRememberedProvider,
  resolveGenerationRouting,
  deriveJobOperationalState,
} from "../src/server/providers/routing";
import { FAL_ENDPOINTS } from "../src/providers/fixtures";

describe("Provider routing service", () => {
  let db: Database.Database;
  const originalFalKey = process.env.FAL_KEY;

  beforeEach(() => {
    db = new Database(":memory:");
    migrate(db);
    delete process.env.FAL_KEY;
  });

  afterEach(() => {
    db.close();
    if (originalFalKey !== undefined) {
      process.env.FAL_KEY = originalFalKey;
    } else {
      delete process.env.FAL_KEY;
    }
  });

  describe("listProviders", () => {
    it("returns providers in fixed order FAL.AI, Local, Modal, RunningHub with fixed names", () => {
      const providers = listProviders(db);
      expect(providers.map((p) => p.provider)).toEqual(["fal", "local", "modal", "runninghub"]);
      expect(providers.map((p) => p.name)).toEqual(["FAL.AI", "Local", "Modal", "RunningHub"]);
    });

    it("reports honest availability on fresh DB: none available without passing tests", () => {
      const providers = listProviders(db);
      for (const p of providers) {
        expect(p.status).not.toBe("available");
      }
      expect(providers.find((p) => p.provider === "fal")?.status).toBe("not_setup");
      expect(providers.find((p) => p.provider === "local")?.status).toBe("not_tested");
      expect(providers.find((p) => p.provider === "modal")?.status).toBe("not_setup");
    });

    it("reports available only when last_status is connected", () => {
      setSetting("fal_api_key", "test-fal-key", db);
      upsertBackend(
        {
          id: "fal-default",
          name: "FAL.AI",
          kind: "fal",
          url: "https://queue.fal.run",
          is_active: 0,
          last_status: "connected",
          last_seen_at: new Date().toISOString(),
        },
        db,
      );

      const providers = listProviders(db);
      const fal = providers.find((p) => p.provider === "fal");
      expect(fal?.status).toBe("available");
      expect(fal?.statusDetail).toMatch(/Just now|checked/);
    });

    it("reports unavailable with error when last_status is failed", () => {
      upsertBackend(
        {
          id: "local-default",
          name: "Local",
          kind: "local",
          url: "http://127.0.0.1:8188",
          is_active: 1,
          last_status: "failed",
          last_error: "ComfyUI not running",
        },
        db,
      );

      const providers = listProviders(db);
      const local = providers.find((p) => p.provider === "local");
      expect(local?.status).toBe("unavailable");
      expect(local?.statusDetail).toBe("ComfyUI not running");
    });
  });

  describe("getRememberedProvider / setRememberedProvider", () => {
    it("is read-only: getRememberedProvider performs no writes to settings", () => {
      const setSettingSpy = vi.spyOn(settingsAccessor, "setSetting");
      const remembered = getRememberedProvider(db);
      expect(setSettingSpy).not.toHaveBeenCalled();
      setSettingSpy.mockRestore();
      expect(remembered).toHaveProperty("provider");
      expect(remembered).toHaveProperty("connection_id");
    });

    it("refuses an unknown connection id and keeps the previous selection", () => {
      const before = getRememberedProvider(db);
      expect(() => setRememberedProvider("no-such-connection", db)).toThrow(expect.objectContaining({ status: 400 }));
      expect(getRememberedProvider(db)).toEqual(before);
    });

    it("refuses a provider that is not set up", () => {
      setRememberedProvider("local", db);
      // The seeded FAL connection has no API key, so FAL.AI is not set up.
      expect(() => setRememberedProvider("fal-default", db)).toThrow(expect.objectContaining({ status: 409 }));
      expect(getRememberedProvider(db).provider).toBe("local");
    });

    it("selects Local, never a paid provider, until the user picks one", () => {
      // FAL set up and tested, listed first: still not chosen for the user.
      setSetting("fal_api_key", "test-fal-key", db);
      upsertBackend(
        {
          id: "fal-default",
          name: "FAL.AI",
          kind: "fal",
          url: "https://queue.fal.run",
          is_active: 0,
          last_status: "connected",
          last_seen_at: new Date().toISOString(),
        },
        db,
      );
      expect(listProviders(db).find((p) => p.provider === "fal")?.status).toBe("available");
      expect(getRememberedProvider(db)).toEqual({ provider: "local", connection_id: "local-default" });
      setRememberedProvider("fal", db);
      expect(getRememberedProvider(db).provider).toBe("fal");
    });

    it("leaves the provider to set_provider: the settings route refuses to write it", async () => {
      vi.doMock("../src/server/db/connection", () => ({ getDb: () => db }));
      const { PATCH } = await import("../app/api/settings/route");
      const res = await PATCH(
        new Request("http://localhost/api/settings", {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ generation_provider: JSON.stringify({ connection_id: "local-default" }) }),
        }),
      );
      expect(res.status).toBe(400);
      expect((await res.json()).error).toMatch(/generation_provider.*not writable/);
      vi.doUnmock("../src/server/db/connection");
    });
  });

  describe("resolveGenerationRouting", () => {
    beforeEach(() => {
      setSetting("fal_api_key", "test-fal-key", db);
      upsertBackend(
        {
          id: "fal-default",
          name: "FAL.AI",
          kind: "fal",
          url: "https://queue.fal.run",
          is_active: 0,
          last_status: "connected",
          last_seen_at: new Date().toISOString(),
        },
        db,
      );
    });

    it("routes FAL image: 0 refs -> text-to-image, >=1 ref -> edit", () => {
      const textToImage = resolveGenerationRouting({ kind: "image", referenceCount: 0, provider: "fal" }, db);
      expect(textToImage.provider).toBe("fal");
      expect(textToImage.model_id).toBe("openai/gpt-image-2.6/sunburst/text-to-image");

      const edit = resolveGenerationRouting({ kind: "image", referenceCount: 2, provider: "fal" }, db);
      expect(edit.provider).toBe("fal");
      expect(edit.model_id).toBe("openai/gpt-image-2.6/sunburst/edit");
    });

    it("routes FAL video to MiniMax H3", () => {
      const ref2va = resolveGenerationRouting({ kind: "video", mode: "Ref2VA", provider: "fal" }, db);
      expect(ref2va.provider).toBe("fal");
      expect(ref2va.model_id).toBe("minimax/h3/reference-to-video");

      const i2va = resolveGenerationRouting({ kind: "video", mode: "I2VA", provider: "fal" }, db);
      expect(i2va.provider).toBe("fal");
      expect(i2va.model_id).toBe(FAL_ENDPOINTS.videoFrames);

      // H3, one endpoint per input kind.
      expect(FAL_ENDPOINTS.videoFrames).toBe("minimax/h3/image-to-video");
      for (const mode of ["FL2VA", "L2VA"]) {
        expect(resolveGenerationRouting({ kind: "video", mode, provider: "fal" }, db).model_id).toBe("minimax/h3/image-to-video");
      }
      expect(resolveGenerationRouting({ kind: "video", mode: "T2VA", provider: "fal" }, db).model_id).toBe("minimax/h3/text-to-video");
    });

    it("routes Local and Modal images to Qwen Image 2.1 and video to MiniMax H3", () => {
      upsertBackend(
        {
          id: "local-default",
          name: "Local",
          kind: "local",
          url: "http://127.0.0.1:8188",
          is_active: 1,
          last_status: "connected",
          last_seen_at: new Date().toISOString(),
        },
        db,
      );

      const img = resolveGenerationRouting({ kind: "image", provider: "local" }, db);
      expect(img.provider).toBe("local");
      expect(img.model_id).toBe("qwen-image-2.1");

      setSetting("modal_token_id", "m-id", db);
      setSetting("modal_token_secret", "m-secret", db);
      upsertBackend(
        {
          id: "modal-default",
          name: "Modal",
          kind: "modal",
          url: "https://valryn-studio.modal.run",
          is_active: 0,
          last_status: "connected",
          last_seen_at: new Date().toISOString(),
        },
        db,
      );
      expect(resolveGenerationRouting({ kind: "image", provider: "modal" }, db).model_id).toBe("qwen-image-2.1");

      const vid = resolveGenerationRouting({ kind: "video", provider: "local" }, db);
      expect(vid.provider).toBe("local");
      expect(vid.model_id).toBe("MiniMax-H3");
    });

    it("refuses silent fallback: an unavailable provider throws 409 and never substitutes", () => {
      setSetting("modal_token_id", "m-id", db);
      setSetting("modal_token_secret", "m-secret", db);
      upsertBackend(
        {
          id: "modal-default",
          name: "Modal",
          kind: "modal",
          url: "https://valryn-studio.modal.run",
          is_active: 0,
          last_status: "failed",
          last_error: "Modal app not deployed",
        },
        db,
      );

      setSetting("generation_provider", JSON.stringify({ connection_id: "modal-default" }), db);

      expect(() => {
        resolveGenerationRouting({ kind: "video", mode: "Ref2VA" }, db);
      }).toThrowError(/Modal is unavailable: Modal app not deployed/);

      try {
        resolveGenerationRouting({ kind: "video", mode: "Ref2VA" }, db);
      } catch (err: any) {
        expect(err.status).toBe(409);
      }
    });

    it("refuses when provider is not_setup with 409", () => {
      upsertBackend(
        {
          id: "local-default",
          name: "Local",
          kind: "local",
          url: "",
          is_active: 1,
          last_status: null,
        },
        db,
      );

      expect(() => {
        resolveGenerationRouting({ kind: "image", provider: "local" }, db);
      }).toThrowError(/Local isn't set up: Configure it in Settings/);

      try {
        resolveGenerationRouting({ kind: "image", provider: "local" }, db);
      } catch (err: any) {
        expect(err.status).toBe(409);
      }
    });

    it("refuses when provider is not_tested with 409", () => {
      upsertBackend(
        {
          id: "local-default",
          name: "Local",
          kind: "local",
          url: "http://127.0.0.1:8188",
          is_active: 1,
          last_status: null,
        },
        db,
      );

      expect(() => {
        resolveGenerationRouting({ kind: "image", provider: "local" }, db);
      }).toThrowError(/Local is not tested: Test this connection in Settings/);

      try {
        resolveGenerationRouting({ kind: "image", provider: "local" }, db);
      } catch (err: any) {
        expect(err.status).toBe(409);
      }
    });
  });

  describe("deriveJobOperationalState", () => {
    it("marks a local assembly ready unconditionally", () => {
      expect(deriveJobOperationalState({ type: "assemble" }, db).ready).toBe(true);
    });

    const falMatte = {
      type: "video_matte",
      params_json: JSON.stringify({
        routing: { schema_version: 2, provider: "fal", connection_id: "fal-default", model_id: "fal-ai/birefnet/v2/video" },
        source: "a.mp4",
      }),
    };

    it("marks background removal on FAL paused when the FAL API key is missing", () => {
      delete process.env.FAL_KEY;
      const state = deriveJobOperationalState(falMatte, db);
      expect(state.ready).toBe(false);
      expect(state.paused).toBe(true);
      expect(state.reason).toMatch(/FAL API key is not configured/);
    });

    it("marks background removal on FAL ready when the FAL API key is set", () => {
      setSetting("fal_api_key", "test-fal-key", db);
      const state = deriveJobOperationalState(falMatte, db);
      expect(state.ready).toBe(true);
      expect(state.paused).toBe(false);
    });

    it("marks job paused when pinned backend was deleted", () => {
      setSetting("fal_api_key", "test-fal-key", db);
      const job = {
        type: "image_generate",
        params_json: JSON.stringify({
          routing: {
            schema_version: 2,
            provider: "fal",
            connection_id: "non-existent-backend",
            model_id: "openai/gpt-image-2.6/sunburst/text-to-image",
          },
        }),
      };
      const state = deriveJobOperationalState(job, db);
      expect(state.ready).toBe(false);
      expect(state.paused).toBe(true);
      expect(state.reason).toMatch(/deleted or is unavailable/);
    });

    it("marks job ready when pinned backend exists and provider is configured", () => {
      setSetting("fal_api_key", "test-fal-key", db);
      const job = {
        type: "image_generate",
        params_json: JSON.stringify({
          routing: {
            schema_version: 2,
            provider: "fal",
            connection_id: "fal-default",
            model_id: "openai/gpt-image-2.6/sunburst/text-to-image",
          },
        }),
      };
      const state = deriveJobOperationalState(job, db);
      expect(state.ready).toBe(true);
      expect(state.paused).toBe(false);
    });
  });
});
