/*
  Build a pre-filled GitHub bug-report URL for `.github/ISSUE_TEMPLATE/bug_report.yml`.
  Nothing is sent over the network until the user reviews and submits on GitHub.
  Project names, prompts, file paths, user names and secrets are stripped, and
  the final URL is bounded to BUG_REPORT_MAX_URL_LENGTH.
*/

export const GITHUB_BUG_REPORT_BASE = "https://github.com/valryn-studio/valryn-studio/issues/new";
export const BLANK_BUG_REPORT_URL = `${GITHUB_BUG_REPORT_BASE}?template=bug_report.yml`;
export const DISCORD_INVITE_URL = "https://discord.gg/nTwQeFQ4kq";
/** Safe URL length across browsers and GitHub's query string limits. */
export const BUG_REPORT_MAX_URL_LENGTH = 2000;

/** Maps Valryn's provider id to the exact dropdown option in `.github/ISSUE_TEMPLATE/bug_report.yml`. */
export function mapBugReportProvider(provider?: string | null, bundledComfy?: boolean): string {
  switch (provider) {
    case "local":
      return bundledComfy ? "Local ComfyUI (Bundled)" : "Local ComfyUI (Existing install)";
    case "fal":
      return "FAL.AI";
    case "modal":
      return "Modal";
    case "runninghub":
      return "RunningHub";
    default:
      return "None / UI or Editing only";
  }
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Text of the user's own that an error may quote, for `sanitizeBugReportError` to take out. */
export interface PrivateText {
  projectNames?: string[];
  /** Characters, places, scenes, folders and the like, matched as whole words. */
  names?: string[];
  /** Prompts, descriptions and dialogue, matched as written or as JSON quotes them. */
  texts?: string[];
  /** Project folders, wherever they are. */
  roots?: string[];
}

const PROJECT_DIRS = "scenes|characters|locations|objects|exports|cut|unassigned|subtitles|voices|notes|assets|\\.valryn";
const FILE_TYPES =
  "mp4|mov|webm|mkv|avi|m4v|wav|mp3|flac|m4a|aac|ogg|opus|png|jpe?g|webp|gif|bmp|tiff?|json|srt|vtt|ass|md|txt|log|html|css|zip|exe|dll|py|mjs|cjs|js|ts|cube|pdf|part|safetensors|gguf|pth?|onnx|db";

/**
 * A path runs to the first file type, else to the end of its line or the next
 * quote, colon or bracket: a folder name may hold spaces, commas, dots and
 * apostrophes, so where an unquoted one stops cannot be told, and losing some
 * of the message is better than sending a name.
 */
function pathPattern(roots: string[]): RegExp {
  const starts = [
    ...roots.map((root) =>
      root
        .split(/[\\/]+/)
        .map(escapeRegExp)
        .join("[\\\\/]+"),
    ),
    "(?<![A-Za-z0-9])[A-Za-z]:[\\\\/]",
    "(?<![^\\s\"'(=\\[])\\\\\\\\[^\\s\\\\]",
    "(?<![\\w.])~?/(?:Users|home|Volumes|private|var|tmp|opt|mnt|root)/",
    `(?<![\\w\\\\/.-])(?:${PROJECT_DIRS})[\\\\/]`,
  ];
  const inside = '[^\\r\\n"<>|:]';
  return new RegExp(`(?:${starts.join("|")})(?:${inside}*?\\.(?:${FILE_TYPES})(?![\\w\\\\/-]|\\.\\w)|${inside}*)`, "giu");
}

const longestFirst = (values: string[] = []) =>
  [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort((a, b) => b.length - a.length);

/** Strip keys, credentials, file paths and the user's own names and text from an error before it goes into a GitHub issue URL. */
export function sanitizeBugReportError(raw: string, own: PrivateText = {}): string {
  let text = String(raw ?? "");
  if (!text.trim()) return "";

  // Redact URL userinfo (user:pass@host)
  text = text.replace(/(https?:\/\/)([^/\s@]+)@/gi, "$1<redacted>@");

  // Redact auth headers and key/token/secret query or key=value pairs
  text = text.replace(/\b(Bearer|Key|Token)\s+[A-Za-z0-9._:/+=~-]{6,}/gi, "$1 <redacted>");
  text = text.replace(/\b(api[_-]?key|token|secret|password|authorization)\s*[:=]\s*["']?[^\s"',;}{]+["']?/gi, "$1=<redacted>");

  // Redact known secret token prefixes (Modal, OpenAI, GitHub, Google, FAL, etc.)
  text = text.replace(/\b(?:ak|as|wk|ws|sk|pk|ghp|gho|ghu|ghs|ghr|github_pat|AIza|fal)[-_][A-Za-z0-9._-]{8,}/g, "<redacted>");

  for (const written of longestFirst(own.texts)) {
    text = text.replaceAll(written, "<text>").replaceAll(JSON.stringify(written).slice(1, -1), "<text>");
  }

  // Before the names: a name replaced inside a path would end the path there.
  text = text.replace(pathPattern(longestFirst(own.roots)), "<path>");

  const projects = new Set(longestFirst(own.projectNames));
  for (const name of longestFirst([...projects, ...(own.names ?? [])])) {
    if (name.length < 2) continue;
    // Chinese has no spaces between words, so only a letter or digit of another script bounds a name.
    const han = /\p{Script=Han}/u;
    const before = han.test(name[0]) ? "" : "(?<![\\p{L}\\p{N}])";
    const after = han.test(name[name.length - 1]) ? "" : "(?![\\p{L}\\p{N}])";
    text = text.replace(new RegExp(`${before}${escapeRegExp(name)}${after}`, "giu"), projects.has(name) ? "<project>" : "<name>");
  }

  return text.replace(/\s+/g, " ").trim();
}

export interface BugReportInput {
  version: string;
  install?: "portable" | "source";
  provider?: string | null;
  bundledComfy?: boolean;
  system?: string | null;
  error?: string | null;
  own?: PrivateText;
}

/** Build a safe, bounded GitHub issue form URL with version, provider, system and optional redacted error. */
export function buildBugReportUrl(input: BugReportInput): string {
  const params = new URLSearchParams();
  params.set("template", "bug_report.yml");
  const ver = input.version.startsWith("v") ? input.version : `v${input.version}`;
  params.set("version", input.install ? `${ver} (${input.install})` : ver);
  params.set("provider", mapBugReportProvider(input.provider, input.bundledComfy));
  if (input.system?.trim()) params.set("system", input.system.trim());

  const cleaned = input.error ? sanitizeBugReportError(input.error, input.own) : "";
  if (!cleaned) {
    return `${GITHUB_BUG_REPORT_BASE}?${params.toString()}`;
  }

  const baseWithoutLogs = `${GITHUB_BUG_REPORT_BASE}?${params.toString()}`;
  if (baseWithoutLogs.length >= BUG_REPORT_MAX_URL_LENGTH - 20) {
    return baseWithoutLogs;
  }

  // Binary search the longest prefix of `cleaned` that keeps the encoded URL within BUG_REPORT_MAX_URL_LENGTH.
  const testWith = (slice: string) => {
    const next = new URLSearchParams(params);
    next.set("logs", slice);
    return `${GITHUB_BUG_REPORT_BASE}?${next.toString()}`;
  };

  const full = testWith(cleaned);
  if (full.length <= BUG_REPORT_MAX_URL_LENGTH) return full;

  let lo = 0;
  let hi = cleaned.length;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2);
    if (testWith(`${cleaned.slice(0, mid)}…`).length <= BUG_REPORT_MAX_URL_LENGTH) lo = mid;
    else hi = mid - 1;
  }
  return lo > 0 ? testWith(`${cleaned.slice(0, lo)}…`) : baseWithoutLogs;
}
