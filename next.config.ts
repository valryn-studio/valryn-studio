import type { NextConfig } from "next";

/**
 * `distDir` is overridable so a verification build cannot destroy a running dev
 * server.
 *
 * `next dev` and `next build` both write to `.next` by default. Running a build
 * while the dev server is up rewrites the manifests underneath it, and every
 * route then 500s with `ENOENT … build-manifest.json` — which looks exactly
 * like a code defect and is not one.
 *
 * `npm run build:check` sets NEXT_DIST_DIR to a scratch directory so the two
 * never share an output folder.
 */
const nextConfig: NextConfig = {
  distDir: process.env.NEXT_DIST_DIR || ".next",
  // The portable release (`npm run release`) serves a standalone build: a
  // `server.js` with only the node_modules the server reaches. Every other
  // build stays the ordinary one that `next dev` and `next start` serve.
  output: process.env.VALRYN_STANDALONE === "1" ? "standalone" : undefined,
  // HyperFrames' linter is loaded from node_modules as it ships, not bundled; its renderer runs in its own Node process.
  serverExternalPackages: ["@hyperframes/lint"],
  // Upload routes stream multipart bodies directly to disk. Keep the limit
  // above the documented 1 GiB media ceiling for clients that still pass
  // through Next's request-size guard.
  // No page may frame the app: a click on a framed Generate or Delete would be the user's own, same-origin.
  headers: async () => [
    {
      source: "/:path*",
      headers: [
        { key: "X-Frame-Options", value: "DENY" },
        { key: "Content-Security-Policy", value: "frame-ancestors 'none'" },
      ],
    },
  ],
  experimental: {
    middlewareClientMaxBodySize: "1050mb",
  },
};

export default nextConfig;
