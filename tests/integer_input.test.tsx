// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import React, { useState } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { IntegerInput } from "../components/ui/IntegerInput";

afterEach(() => cleanup());

/*
  Settings' whole-number fields (jobs at once, Chrome workers, seed, share size)
  use IntegerInput instead of type="number": no spinner arrows, and the mouse
  wheel cannot change a value such as how many paid jobs run at once.
*/
function Harness({ onChange, allowEmpty = false }: { onChange: (value: number | null) => void; allowEmpty?: boolean }) {
  const [value, setValue] = useState<number | null>(2);
  return (
    <IntegerInput
      aria-label="Jobs"
      min={1}
      max={8}
      allowEmpty={allowEmpty}
      value={value}
      onChange={(next) => {
        onChange(next);
        setValue(next);
      }}
    />
  );
}

it("is a text field with no spinner and takes digits only", () => {
  const onChange = vi.fn();
  render(<Harness onChange={onChange} />);
  const input = screen.getByLabelText("Jobs") as HTMLInputElement;
  expect(input.type).toBe("text");
  expect(input.inputMode).toBe("numeric");

  fireEvent.change(input, { target: { value: "5x" } });
  expect(input.value).toBe("5");
  expect(onChange).toHaveBeenLastCalledWith(5);
});

it("reports only values in range and restores the last good one on blur", () => {
  const onChange = vi.fn();
  render(<Harness onChange={onChange} />);
  const input = screen.getByLabelText("Jobs") as HTMLInputElement;

  fireEvent.change(input, { target: { value: "12" } });
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.blur(input);
  expect(input.value).toBe("2");

  fireEvent.change(input, { target: { value: "" } });
  expect(onChange).not.toHaveBeenCalled();
  fireEvent.blur(input);
  expect(input.value).toBe("2");
});

it("steps with the arrow keys within its bounds", () => {
  const onChange = vi.fn();
  render(<Harness onChange={onChange} />);
  const input = screen.getByLabelText("Jobs") as HTMLInputElement;

  fireEvent.keyDown(input, { key: "ArrowUp" });
  expect(onChange).toHaveBeenLastCalledWith(3);
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  fireEvent.keyDown(input, { key: "ArrowDown" });
  expect(onChange).toHaveBeenLastCalledWith(1);
  expect(input.value).toBe("1");
});

it("reports an empty field as null when empty is allowed", () => {
  const onChange = vi.fn();
  render(<Harness onChange={onChange} allowEmpty />);
  const input = screen.getByLabelText("Jobs") as HTMLInputElement;
  fireEvent.change(input, { target: { value: "" } });
  expect(onChange).toHaveBeenLastCalledWith(null);
});
