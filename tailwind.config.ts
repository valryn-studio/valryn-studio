import type { Config } from "tailwindcss";

/**
 * The whole palette, and there is no other.
 *
 * Dark is not a preference here: the content is imagery and video, and every NLE
 * is dark because you judge exposure against a neutral surround. But the ground
 * is a warm near-black, never #000 — pure black plus pure white is the harsh
 * default this UI is trying to stop looking like.
 *
 * Three surfaces, three text tiers, one hairline. If a component needs a fourth
 * grey, the answer is spacing, not another grey.
 */
export default {
  content: [
    "./app/**/*.{js,ts,jsx,tsx,mdx}",
    "./src/**/*.{js,ts,jsx,tsx,mdx}",
    "./components/**/*.{js,ts,jsx,tsx,mdx}",
  ],
  theme: {
    extend: {
      /*
        Every colour is its channels with `<alpha-value>`, so an opacity class
        (`bg-surface-2/70`) compiles; the channels live beside each hex in
        app/globals.css. Colours that carry their own alpha multiply it.
      */
      colors: {
        bg: "rgb(var(--bg-rgb) / <alpha-value>)",
        surface: {
          1: "rgb(var(--surface-1-rgb) / <alpha-value>)",
          2: "rgb(var(--surface-2-rgb) / <alpha-value>)",
          DEFAULT: "rgb(var(--surface-1-rgb) / <alpha-value>)",
        },
        ink: {
          DEFAULT: "rgb(var(--text-rgb) / <alpha-value>)",
          dim: "rgb(var(--text-rgb) / calc(0.6 * <alpha-value>))",
          faint: "rgb(var(--text-rgb) / calc(0.5 * <alpha-value>))",
        },
        hairline: "rgb(255 255 255 / calc(0.07 * <alpha-value>))",
        scrim: "rgb(8 8 7 / calc(0.72 * <alpha-value>))",

        // Affordance, never state. Marks the thing you press.
        accent: {
          DEFAULT: "rgb(var(--text-rgb) / <alpha-value>)",
          hover: "rgb(var(--accent-hover-rgb) / <alpha-value>)",
          soft: "rgb(var(--text-rgb) / calc(0.1 * <alpha-value>))",
        },

        // The only two state colours. `done`, `ready` and `idle` stay monochrome.
        // Amber must read clearly yellower than the accent — if they ever look
        // like two oranges, move amber, not the accent.
        warn: {
          DEFAULT: "rgb(var(--warn-rgb) / <alpha-value>)",
          soft: "rgb(var(--warn-rgb) / calc(0.14 * <alpha-value>))",
        },
        fail: {
          DEFAULT: "rgb(var(--fail-rgb) / <alpha-value>)",
          soft: "rgb(var(--fail-rgb) / calc(0.14 * <alpha-value>))",
          ink: "rgb(var(--fail-ink-rgb) / <alpha-value>)",
        },

        // The white menus, the one light surface.
        menu: {
          DEFAULT: "rgb(var(--menu-rgb) / <alpha-value>)",
          hover: "rgb(var(--menu-hover-rgb) / <alpha-value>)",
          press: "rgb(var(--menu-press-rgb) / <alpha-value>)",
          line: "rgb(0 0 0 / calc(0.08 * <alpha-value>))",
          ink: "rgb(var(--menu-ink-rgb) / <alpha-value>)",
        },

        // Compute health only: a provider connection that is up.
        health: "rgb(var(--health-rgb) / <alpha-value>)",

        // The brand's one accent, never state: the logo's V and the Canvas card you chose.
        brass: "rgb(var(--brass-rgb) / <alpha-value>)",
      },

      /**
       * Five steps. The old UI had eleven, four of them arbitrary values under
       * 12px, which collapsed the hierarchy — everything was small, so nothing
       * read as primary.
       */
      fontSize: {
        "2xs": ["0.6875rem", { lineHeight: "1rem" }], // 11px — metadata, chips
        xs: ["0.78125rem", { lineHeight: "1.125rem" }], // 12.5px — secondary
        sm: ["0.875rem", { lineHeight: "1.375rem" }], // 14px — body
        lg: ["1.125rem", { lineHeight: "1.5rem" }], // 18px — panel titles
        "2xl": ["1.75rem", { lineHeight: "2.125rem" }], // 28px — page titles
      },

      /** Two radii. Generous on media and blocks, full pill on controls. */
      borderRadius: {
        block: "1.125rem", // 18px
      },

      fontFamily: {
        sans: ["var(--font-outfit)", "Microsoft YaHei UI", "PingFang SC", "Noto Sans CJK SC", "sans-serif"],
        mono: ["var(--font-jetbrains)", "monospace"],
      },
    },
  },
  plugins: [],
} satisfies Config;
