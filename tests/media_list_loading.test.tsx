// @vitest-environment happy-dom
import React from "react";
import { afterEach, expect, test, vi } from "vitest";
import { act, cleanup, render, renderHook, waitFor } from "@testing-library/react";
import { sameLibrary, useMediaPage } from "../components/ui/useMediaPage";
import { useRevealMore } from "../components/ui/useRevealMore";
import { mediaRequestUrl, stillPreviewUrl } from "../src/media/media-url";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test("a search or filter is the same library; another project or shot is not", () => {
  expect(sameLibrary("/api/projects/a/videos?limit=24&filter=all&q=", "/api/projects/a/videos?limit=24&filter=unassigned&q=rain")).toBe(
    true,
  );
  expect(sameLibrary("/api/projects/a/videos?limit=24&q=", "/api/projects/b/videos?limit=24&q=")).toBe(false);
  expect(sameLibrary("/api/projects/a/videos?shotId=1", "/api/projects/a/videos?shotId=2")).toBe(false);
});

test("a new search keeps the list on screen until its answer replaces it", async () => {
  const answers: Record<string, (body: unknown) => void> = {};
  vi.stubGlobal(
    "fetch",
    vi.fn(
      (url: string) =>
        new Promise((resolve) => {
          answers[new URL(url, "http://local").searchParams.get("q") ?? ""] = (body) => resolve(new Response(JSON.stringify(body)));
        }),
    ),
  );
  const { result, rerender } = renderHook(({ url }) => useMediaPage<{ id: string }>(url, "videos"), {
    initialProps: { url: "/api/projects/a/videos?limit=24&q=" },
  });
  act(() => {
    void result.current.load(true);
  });
  await act(async () => answers[""]({ videos: [{ id: "one" }, { id: "two" }] }));
  expect(result.current.data.map((row) => row.id)).toEqual(["one", "two"]);

  rerender({ url: "/api/projects/a/videos?limit=24&q=two" });
  act(() => {
    void result.current.load(true);
  });
  expect(result.current.data.map((row) => row.id)).toEqual(["one", "two"]);
  await act(async () => answers["two"]({ videos: [{ id: "two" }] }));
  expect(result.current.data.map((row) => row.id)).toEqual(["two"]);

  rerender({ url: "/api/projects/b/videos?limit=24&q=two" });
  expect(result.current.data).toEqual([]);
});

test("a long list mounts a page at a time as its end nears the viewport", async () => {
  const observers: Array<(entries: Array<{ isIntersecting: boolean }>) => void> = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: (entries: Array<{ isIntersecting: boolean }>) => void) {
        observers.push(callback);
      }
      observe() {}
      disconnect() {}
    },
  );
  function List({ query }: { query: string }) {
    const { shown, sentinel } = useRevealMore(3, query);
    const items = Array.from({ length: 8 }, (_, index) => index);
    return (
      <>
        {items.slice(0, shown).map((item) => (
          <i key={item} />
        ))}
        {shown < items.length && <b ref={sentinel} />}
      </>
    );
  }
  const view = render(<List query="" />);
  expect(view.container.querySelectorAll("i")).toHaveLength(3);
  act(() => observers.at(-1)!([{ isIntersecting: true }]));
  expect(view.container.querySelectorAll("i")).toHaveLength(6);
  act(() => observers.at(-1)!([{ isIntersecting: true }]));
  expect(view.container.querySelectorAll("i")).toHaveLength(8);
  expect(view.container.querySelector("b")).toBeNull();
  view.rerender(<List query="rain" />);
  await waitFor(() => expect(view.container.querySelectorAll("i")).toHaveLength(3));
});

test("grid stills use the server preview for project files and the original otherwise", () => {
  expect(stillPreviewUrl("/project-media/p/characters/ada/ada.png")).toBe("/api/project-media/p/characters/ada/ada.png?thumbnail=1");
  expect(stillPreviewUrl("/project-media/p/scenes/take.mp4")).toBe(mediaRequestUrl("/project-media/p/scenes/take.mp4"));
  expect(stillPreviewUrl("/data/assets/images/a.png")).toBe("/api/media/images/a.png");
});

test("versioned media URLs attach a cache-busting query so replaced files get a new /_next/image key", () => {
  expect(mediaRequestUrl("/project-media/p/unassigned/images/view-01.png")).toBe("/api/project-media/p/unassigned/images/view-01.png");
  expect(mediaRequestUrl("/project-media/p/unassigned/images/view-01.png", 1700000000000)).toBe(
    "/api/project-media/p/unassigned/images/view-01.png?v=1700000000000",
  );
  expect(mediaRequestUrl("/project-media/p/scenes/take-01.mp4?thumbnail=1", 1700000000000)).toBe(
    "/api/project-media/p/scenes/take-01.mp4?thumbnail=1&v=1700000000000",
  );
  expect(mediaRequestUrl("/project-media/p/unassigned/images/view-01.png", null)).toBe(
    "/api/project-media/p/unassigned/images/view-01.png",
  );
});

test("every card picture is a versioned URL, so a file recreated under a freed name is not served from the image cache", async () => {
  // Source check, because the harm needs a production server: MediaCard draws through /_next/image,
  // which caches by URL past the file's own no-cache. Deleting the newest take frees its number, the
  // next take lands on the same path, and an unversioned card URL showed the deleted picture.
  // Each card's imgSrc/thumbSrc must be a mediaRequestUrl(path, version) call or a const holding one.
  const { readFileSync, readdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? files(join(dir, entry.name)) : entry.name.endsWith(".tsx") ? [join(dir, entry.name)] : [],
    );
  const versioned = (expression: string) => /mediaRequestUrl\([^()]*(\([^()]*\)[^()]*)*,[^)]+\)/.test(expression);
  let checked = 0;
  for (const file of files("components")) {
    const text = readFileSync(file, "utf8");
    for (const prop of text.matchAll(/(imgSrc|thumbSrc)=\{([^}]*)\}/g)) {
      const opened = [...text.slice(0, prop.index).matchAll(/<([A-Z]\w*)/g)].at(-1)?.[1];
      if (opened !== "MediaCard") continue;
      let expression = prop[2].trim();
      if (/^\w+$/.test(expression)) {
        const definition = [...text.slice(0, prop.index).matchAll(new RegExp(`const ${expression} =\\s+([^;]*);`, "g"))].at(-1);
        expect(definition, `${file}: ${prop[1]}={${expression}} has no const`).toBeTruthy();
        expression = definition![1];
      }
      expect(versioned(expression), `${file}: ${prop[1]}={${prop[2]}}`).toBe(true);
      checked++;
    }
  }
  expect(checked).toBeGreaterThanOrEqual(6);
});

test("cards draw stills from the original, never the small preview", async () => {
  // Source check, because the harm is visual: MediaCard sizes its own copy through next/image, and a
  // preview handed to it is upscaled and compressed twice, so cards turn soft. Small plain images keep it.
  const { readFileSync, readdirSync } = await import("node:fs");
  const { join } = await import("node:path");
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
      entry.isDirectory() ? files(join(dir, entry.name)) : entry.name.endsWith(".tsx") ? [join(dir, entry.name)] : [],
    );
  for (const file of files("components")) {
    const text = readFileSync(file, "utf8");
    expect(text, file).not.toMatch(/(imgSrc|thumbSrc|poster)=\{[^}]*stillPreviewUrl/);
    expect(text, file).not.toMatch(/const (mediaUrl|storyboardUrl) =\s[^;]*stillPreviewUrl/);
  }
});
