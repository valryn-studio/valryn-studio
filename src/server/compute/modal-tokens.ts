import { runModalCli } from "./modal-cli";
import { logInfo, logWarn } from "../logs";

/**
 * Revoke a proxy token that is being replaced.
 *
 * Minting a new token does not retire the old one, so re-authenticating leaves
 * a live credential behind in the user's workspace every time. This deletes it.
 *
 * The failure handling is the point. `runModalCli` resolves `{ ok: false }`
 * rather than rejecting, so a `.catch()` on it catches nothing: a wrong
 * subcommand, a CLI that is not authenticated, or a token Modal refuses to
 * delete would all be swallowed in silence and the cleanup would appear to
 * work forever. Failures are logged, and the caller never blocks on the result.
 */
export async function revokeProxyToken(tokenId: string): Promise<boolean> {
  if (!tokenId.startsWith("wk-")) return false;

  try {
    const res = await runModalCli(["workspace", "proxy-tokens", "delete", "--yes", tokenId]);
    if (!res.ok) {
      logWarn("modal", `Could not revoke the previous proxy token ${tokenId}`, res.error);
      return false;
    }
    logInfo("modal", "Revoked the previous proxy token", tokenId);
    return true;
  } catch (error: any) {
    logWarn("modal", `Could not revoke the previous proxy token ${tokenId}`, error?.message);
    return false;
  }
}
