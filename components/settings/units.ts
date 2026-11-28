import { t } from "@/src/i18n";

const MIB = 1024 ** 2;
const GIB = 1024 ** 3;

/**
 * A download or disk size in the interface language: GiB to one decimal, and
 * whole MiB under 1 GiB, so a 27 MB tool does not read "0.0 GiB".
 */
export function formatSize(bytes: number): string {
  if (bytes >= GIB) return t("units.gib", { size: (bytes / GIB).toFixed(1) });
  return t("units.mib", { size: bytes > 0 ? Math.max(1, Math.round(bytes / MIB)) : 0 });
}
