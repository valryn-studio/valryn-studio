/*
  How every built-in audio graph saves: ComfyUI core's SaveAudioAdvanced as
  MP3 at 320k (ComfyUI caps the bitrate for low sample rates, so 24 kHz
  speech lands at 160k). MP3 rather than the templates' FLAC so that
  audio-capable language models can listen to the file as it is; ComfyUI's
  core savers write only FLAC, MP3 and Opus, no WAV. The format's quality is
  a dynamic-combo child, sent in the API prompt as `format.quality`.
*/

export const AUDIO_SAVE_FORMAT = 'mp3';
export const AUDIO_SAVE_QUALITY = '320k';

export function saveAudioNode(audio: [string, number], prefix: string): Record<string, any> {
  return {
    class_type: 'SaveAudioAdvanced',
    inputs: { audio, filename_prefix: prefix, format: AUDIO_SAVE_FORMAT, 'format.quality': AUDIO_SAVE_QUALITY },
  };
}
