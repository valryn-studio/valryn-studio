import fs from "fs";
import path from "path";
import { z } from "zod";
import { VIDEO_QUALITIES } from "../../media/dims";

/*
  Workflow plugins: video or still models beside the built-in ones.

  A plugin is one JSON file in `config/workflows/`, tracked with the install,
  or in `data/workflows/`, this installation's personal plugins, which git
  ignores and so never leave the machine. Both folders are read alike; an id
  may appear in only one of them. Each file is
  checked against the schema below when the list is read, so a bad file is
  reported by name and reason rather than skipped or half-used.

  Two runtimes:
  - `fal`: one FAL endpoint per kind of conditioning (text only, start/end
    frames, references), each with its own request body, where a value written
    exactly as `{{name}}` is filled from the shot (`{{name|string}}` sends it
    as text, for endpoints that take numbers as strings) and every other value
    is sent as written.
  - `comfyui`: an unmodified ComfyUI API-format export and, for each value
    Valryn fills, the `[node id, input name]` it goes to. Frames must go to a
    LoadImage `image` input, which is how the worker uploads and stages them.
    Image references go to one node's numbered slots (`references`): each
    image gets its own LoadImage wired to `<input_prefix><index>`, counted
    from `first_index`. Still (`image`) plugins are ComfyUI only.

  Built-in models keep their TypeScript graph builders and fixtures; a plugin
  never replaces them. A queued job copies the plugin it was queued with into
  its params, so editing or deleting the file later changes no queued work.
*/

/** Values a FAL request may name as `{{name}}`. Frame and reference values are uploaded files; `reference_audio` is the shot's audio references and guide speech. */
export const FAL_VARIABLES = [
  "prompt",
  "seed",
  "duration_s",
  "resolution",
  "aspect_ratio",
  "start_frame",
  "end_frame",
  "reference_images",
  "reference_audio",
] as const;
type FalVariable = (typeof FAL_VARIABLES)[number];

const binding = z.tuple([z.string().min(1), z.string().min(1)]);

const comfyRuntime = z
  .object({
    type: z.literal("comfyui"),
    graph: z.record(z.string(), z.object({ class_type: z.string().min(1), inputs: z.record(z.string(), z.unknown()) }).passthrough()),
    inputs: z
      .object({
        prompt: binding,
        seed: binding,
        width: binding.optional(),
        height: binding.optional(),
        frames: binding.optional(),
        fps: binding.optional(),
        start_frame: binding.optional(),
        end_frame: binding.optional(),
      })
      .strict(),
    /** Image references, one LoadImage each, wired to `node`'s `<input_prefix>0`, `<input_prefix>1`, ... */
    references: z
      .object({
        node: z.string().min(1),
        input_prefix: z.string().min(1),
        /** The first slot's number: 0 for H3's `ref_image_0`, 1 for Qwen Image's `image_1`. */
        first_index: z.number().int().nonnegative().default(0),
        max: z.number().int().positive(),
      })
      .strict()
      .optional(),
  })
  .strict();

const falEndpoint = z
  .object({
    endpoint: z.string().regex(/^[a-z0-9][\w.-]*(\/[\w.-]+)+$/, "A FAL endpoint id, such as owner/model/task."),
    input: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  })
  .strict();

const falRuntime = z
  .object({
    type: z.literal("fal"),
    endpoints: z
      .object({
        text: falEndpoint.optional(),
        frames: falEndpoint.optional(),
        references: falEndpoint.optional(),
      })
      .strict()
      .refine((e) => e.text || e.frames || e.references, "Name at least one endpoint."),
    /** Project video quality -> the value sent as `{{resolution}}`. A quality left out cannot render. */
    resolutions: z.partialRecord(z.enum(VIDEO_QUALITIES), z.string().min(1)),
    /** USD per output second by sent resolution, with its source. A resolution without a price, or null pricing, is unknown cost. */
    pricing: z
      .object({
        per_second_usd: z.record(z.string(), z.number().nonnegative()),
        source: z.string().url(),
        retrieved: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
      })
      .strict()
      .nullable(),
  })
  .strict();

export const workflowPluginSchema = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]{1,62}$/, "Use lowercase letters, digits and dashes."),
    name: z.string().min(1).max(60),
    kind: z.enum(["video", "image"]),
    /** Video: the shortest and longest take the model renders, in seconds. */
    duration_s: z.tuple([z.number().positive(), z.number().positive()]).optional(),
    runtime: z.discriminatedUnion("type", [comfyRuntime, falRuntime]),
  })
  .strict()
  .superRefine((plugin, ctx) => {
    const runtime = plugin.runtime;
    if (plugin.kind === "video") {
      if (!plugin.duration_s)
        ctx.addIssue({ code: "custom", path: ["duration_s"], message: "A video plugin gives its shortest and longest take." });
      else if (plugin.duration_s[0] > plugin.duration_s[1])
        ctx.addIssue({ code: "custom", path: ["duration_s"], message: "The shortest take is longer than the longest." });
    } else {
      if (plugin.duration_s) ctx.addIssue({ code: "custom", path: ["duration_s"], message: "A still has no duration." });
      if (runtime.type !== "comfyui")
        ctx.addIssue({ code: "custom", path: ["runtime", "type"], message: "Still plugins are ComfyUI workflows." });
      else
        for (const key of ["frames", "fps", "start_frame", "end_frame"] as const) {
          if (runtime.inputs[key])
            ctx.addIssue({ code: "custom", path: ["runtime", "inputs", key], message: "A still takes no frames, fps or frame anchors." });
        }
    }
    if (runtime.type === "fal") {
      for (const kind of ["text", "frames", "references"] as const) {
        const entry = runtime.endpoints[kind];
        if (!entry) continue;
        for (const [key, value] of Object.entries(entry.input)) {
          const name = variableName(value);
          if (typeof value === "string" && value.includes("{{") && !name) {
            ctx.addIssue({
              code: "custom",
              path: ["runtime", "endpoints", kind, "input", key],
              message: "A filled value is exactly {{name}} or {{name|string}}, with nothing around it.",
            });
          } else if (name && !(FAL_VARIABLES as readonly string[]).includes(name)) {
            ctx.addIssue({
              code: "custom",
              path: ["runtime", "endpoints", kind, "input", key],
              message: `Unknown value {{${name}}}; use one of ${FAL_VARIABLES.join(", ")}.`,
            });
          }
        }
        const sends = new Set(Object.values(entry.input).map(variableName));
        const needs = kind === "frames" ? "start_frame" : kind === "references" ? "reference_images" : null;
        if (!sends.has("prompt"))
          ctx.addIssue({ code: "custom", path: ["runtime", "endpoints", kind, "input"], message: "Send {{prompt}}." });
        if (needs && !sends.has(needs))
          ctx.addIssue({
            code: "custom",
            path: ["runtime", "endpoints", kind, "input"],
            message: `A ${kind} endpoint sends {{${needs}}}.`,
          });
      }
    } else {
      for (const [key, target] of Object.entries(runtime.inputs)) {
        if (!target) continue;
        const node = runtime.graph[target[0]];
        if (!node) {
          ctx.addIssue({ code: "custom", path: ["runtime", "inputs", key], message: `Node '${target[0]}' is not in the graph.` });
        } else if (!(target[1] in node.inputs)) {
          ctx.addIssue({ code: "custom", path: ["runtime", "inputs", key], message: `Node '${target[0]}' has no input '${target[1]}'.` });
        } else if ((key === "start_frame" || key === "end_frame") && (node.class_type !== "LoadImage" || target[1] !== "image")) {
          ctx.addIssue({ code: "custom", path: ["runtime", "inputs", key], message: "Frames go to a LoadImage node's 'image' input." });
        }
      }
      if (runtime.references && !runtime.graph[runtime.references.node]) {
        ctx.addIssue({
          code: "custom",
          path: ["runtime", "references", "node"],
          message: `Node '${runtime.references.node}' is not in the graph.`,
        });
      }
    }
  });

export type WorkflowPlugin = z.infer<typeof workflowPluginSchema>;
export type FalWorkflowRuntime = z.infer<typeof falRuntime>;
export type ComfyWorkflowRuntime = z.infer<typeof comfyRuntime>;

const VARIABLE = /^\{\{([a-z_]+)(\|string)?\}\}$/;

function variableName(value: unknown): string | null {
  return typeof value === "string" ? (VARIABLE.exec(value)?.[1] ?? null) : null;
}

// Plugin folder ---------------------------------------------------------------

export function workflowsDir(): string {
  return process.env.VALRYN_WORKFLOWS_DIR ?? path.resolve(process.cwd(), "config", "workflows");
}

/** This installation's own plugins: under the git-ignored data/, so they are never committed. */
export function personalWorkflowsDir(): string {
  return process.env.VALRYN_PERSONAL_WORKFLOWS_DIR ?? path.resolve(process.cwd(), "data", "workflows");
}

export interface InvalidWorkflow {
  file: string;
  error: string;
}

/**
 * Every plugin, read fresh so a file added or edited shows up without a
 * restart. A file that fails the schema, or repeats an id, is listed in
 * `invalid` with the reason.
 */
export function listWorkflowPlugins(): { workflows: WorkflowPlugin[]; invalid: InvalidWorkflow[] } {
  const workflows: WorkflowPlugin[] = [];
  const invalid: InvalidWorkflow[] = [];
  for (const [dir, label] of [
    [workflowsDir(), "config/workflows"],
    [personalWorkflowsDir(), "data/workflows"],
  ] as const) {
    readPluginFolder(dir, label, workflows, invalid);
  }
  return { workflows, invalid };
}

function readPluginFolder(dir: string, label: string, workflows: WorkflowPlugin[], invalid: InvalidWorkflow[]): void {
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(dir)
      .filter((name) => name.toLowerCase().endsWith(".json"))
      .sort();
  } catch {
    return;
  }
  for (const name of names) {
    const file = `${label}/${name}`;
    let raw: unknown;
    try {
      raw = JSON.parse(fs.readFileSync(path.join(dir, name), "utf-8").replace(/^﻿/, ""));
    } catch (err: any) {
      invalid.push({ file, error: `Not valid JSON: ${err.message}` });
      continue;
    }
    const parsed = workflowPluginSchema.safeParse(raw);
    if (!parsed.success) {
      invalid.push({ file, error: parsed.error.issues.map((issue) => `${issue.path.join(".") || "(file)"}: ${issue.message}`).join("; ") });
    } else if (workflows.some((plugin) => plugin.id === parsed.data.id)) {
      invalid.push({ file, error: `Another plugin already uses id '${parsed.data.id}'.` });
    } else {
      workflows.push(parsed.data);
    }
  }
}

export function getWorkflowPlugin(id: string): WorkflowPlugin | null {
  return listWorkflowPlugins().workflows.find((plugin) => plugin.id === id) ?? null;
}

/** ComfyUI plugins run on Local, Modal and RunningHub; FAL plugins on FAL. */
export function workflowRunsOn(plugin: WorkflowPlugin, provider: "fal" | "local" | "modal" | "runninghub"): boolean {
  return plugin.runtime.type === "fal" ? provider === "fal" : provider !== "fal";
}

/** What a client may see: no graph, no request body. */
export function workflowSummary(plugin: WorkflowPlugin) {
  const runtime = plugin.runtime;
  return {
    id: plugin.id,
    name: plugin.name,
    kind: plugin.kind,
    runtime: runtime.type,
    duration_s: plugin.duration_s,
    ...(runtime.type === "fal"
      ? {
          conditioning: (["text", "frames", "references"] as const).filter((kind) => runtime.endpoints[kind]),
          resolutions: runtime.resolutions,
          per_second_usd: runtime.pricing?.per_second_usd ?? null,
        }
      : { conditioning: runtime.references ? ["references"] : runtime.inputs.start_frame ? ["text", "frames"] : ["text"] }),
  };
}

// Filling a plugin ------------------------------------------------------------

/** The FAL endpoint and body for a shot's conditioning, or why the plugin cannot render it. */
export function falWorkflowEndpoint(plugin: WorkflowPlugin, mode: string | undefined): z.infer<typeof falEndpoint> {
  if (plugin.runtime.type !== "fal") throw new Error(`${plugin.name} is a ComfyUI workflow, not a FAL one.`);
  const kind = mode === "Ref2VA" ? "references" : mode === "T2VA" ? "text" : "frames";
  const endpoint = plugin.runtime.endpoints[kind];
  if (!endpoint) {
    const what = kind === "references" ? "reference" : kind === "text" ? "text-only" : "start/end frame";
    throw Object.assign(new Error(`${plugin.name} has no ${what} endpoint, so it cannot render this shot.`), { status: 400 });
  }
  return endpoint;
}

/**
 * The FAL request body: `{{name}}` values filled from `values`, every other
 * value as written. A value with nothing to fill it is left out, so the
 * endpoint's own default applies. File values must already be uploaded URLs.
 */
export function buildFalWorkflowInput(
  body: Record<string, string | number | boolean>,
  values: Partial<Record<FalVariable, unknown>>,
): Record<string, unknown> {
  const input: Record<string, unknown> = {};
  for (const [key, template] of Object.entries(body)) {
    const name = variableName(template) as FalVariable | null;
    if (!name) {
      input[key] = template;
      continue;
    }
    const value = values[name];
    if (value === undefined || value === null || (Array.isArray(value) && value.length === 0)) continue;
    input[key] = (template as string).endsWith("|string}}") ? String(value) : value;
  }
  return input;
}

/** The FAL resolution a project quality sends, or why it cannot. */
export function falWorkflowResolution(plugin: WorkflowPlugin, videoQuality: string): string {
  if (plugin.runtime.type !== "fal") throw new Error(`${plugin.name} is not a FAL workflow.`);
  const sent = plugin.runtime.resolutions[videoQuality as (typeof VIDEO_QUALITIES)[number]];
  if (!sent) throw Object.assign(new Error(`${plugin.name} has no resolution for ${videoQuality} projects.`), { status: 400 });
  return sent;
}

/** Published price for one take, or null (unknown) when the plugin has none. */
export function estimateFalWorkflowCost(
  pricing: FalWorkflowRuntime["pricing"],
  resolution: string,
  durationS: number,
): { totalUsd: number | null; breakdown: string } {
  const rate = pricing?.per_second_usd[resolution];
  if (rate === undefined || !Number.isFinite(durationS)) {
    return { totalUsd: null, breakdown: `Cost unknown: this workflow publishes no price at ${resolution}` };
  }
  return {
    totalUsd: Number((rate * durationS).toFixed(4)),
    breakdown: `${durationS}s x $${rate}/s @ ${resolution} (rates as of ${pricing!.retrieved})`,
  };
}

/** The plugin's ComfyUI graph with the shot's values put where the plugin says. */
export function buildComfyWorkflowGraph(
  runtime: ComfyWorkflowRuntime,
  values: {
    prompt: string;
    seed: number;
    width?: number;
    height?: number;
    frames?: number;
    fps?: number;
    start_frame?: string | null;
    end_frame?: string | null;
    reference_images?: string[];
  },
): Record<string, any> {
  const graph = structuredClone(runtime.graph) as Record<string, any>;
  const images = values.reference_images ?? [];
  if (runtime.references) {
    const { node, input_prefix, first_index, max } = runtime.references;
    if (images.length === 0) throw Object.assign(new Error("This workflow needs at least one image reference."), { status: 400 });
    if (images.length > max)
      throw Object.assign(new Error(`This workflow takes up to ${max} image references; this shot has ${images.length}.`), { status: 400 });
    images.forEach((image, index) => {
      const id = `ref_image_${index}`;
      if (graph[id]) throw new Error(`The workflow graph already has a node '${id}'.`);
      graph[id] = { class_type: "LoadImage", inputs: { image } };
      graph[node].inputs[`${input_prefix}${first_index + index}`] = [id, 0];
    });
  } else if (images.length > 0) {
    throw Object.assign(new Error("This workflow takes no references."), { status: 400 });
  }
  for (const [key, target] of Object.entries(runtime.inputs)) {
    if (!target) continue;
    const value = values[key as keyof typeof values];
    if (value === undefined || value === null) {
      if (key === "start_frame" || key === "end_frame") {
        // An unfilled frame slot would send the export's placeholder file name.
        throw Object.assign(new Error(`This workflow needs a ${key === "start_frame" ? "Start" : "End"} frame.`), { status: 400 });
      }
      continue;
    }
    graph[target[0]].inputs[target[1]] = value;
  }
  return graph;
}
