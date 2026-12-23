import { clearScratch } from "./scratch.mjs";

/*
  The suite writes into disposable folders of its own run (scratch.mts). They
  are cleared before and after it rather than left to pile up beside the project.
*/
export default function setup() {
  clearScratch(process.pid);
  return () => clearScratch(process.pid);
}
