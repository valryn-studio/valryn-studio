/*
  HyperFrames' lint for one composition folder (argv[2]), in its own Node
  process (src/server/motion/lint.ts), which writes the result as JSON on
  stdout. A page the lint cannot digest can take every byte it is given; here
  that ends this process, not Valryn's server.
*/

import { writeSync } from "node:fs";
import { lintProject } from "@hyperframes/lint";

const { results } = await lintProject(process.argv[2], undefined, { host: "cli" });
const out = Buffer.from(JSON.stringify({ results }));
for (let sent = 0; sent < out.length;) sent += writeSync(1, out, sent);
process.exit(0);
