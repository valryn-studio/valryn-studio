// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import React from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ProjectLoadCover, projectLoadState } from "../components/workspace/ProjectLoadCover";
import en from "../config/locales/en.json";

afterEach(cleanup);

/*
  The workspace's views show empty states ("No scenes yet.") until the project
  answers, so they stay covered until then, and a project that never loads
  says why instead of looking empty.
*/
describe("Workspace project load", () => {
  it("covers the views while loading and uncovers them once the project is ready", () => {
    const { container, rerender } = render(<ProjectLoadCover state="loading" error="" onRetry={() => {}} />);
    expect(screen.getByText(en["common.loading"])).toBeTruthy();
    rerender(<ProjectLoadCover state="ready" error="" onRetry={() => {}} />);
    expect(container.innerHTML).toBe("");
  });

  it("says an unknown project is not found and links back to Projects", () => {
    render(<ProjectLoadCover state="missing" error="" onRetry={() => {}} />);
    expect(screen.getByRole("alert").textContent).toContain("Project not found");
    expect(screen.getByRole("link", { name: "Back to Projects" }).getAttribute("href")).toBe("/");
  });

  it("shows why a project cannot open and tries again on request", () => {
    const onRetry = vi.fn();
    render(<ProjectLoadCover state="failed" error="Project folder moved or changed." onRetry={onRetry} />);
    expect(screen.getByRole("alert").textContent).toContain("Project folder moved or changed.");
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(onRetry).toHaveBeenCalledOnce();
  });

  it("follows the project request, keeping an open project through a failed refresh", () => {
    expect(projectLoadState("loading", 200, true)).toBe("ready");
    expect(projectLoadState("loading", 404, false)).toBe("missing");
    expect(projectLoadState("ready", 404, false)).toBe("missing");
    expect(projectLoadState("loading", 500, false)).toBe("failed");
    expect(projectLoadState("ready", 500, false)).toBe("ready");
  });
});
