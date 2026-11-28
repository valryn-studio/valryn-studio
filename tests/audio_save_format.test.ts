import { expect, it } from 'vitest';
import { buildQwenTtsGraph } from '../src/server/comfy/graphs/qwen_tts';
import { buildBreezeTtsGraph } from '../src/server/comfy/graphs/breeze_tts';
import { buildDrama3TtsGraph } from '../src/server/comfy/graphs/drama3_tts';
import { buildDrama3W4A8TtsGraph } from '../src/server/comfy/graphs/drama3_w4a8_tts';
import { buildAukEnhanceGraph } from '../src/server/comfy/graphs/auk';
import { buildYuE2Graph } from '../src/server/comfy/graphs/yue2';
import { buildHunyuanFoleyGraph } from '../src/server/comfy/graphs/hunyuan_foley';

// Every built-in audio graph saves MP3, never FLAC, so audio-capable language models can listen to the file as it is.
it('saves speech, clean voice, music and sound effects as MP3 through SaveAudioAdvanced', () => {
  const graphs = {
    qwenDesign: buildQwenTtsGraph({ mode: 'design', text: 'Hello.', description: 'A calm voice.', seed: 1 }),
    qwenClone: buildQwenTtsGraph({ mode: 'clone', text: 'Hello.', referenceAudioPath: 'a.wav', referenceText: 'Hi.', seed: 1 }),
    breeze: buildBreezeTtsGraph({ mode: 'design', text: 'Hello.', description: 'A calm voice.', seed: 1 }),
    drama: buildDrama3TtsGraph({ text: 'Hello.', referenceAudioPath: 'a.wav', referenceText: 'Hi.', seed: 1 }),
    dramaLocal: buildDrama3W4A8TtsGraph({ text: 'Hello.', referenceAudioPath: 'a.wav', referenceText: 'Hi.', seed: 1 }),
    auk: buildAukEnhanceGraph({ audio: 'piece.wav', seconds: 5, modelsDir: null, prefix: 'Valryn_Clean' }),
    yue2: buildYuE2Graph({ style: 'x', lyrics: '[Intro]\n[Outro]', seed: 7 }),
    foley: buildHunyuanFoleyGraph({ prompt: 'Rain', duration: 4, seed: 1 }),
  };
  for (const [name, graph] of Object.entries(graphs)) {
    const savers = Object.values(graph).filter((node: any) => /^SaveAudio/.test(node.class_type));
    expect(savers, name).toHaveLength(1);
    expect(savers[0], name).toMatchObject({ class_type: 'SaveAudioAdvanced', inputs: { format: 'mp3', 'format.quality': '320k' } });
  }
});
