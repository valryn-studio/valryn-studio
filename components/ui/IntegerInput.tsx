"use client";

import React, { useEffect, useState } from "react";

/**
 * A whole-number field without the browser's spinner arrows. It is a text
 * input, so the mouse wheel never changes it; it accepts digits only, reports
 * each value in range as it is typed, steps with the Up and Down keys, and
 * returns to the last good value when it loses focus. An empty field reports
 * null when `allowEmpty` is set.
 */
export function IntegerInput({
  value,
  onChange,
  min,
  max,
  allowEmpty = false,
  className,
  ...rest
}: {
  value: number | null;
  onChange: (value: number | null) => void;
  min: number;
  max: number;
  allowEmpty?: boolean;
  className?: string;
} & Omit<React.InputHTMLAttributes<HTMLInputElement>, "value" | "onChange" | "min" | "max" | "type">) {
  const shown = value === null ? "" : String(value);
  const [text, setText] = useState(shown);
  useEffect(() => setText(shown), [shown]);

  const report = (next: string) => {
    setText(next);
    if (next === "") {
      if (allowEmpty) onChange(null);
      return;
    }
    const count = Number(next);
    if (count >= min && count <= max) onChange(count);
  };

  return (
    <input
      {...rest}
      type="text"
      inputMode="numeric"
      autoComplete="off"
      value={text}
      onChange={(event) => report(event.target.value.replace(/\D/g, ""))}
      onKeyDown={(event) => {
        if (event.key === "ArrowUp" || event.key === "ArrowDown") {
          event.preventDefault();
          const from = text === "" ? (event.key === "ArrowUp" ? min - 1 : min + 1) : Number(text);
          report(String(Math.min(max, Math.max(min, from + (event.key === "ArrowUp" ? 1 : -1)))));
        }
        rest.onKeyDown?.(event);
      }}
      onBlur={(event) => {
        // A value in range was already reported (and may still be saving); anything else goes back.
        const count = Number(text);
        if (!(text === "" ? allowEmpty : count >= min && count <= max)) setText(shown);
        rest.onBlur?.(event);
      }}
      className={className}
    />
  );
}
