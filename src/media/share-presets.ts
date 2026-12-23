/*
  Upload limits a share copy is sized for (assemble's `delivery.preset`), in
  MB of 1,000,000 bytes as the platforms count them. Shared by the server's
  encoder (`src/server/project-fs/fit-size.ts`), the film guide and the Export
  dialog, so the sizes are written once.
*/
export const SHARE_PRESETS = { wechat: 100, signal: 100, email: 25, messenger: 25, whatsapp: 16, discord: 10 } as const;
export type SharePreset = keyof typeof SHARE_PRESETS;

/** Each platform's own name, as it writes it. */
export const SHARE_PRESET_NAMES: Record<SharePreset, string> = {
  wechat: "WeChat",
  signal: "Signal",
  email: "Email",
  messenger: "Messenger",
  whatsapp: "WhatsApp",
  discord: "Discord",
};
