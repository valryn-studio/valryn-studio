import path from "node:path";
import { FFMPEG_TIMEOUT_MS } from "../../assemble";
import { ffmpegPath } from "../../media/ffmpeg";
import { duckFilter, TRUE_PEAK_CEILING_DBTP } from "../../media/loudness";
import { resolveProjectPath } from "../paths";
import { fromRoot, graphFile, isSilent, JOIN_RATE, MIX_RATE, run } from "./ffmpeg";
import { EDGE_FADE_S } from "./items";
import type { Render } from "./render";
import type { FilmVersion, SoundCue } from "./types";

/* The film's sound: cues laid on lanes, music ducked under speech, and the mix brought to its delivery loudness. */

/** Samples in a millisecond at the mix's join rate: a cue starts on a whole millisecond, as adelay places it. */
const MS_SAMPLES = JOIN_RATE / 1000;

/**
 * The cues, each trimmed, faded and levelled, placed at their film times on as
 * few full-length lanes as they fit (sound `i` is input `firstInput + i`).
 * Cues of one kind and ducking that do not overlap share a lane, each padded
 * only to where the next one starts: a long film's mix then carries a few
 * full-length streams, not one per cue (184 cues each padded to a 12-minute
 * film took the mix 163 s). The mix sums the same samples either way.
 */
export function laneSounds(sounds: PlacedSound[], firstInput: number, total: number) {
  const placed = sounds.map((sound, index) => {
    const play = Math.min(sound.play_s, total - sound.start_s);
    const at = Math.round(sound.start_s * 1000) * MS_SAMPLES;
    // A millisecond to spare, so no cue is cut by the one after it however its length rounds.
    return { sound, index, play, at, end: at + Math.ceil(play * JOIN_RATE) + MS_SAMPLES };
  });
  const lanes: Array<{ kind: SoundCue["kind"]; duck: boolean; cues: typeof placed }> = [];
  for (const cue of [...placed].sort((a, b) => a.at - b.at || a.index - b.index)) {
    const lane = lanes.find(
      (entry) => entry.kind === cue.sound.kind && entry.duck === cue.sound.duck && entry.cues[entry.cues.length - 1].end <= cue.at,
    );
    if (lane) lane.cues.push(cue);
    else lanes.push({ kind: cue.sound.kind, duck: cue.sound.duck, cues: [cue] });
  }
  const filters: string[] = [];
  for (const [laneIndex, lane] of lanes.entries()) {
    const pieces = lane.cues.map((cue, order) => {
      const { sound, play } = cue;
      const fadeIn = Math.min(Math.max(EDGE_FADE_S, sound.fade_in_s ?? 0), play / 2);
      const fadeOut = Math.min(Math.max(EDGE_FADE_S, sound.fade_out_s ?? 0), play / 2);
      const next = lane.cues[order + 1];
      const chain = [
        `atrim=start=${Math.max(0, sound.trim_in_s ?? 0)}:duration=${play}`,
        "asetpts=PTS-STARTPTS",
        `aresample=${JOIN_RATE}`,
        // Never empty: an MP3 gives its length up to 50 ms past its last sample, so a cue cut to its very end may hold none, and FFmpeg fails on an empty sound before another.
        `apad=whole_len=${Math.ceil(play * JOIN_RATE)}`,
        ...(fadeIn ? [`afade=t=in:d=${fadeIn}`] : []),
        ...(fadeOut ? [`afade=t=out:st=${play - fadeOut}:d=${fadeOut}`] : []),
        `volume=${sound.gain_db ?? 0}dB`,
        // The lane's first cue is delayed to its start; each later one follows the one before, padded to exactly where it starts.
        ...(order ? [] : [`adelay=${cue.at / MS_SAMPLES}:all=1`]),
        // adelay stamps a trimmed sound's lead-in wrongly, so the closing trim would drop the delay; count samples afresh.
        "asetpts=N/SR/TB",
        ...(next ? [`apad=whole_len=${next.at - (order ? cue.at : 0)}`, `atrim=end_sample=${next.at - (order ? cue.at : 0)}`] : []),
      ];
      filters.push(`[${firstInput + cue.index}:a:0]${chain.join(",")}[c${laneIndex}_${order}]`);
      return `[c${laneIndex}_${order}]`;
    });
    filters.push(
      `${pieces.join("")}${pieces.length > 1 ? `concat=n=${pieces.length}:v=0:a=1,asetpts=N/SR/TB,` : "anull,"}apad,atrim=end=${total},` +
        /*
        Even frames, the samples unchanged. Cues at the mix's own rate reach it
        in apad's and atrim's uneven frames, and FFmpeg 7 then ended the ducked
        music's tap up to a second early, at random.
      */
        `asetnsamples=n=1024:p=0[s${laneIndex}]`,
    );
  }
  return { filters, lanes: lanes.map((lane, index) => ({ label: `s${index}`, kind: lane.kind, duck: lane.duck })) };
}

/**
 * Bring a mix to its delivery loudness and hold it under the true-peak
 * ceiling: loudnorm measures it in one pass and applies one linear gain in a
 * second (dynamic only when the ceiling forces it), then a limiter running at
 * loudnorm's 192 kHz (so it limits true peaks, not just samples) catches what
 * is left, half a dB under the ceiling to leave room for the AAC encoder.
 */
async function master(
  work: string,
  mixed: string,
  lufs: number,
  ceiling: number,
  total: number,
  tag = "",
): Promise<{ path: string; input_lufs: number | null }> {
  const target = `I=${lufs}:TP=${ceiling - 0.5}:LRA=11`;
  const { stderr } = await run(
    ffmpegPath(),
    ["-hide_banner", "-nostats", "-i", mixed, "-af", `loudnorm=${target}:print_format=json`, "-f", "null", "-"],
    { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
  );
  const json = JSON.parse(stderr.slice(stderr.lastIndexOf("{"), stderr.lastIndexOf("}") + 1)) as Record<string, string>;
  const measured = `measured_I=${json.input_i}:measured_TP=${json.input_tp}:measured_LRA=${json.input_lra}:measured_thresh=${json.input_thresh}:offset=${json.target_offset}`;
  const limit = Math.pow(10, (ceiling - 0.5) / 20).toFixed(4);
  const output = path.join(work, `mastered${tag}.wav`);
  /*
    loudnorm resamples to 192 kHz internally; the mix's rate is restored after
    the limiter. It can also leave holes in its timestamps without dropping a
    sample, so the sound is restamped end to end from the first sample.
  */
  await run(
    ffmpegPath(),
    [
      "-v",
      "error",
      "-y",
      "-i",
      mixed,
      "-af",
      `loudnorm=${target}:${measured}:linear=true,alimiter=limit=${limit}:level=false:attack=1:release=50,aresample=${MIX_RATE},asetpts=N/SR/TB`,
      "-c:a",
      "pcm_s24le",
      "-ar",
      String(MIX_RATE),
      "-ac",
      "2",
      "-t",
      String(total),
      output,
    ],
    { timeout: FFMPEG_TIMEOUT_MS },
  );
  // The mix's integrated loudness before mastering, as loudnorm measured it.
  const input = Number(json.input_i);
  return { path: output, input_lufs: Number.isFinite(input) ? input : null };
}

/** A volume expression that is 1 inside the spans and 0 elsewhere, touching spans merged. */
export function spanGate(spans: Array<{ from_s: number; to_s: number }>): string {
  const merged: Array<{ from_s: number; to_s: number }> = [];
  for (const span of [...spans].filter((entry) => entry.to_s > entry.from_s).sort((a, b) => a.from_s - b.from_s)) {
    const last = merged[merged.length - 1];
    if (last && span.from_s <= last.to_s + 0.001) last.to_s = Math.max(last.to_s, span.to_s);
    else merged.push({ ...span });
  }
  return merged.length ? merged.map((span) => `between(t,${span.from_s.toFixed(3)},${span.to_s.toFixed(3)})`).join("+") : "0";
}

/** A sound to mix, and whether dialogue ducks it. */
export type PlacedSound = SoundCue & { duck: boolean };

/** A version's sounds within the render. The one music bed of the older call is a cue like any other. */
export function soundsOf({ options, total }: Render, version: FilmVersion): PlacedSound[] {
  return [
    ...(options.music
      ? [
          {
            kind: "music" as const,
            path: options.music.path,
            start_s: Math.max(0, options.music.start_s ?? 0),
            play_s: total - Math.max(0, options.music.start_s ?? 0),
            gain_db: options.music.gain_db,
            duck: !!options.music.duck,
          },
        ]
      : []),
    ...(version.cues ?? []).map((cue) => ({ ...cue, duck: cue.kind === "music" && options.duck !== false })),
  ].filter((sound) => sound.play_s > 0 && sound.start_s < total);
}

/** One version's finished sound, before it meets its picture. */
export interface VersionMix {
  sounds: PlacedSound[];
  loudness: number | null;
  /** Null when the film's own sound is all there is and stays as it is. */
  file: string | null;
  /** The voice, and the music before and after ducking, tapped from the mix. */
  busTaps: { voice: string; dry: string; wet: string } | null;
  /** The mix's own loudness before mastering. */
  mixLufs: number | null;
}

/** Mix and level one version's sound over the film's own. */
async function mixVersion(render: Render, version: FilmVersion, at: number, film: string, takeSound: string): Promise<VersionMix> {
  const { root, work, options, total } = render;
  const sounds = soundsOf(render, version);
  const tag = at ? `-${at + 1}` : "";
  // Levelling digital silence divides by zero and stops the encoder, so a film with no sound at all is left as it is.
  const loudness = options.loudness_lufs != null && (sounds.length || !(await isSilent(takeSound))) ? options.loudness_lufs : null;
  let busTaps: { voice: string; dry: string; wet: string } | null = null;
  let mixLufs: number | null = null;
  const inputs = ["-i", film];
  const filters: string[] = [];
  let audioMap = "0:a:0";
  if (sounds.length || loudness !== null) {
    /*
      With music in a levelled film, the graph also taps the voice and the
      music before and after ducking, for the sidecar's bus loudness.
      asplit copies samples exactly, so the delivered mix is unchanged.
    */
    const analyse = loudness !== null && sounds.some((sound) => sound.kind === "music");
    const taps = { voice: [] as string[], dry: [] as string[], wet: [] as string[] };
    const placed: Array<{ label: string; kind: SoundCue["kind"]; duck: boolean }> = [];
    for (const sound of sounds) inputs.push("-i", fromRoot(root, await resolveProjectPath(root, sound.path)));
    const lanes = laneSounds(sounds, 1, total);
    filters.push(...lanes.filters);
    for (const [index, lane] of lanes.lanes.entries()) {
      const split = !analyse
        ? []
        : lane.kind === "music"
          ? [`d${index}`, ...(lane.duck ? [] : [`w${index}`])]
          : lane.kind === "narration" || lane.kind === "dialogue"
            ? [`v${index}`]
            : [];
      if (split.length) filters.push(`[${lane.label}]asplit=${split.length + 1}[m${index}]${split.map((tap) => `[${tap}]`).join("")}`);
      for (const tap of split) taps[tap[0] === "v" ? "voice" : tap[0] === "d" ? "dry" : "wet"].push(tap);
      placed.push({ label: split.length ? `m${index}` : lane.label, kind: lane.kind, duck: lane.duck });
    }
    const mixOf = (labels: string[], out: string) =>
      filters.push(
        labels.length === 1
          ? `[${labels[0]}]anull[${out}]`
          : `${labels.map((label) => `[${label}]`).join("")}amix=inputs=${labels.length}:normalize=0:duration=first[${out}]`,
      );
    // Speech keys the music down: narration, and a take's dialogue separated from its picture.
    const voices = placed.filter((sound) => sound.kind === "narration" || sound.kind === "dialogue").map((sound) => sound.label);
    const ducked = placed.filter((sound) => sound.duck).map((sound) => sound.label);
    const plain = placed
      .filter((sound) => sound.kind !== "narration" && sound.kind !== "dialogue" && !sound.duck)
      .map((sound) => sound.label);
    const layers = ["film"];
    if (ducked.length) {
      // Dialogue keys the music down: the film's own sound, and any speech laid over it.
      filters.push(analyse ? "[0:a:0]asplit=3[film][filmkey][filmtap]" : "[0:a:0]asplit=2[film][filmkey]");
      let key = "filmkey";
      if (voices.length) {
        mixOf(voices, "voice");
        filters.push("[voice]asplit=2[voicemix][voicekey]", "[filmkey][voicekey]amix=inputs=2:normalize=0:duration=first[key]");
        key = "key";
        layers.push("voicemix");
      }
      mixOf(ducked, "bed");
      filters.push(duckFilter("bed", key, analyse ? "duckedraw" : "ducked"));
      if (analyse) {
        filters.push("[duckedraw]asplit=2[ducked][wducked]");
        taps.wet.unshift("wducked");
      }
      layers.push("ducked");
    } else {
      filters.push(analyse ? "[0:a:0]asplit=2[film][filmtap]" : "[0:a:0]anull[film]");
      if (voices.length) {
        mixOf(voices, "voicemix");
        layers.push("voicemix");
      }
    }
    layers.push(...plain);
    mixOf(layers, "mix");
    audioMap = "[mix]";
    if (analyse) {
      // The takes' own sound is voice only inside shots with a spoken line.
      filters.push(`[filmtap]volume='${spanGate(options.speech_spans ?? [])}':eval=frame[filmvoice]`);
      mixOf(["filmvoice", ...taps.voice], "voicetap");
      mixOf(taps.dry, "drytap");
      mixOf(taps.wet, "wettap");
      busTaps = {
        voice: path.join(work, `tap-voice${tag}.wav`),
        dry: path.join(work, `tap-music-dry${tag}.wav`),
        wet: path.join(work, `tap-music-wet${tag}.wav`),
      };
    }
  }
  /*
    The mix is rendered on its own first. Mixed in the same run as the
    subtitle burn-in, FFmpeg dropped seconds of sound near the start and
    left a gap in the audio timestamps, which players heard as the sound
    slipping out of place.
  */
  let file: string | null = null;
  if (audioMap !== "0:a:0") {
    const mixed = path.join(work, `mix${tag}.wav`);
    const wav = ["-c:a", "pcm_s24le", "-ar", String(MIX_RATE), "-ac", "2", "-t", String(total)];
    const tapOutputs = busTaps
      ? (
          [
            ["voicetap", busTaps.voice],
            ["drytap", busTaps.dry],
            ["wettap", busTaps.wet],
          ] as const
        ).flatMap(([label, file]) => ["-map", `[${label}]`, ...wav, file])
      : [];
    await run(
      ffmpegPath(),
      ["-v", "error", "-y", ...inputs, ...(await graphFile(work, `mix${tag}`, filters)), "-map", audioMap, ...wav, mixed, ...tapOutputs],
      { timeout: FFMPEG_TIMEOUT_MS, cwd: root },
    );
    file = mixed;
    if (loudness !== null) {
      const mastered = await master(work, mixed, loudness, options.true_peak_dbtp ?? TRUE_PEAK_CEILING_DBTP, total, tag);
      file = mastered.path;
      mixLufs = mastered.input_lufs;
    }
  }
  return { sounds, loudness, file, busTaps: busTaps as VersionMix["busTaps"], mixLufs };
}

/** Every version's mix, one after another, each its own promise so a finished one can be used while the rest go on. */
export function mixVersions(
  render: Render,
  versions: FilmVersion[],
  film: string,
  takeSound: string,
): Map<FilmVersion, Promise<VersionMix>> {
  const mixing = new Map<FilmVersion, Promise<VersionMix>>();
  let previous: Promise<unknown> = Promise.resolve();
  for (const [at, version] of versions.entries()) {
    const mixed = previous.then(() => mixVersion(render, version, at, film, takeSound));
    mixed.catch(() => {});
    mixing.set(version, mixed);
    previous = mixed;
  }
  return mixing;
}
