import http from "http";
import https from "https";
import { getDb } from "../src/server/db/connection";
import { migrate } from "../src/server/db/migrate";
import { getBackend } from "../src/server/db/accessors/backends";
import { getRememberedProvider } from "../src/server/providers/selection";
import { deepFilterBinary } from "../src/server/media/deep-filter";
import { ffmpegPath } from "../src/server/media/ffmpeg";
import { ytDlpPath } from "../src/server/media/video-page";
import { whisperBinary, whisperMissing } from "../src/server/media/whisper";
import { motionBrowserPath } from "../src/server/motion/browser";
import { catalog } from "../src/server/motion/catalog";
import { existsSync } from "fs";

async function pingComfy(url: string, headers?: Record<string, string>): Promise<{ ok: boolean; message: string; details?: any }> {
  return new Promise((resolve) => {
    try {
      const parsedUrl = new URL(url);
      const isHttps = parsedUrl.protocol === "https:";
      const client = isHttps ? https : http;
      const req = client.get(
        {
          hostname: parsedUrl.hostname,
          port: parsedUrl.port || (isHttps ? 443 : 80),
          path: "/system_stats",
          headers: headers || {},
          timeout: 5000,
        },
        (res) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => {
            if (res.statusCode === 200) {
              try {
                const json = JSON.parse(data);
                resolve({ ok: true, message: `Connected (${json.system?.comfyui_version || "OK"})`, details: json });
              } catch {
                resolve({ ok: true, message: "Connected (Status 200)" });
              }
            } else {
              resolve({ ok: false, message: `HTTP status ${res.statusCode}` });
            }
          });
        },
      );

      req.on("error", (err) => {
        resolve({ ok: false, message: err.message });
      });

      req.on("timeout", () => {
        req.destroy();
        resolve({ ok: false, message: "Connection timed out" });
      });
    } catch (e: any) {
      resolve({ ok: false, message: e.message });
    }
  });
}

async function runDoctor() {
  console.log("\n===================================================");
  console.log("            VALRYN STUDIO — System Doctor");
  console.log("===================================================\n");

  // 1. Check Node
  const nodeVersion = process.version;
  const [major, minor] = nodeVersion.replace("v", "").split(".").map(Number);
  const nodeOk = major > 22 || (major === 22 && minor >= 19);
  console.log(`[1] Node.js Version: ${nodeVersion} -> ${nodeOk ? "OK" : "WARN (Node 22.19+ required: HyperFrames needs it)"}`);

  // 2. Check Database
  try {
    const db = getDb();
    migrate(db);
    const walMode = db.pragma("journal_mode", { simple: true });
    console.log(`[2] SQLite Database: data/valryn.db (WAL Mode: ${walMode}) -> OK`);
  } catch (err: any) {
    console.log(`[2] SQLite Database: ERROR -> ${err.message}`);
  }

  // 3. Check the selected provider's connection
  try {
    const selected = getRememberedProvider();
    const backend = selected.provider === "fal" ? null : getBackend(selected.connection_id);
    if (backend) {
      console.log(`[3] Selected connection: ${backend.name} (${backend.url})`);
      if (backend.kind === "modal") {
        // Never probe an authenticated Modal GPU endpoint: it wakes (and bills) a container.
        console.log("    Reachability: not probed (Modal GPU endpoints are never pinged; see the app's status service)");
      } else {
        const ping = await pingComfy(backend.url, {});
        console.log(`    Reachability: ${ping.ok ? "ONLINE (" + ping.message + ")" : "OFFLINE (" + ping.message + ")"}`);
        if (ping.details?.devices?.[0]) {
          console.log(
            `    GPU Device: ${ping.details.devices[0].name} (${(ping.details.devices[0].vram_total / 1024 / 1024 / 1024).toFixed(1)} GB VRAM)`,
          );
        }
      }
    } else {
      console.log(
        `[3] Selected connection: ${getRememberedProvider().provider === "fal" ? "FAL.AI (managed, no ComfyUI host)" : "None configured"}`,
      );
    }
  } catch (err: any) {
    console.log(`[3] Backend Check Error: ${err.message}`);
  }

  // 4. The programs Valryn runs itself on this computer, whatever the provider
  const ffmpeg = ffmpegPath();
  console.log(`[4] FFmpeg: ${existsSync(ffmpeg) ? `OK (${ffmpeg})` : `${ffmpeg}, from PATH if it is there (run npm run setup:bundled)`}`);
  const deepFilter = deepFilterBinary();
  console.log(
    `    DeepFilterNet (enhance_voice effects): ${deepFilter ? `OK (${deepFilter})` : "missing (run npm run setup:bundled or install the Voice clean-up pack under Settings › Providers › Local)"}`,
  );
  const whisperLacks = whisperMissing();
  console.log(
    `    whisper.cpp (transcribe): ${whisperLacks.length ? `missing ${whisperLacks.join(", ")} (install the Transcripts pack under Settings › Providers › Local)` : `OK (${whisperBinary()})`}`,
  );

  const ytDlp = ytDlpPath();
  console.log(
    `    yt-dlp (import_clip): ${existsSync(ytDlp) ? `OK (${ytDlp})` : `${ytDlp}, from PATH if it is there (run npm run setup:bundled)`}`,
  );

  // 5. Motion graphics: the vendored catalog, and headless Chrome.
  const items = catalog().length;
  console.log(`[5] Motion catalog: ${items ? `${items} items in motion/catalog` : "missing (run npm run motion:catalog)"}`);
  const bundledChrome = motionBrowserPath();
  if (bundledChrome && existsSync(bundledChrome)) {
    console.log(`[6] Headless Chrome for HyperFrames: OK (${bundledChrome})`);
  } else {
    try {
      const puppeteer = (await import("puppeteer")).default;
      const browser = await puppeteer.executablePath();
      console.log(
        `[6] Headless Chrome for HyperFrames: ${existsSync(browser) ? `OK (${browser})` : `missing at ${browser} (run npm run setup:bundled)`}`,
      );
    } catch (err: any) {
      console.log(`[6] Headless Chrome for HyperFrames: unavailable (${err.message})`);
    }
  }

  console.log("\nDoctor report complete.\n");
}

runDoctor().catch(console.error);
