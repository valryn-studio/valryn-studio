import crypto from "node:crypto";

/** A stable UUID for something with no id of its own (an imported file, a storyboard folder). */
export function derivedId(projectId: string, key: string): string {
  const hex = crypto.createHash("sha1").update(`${projectId}\0${key}`).digest("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16], 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
