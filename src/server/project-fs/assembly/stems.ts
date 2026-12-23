import { constants, createWriteStream } from "node:fs";
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import yazl from "yazl";
import { FFMPEG_TIMEOUT_MS } from "../../assemble";
import { ffmpegPath } from "../../media/ffmpeg";
import { duckFilter } from "../../media/loudness";
import { nextExportPath } from "../export-name";
import { type Cue, srtText } from "../media-helpers";
import { resolveNewProjectPath, resolveProjectPath } from "../paths";
import { fromRoot, graphFile, run } from "./ffmpeg";
import { laneSounds, type PlacedSound } from "./mix";
import type { Render } from "./render";
import type { FilmVersion } from "./types";

const STEM_LABELS: Record<"film" | "narration" | "music", string> = {
  film: "Take sound: each take's own audio, its dialogue and effects",
  narration: "Narration: narration cues laid over the film",
  music: "Music: music cues, faded and ducked under dialogue and speech as in the preview",
};

/**
 * The cut for another editor, as one zip in exports/: the silent picture, a
 * full-length WAV stem for the takes' own sound and for each kind of cue the
 * cut has, the subtitles as SRT (the cut's own, else shot dialogue), and a README. Every file starts at 0:00, so
 * laying them all at the start of a timeline lines them up. Stems are placed
 * and ducked exactly as the preview mixes them, before its loudness levelling.
 */
export async function writeStems(
  { root, work, total, plan: { items, scene, projectName: filmName } }: Render,
  joined: string,
  takeSound: string,
  version: FilmVersion,
  sounds: PlacedSound[],
  subtitles: Cue[],
) {
  const projectName = version.language ? `${filmName}-${version.language}` : filmName;
  const subtitleFile = version.subtitle_file?.path;
  const out = path.join(work, "stems");
  await mkdir(out);
  await run(
    ffmpegPath(),
    ["-v", "error", "-y", "-i", joined, "-map", "0:v:0", "-an", "-c:v", "copy", "-movflags", "+faststart", path.join(out, "picture.mp4")],
    { timeout: FFMPEG_TIMEOUT_MS },
  );

  /*
    The takes' sound is the joined WAV itself, not the film's AAC: each AAC
    piece keeps its encoder priming, which players skip by timestamp but a WAV
    would keep, slipping the stem behind the picture at every cut.
  */
  const inputs = ["-i", takeSound];
  // Even frames like a placed cue's: the takes' sound is the ducked music's key, and uneven frames can end that tap early.
  const filters = [`[0:a:0]apad,atrim=end=${total},asetnsamples=n=1024:p=0[taken]`];
  for (const sound of sounds) inputs.push("-i", fromRoot(root, await resolveProjectPath(root, sound.path)));
  const lanes = laneSounds(sounds, 1, total);
  filters.push(...lanes.filters);
  const placed = lanes.lanes;
  const mixOf = (labels: string[], name: string) =>
    filters.push(
      labels.length === 1
        ? `[${labels[0]}]anull[${name}]`
        : `${labels.map((label) => `[${label}]`).join("")}amix=inputs=${labels.length}:normalize=0:duration=first[${name}]`,
    );
  // A take's sound separated from its picture is still the takes' sound: it goes in that stem.
  mixOf(["taken", ...placed.filter((sound) => sound.kind === "dialogue" || sound.kind === "effects").map((sound) => sound.label)], "takes");
  const voices = placed.filter((sound) => sound.kind === "narration").map((sound) => sound.label);
  const music = placed.filter((sound) => sound.kind === "music");
  const stems: Array<{ kind: keyof typeof STEM_LABELS; label: string }> = [{ kind: "film", label: "film" }];
  const ducked = music.filter((sound) => sound.duck).map((sound) => sound.label);
  if (ducked.length) {
    // The same key as the preview: the takes' sound, plus any narration laid over it.
    filters.push("[takes]asplit=2[film][filmkey]");
    let key = "filmkey";
    if (voices.length) {
      mixOf(voices, "voicemix");
      filters.push("[voicemix]asplit=2[narration][voicekey]", "[filmkey][voicekey]amix=inputs=2:normalize=0:duration=first[key]");
      key = "key";
    }
    mixOf(ducked, "bed");
    filters.push(duckFilter("bed", key, "ducked"));
    const plain = music.filter((sound) => !sound.duck).map((sound) => sound.label);
    mixOf(["ducked", ...plain], "music");
  } else {
    filters.push("[takes]anull[film]");
    if (voices.length) mixOf(voices, "narration");
    if (music.length)
      mixOf(
        music.map((sound) => sound.label),
        "music",
      );
  }
  if (voices.length) stems.push({ kind: "narration", label: "narration" });
  if (music.length) stems.push({ kind: "music", label: "music" });
  const names = stems.map((stem, index) => `${index + 1}-${stem.kind === "film" ? "take-sound" : stem.kind}.wav`);
  await run(
    ffmpegPath(),
    [
      "-v",
      "error",
      "-y",
      ...inputs,
      ...(await graphFile(work, "stems", filters)),
      ...stems.flatMap((stem, index) => [
        "-map",
        `[${stem.label}]`,
        "-c:a",
        "pcm_s24le",
        "-ar",
        "48000",
        "-ac",
        "2",
        "-t",
        String(total),
        path.join(out, names[index]),
      ]),
    ],
    { timeout: FFMPEG_TIMEOUT_MS, cwd: root },
  );

  const files = ["picture.mp4", ...names];
  if (subtitles.length) {
    await writeFile(path.join(out, "subtitles.srt"), srtText(subtitles), "utf8");
    files.push("subtitles.srt");
  }
  const minutes = `${Math.floor(total / 60)}:${String(Math.floor(total % 60)).padStart(2, "0")}`;
  await writeFile(
    path.join(out, "README.txt"),
    [
      `${scene ? `Scene "${scene.data.name}"` : "Film"}, ${minutes}, ${items.length} edit item${items.length === 1 ? "" : "s"}, exported by Valryn Studio ${new Date().toISOString()}.`,
      "",
      "Every file starts at 0:00 and runs the whole film. Put each on its own track at the start of the timeline and they line up.",
      "",
      "picture.mp4  The cut, picture only, 24 fps.",
      ...stems.map((stem, index) => `${names[index]}  ${STEM_LABELS[stem.kind]}.`),
      ...(subtitles.length
        ? [
            subtitleFile
              ? `subtitles.srt  The cut's subtitles, from ${subtitleFile}, on the film's clock.`
              : "subtitles.srt  Shot dialogue, timed by rule from each shot's speech, not measured.",
          ]
        : []),
      "",
      "Audio is 48 kHz 24-bit WAV, at the levels the preview places it, before the preview's loudness levelling.",
      "",
    ].join("\r\n"),
    "utf8",
  );
  files.push("README.txt");

  const exportsDir = await resolveNewProjectPath(root, "exports");
  await mkdir(exportsDir, { recursive: true });
  const outRel = await nextExportPath(root, projectName, "zip", scene?.path);
  const filename = path.posix.basename(outRel);
  const folder = filename.replace(/\.zip$/i, "");
  const zipped = path.join(work, filename);
  await new Promise<void>((resolve, reject) => {
    const zip = new yazl.ZipFile();
    // Media is already compressed and WAV barely shrinks; storing keeps a long film quick to export.
    for (const name of files)
      zip.addFile(path.join(out, name), `${folder}/${name}`, { compress: name.endsWith(".txt") || name.endsWith(".srt") });
    zip.outputStream.pipe(createWriteStream(zipped)).on("close", resolve).on("error", reject);
    zip.end();
  });
  await copyFile(zipped, await resolveNewProjectPath(root, outRel), constants.COPYFILE_EXCL);
  return {
    assembled: true,
    path: outRel,
    sidecar_path: null,
    duration_s: total,
    items: items.length,
    missing_shots: [],
    subtitle_cues: subtitles.length,
    files,
    audio_policy: `Stems: ${stems.map((stem) => (stem.kind === "film" ? "take sound" : stem.kind)).join(", ")}; placed and ducked as the preview mixes them, not levelled.`,
  };
}
