import React from "react";

/**
 * The studio's logo: a two-tone V, then ALRYN and a fainter STUDIO, laid out as
 * the brand lockup but set in the app's own Outfit and ink, so it needs no
 * embedded font. Size it by height.
 */
export function Wordmark({ className }: { className?: string }) {
  return (
    <svg viewBox="-4 -4 552 66" role="img" aria-label="Valryn Studio" className={`text-ink ${className ?? ""}`}>
      <g transform="scale(.58)">
        <polygon points="0,0 31,0 65.59,98.31 65,100 35,100" className="fill-brass" />
        <polygon points="50,54 69,0 100,0 65.59,98.31" fill="currentColor" />
      </g>
      <g fill="currentColor" style={{ fontFamily: "var(--font-outfit), sans-serif", fontSize: 54, letterSpacing: "0.16em" }}>
        <text x="69" y="48" fontWeight={600}>
          ALRYN
        </text>
        <text x="306" y="48" fontWeight={200} fillOpacity={0.5}>
          STUDIO
        </text>
      </g>
    </svg>
  );
}
