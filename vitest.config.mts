import { configDefaults, defineConfig } from "vitest/config";
import path from "path";
import { runScratch } from "./tests/scratch.mts";

const __dirname = import.meta.dirname;
// Each run's own folders, so two runs in one checkout never clear or share each other's files.
const scratch = runScratch(process.pid);

export default defineConfig({
  test: {
    globals: true,
    environment: "node",
    // Agent worktrees under .claude/ hold their own copies of tests/, at other commits.
    exclude: [...configDefaults.exclude, ".claude/**", "release/**", ".next-build/**", "comfyui/**"],
    // Room for a busy machine: several tests render a page or compile the stylesheet.
    testTimeout: 20_000,
    globalSetup: ["./tests/global-setup.ts"],
    setupFiles: ["./tests/setup.ts"],
    // Node 25 turns Web Storage on and warns, in every worker, that no --localstorage-file was given; no test uses it.
    execArgv: ["--no-experimental-webstorage"],
    // The test suite must never write activity events to the user's database.
    env: {
      VALRYN_PERSONAL_WORKFLOWS_DIR: scratch.workflows,
      VALRYN_TEST_DB_DIR: scratch.db,
      /*
        And the same for media, for the same reason one layer over.

        The upload, ingest, media-route and assemble tests write real files
        through the real code, and pointed at the default they wrote them into
        `data/assets` — the user's own library, which is also their backup unit.
        A failed run left project directories and stray fixtures behind in it.
      */
      VALRYN_MEDIA_DIR: scratch.media,
      // Thumbnails, filmstrips and loudness measurements of test files stay out of the app's cache.
      VALRYN_CACHE_DIR: scratch.cache,
      // The film agent's feedback from tests stays out of the developers' data/feedback/.
      VALRYN_FEEDBACK_DIR: scratch.feedback,
      // Op timings from tests stay out of data/logs/.
      VALRYN_OP_TIMINGS: path.join(scratch.logs, "ops.jsonl"),
      // Test project folders: outside the install, as a registered project must be.
      VALRYN_TEST_PROJECTS_DIR: scratch.projects,
      // Exports encode with libx264, the same on every machine; the NVENC choice and its fallback have their own tests.
      VALRYN_EXPORT_ENCODER: process.env.VALRYN_EXPORT_ENCODER ?? "libx264",
      // Every machine reads as having no GPU, so a host pack's GPU speed-ups (gpu in config/models.json) are offered only where a test says so.
      VALRYN_HOST_GPU: "none",
    },
  },
  // tsconfig keeps JSX for Next ("preserve"); the tests compile it themselves, with React's automatic runtime.
  oxc: { jsx: { runtime: "automatic" } },
  resolve: {
    alias: {
      "@": path.resolve(__dirname, "./"),
      "@/src": path.resolve(__dirname, "./src"),
      "@/config": path.resolve(__dirname, "./config"),
      "@/app": path.resolve(__dirname, "./app"),
    },
  },
});
