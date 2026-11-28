"""Clean a voice with AuK, in a process of its own (src/server/media/auk.ts).

Run with ComfyUI's Python, where AuK is installed, as: python -I auk-enhance.py <job.json>
It enhances every piece of one file and exits, so nothing of the model stays in
memory. AuK's ComfyUI nodes keep it until ComfyUI exits.

AuK's own loader holds both its models in RAM and moves one at a time to the
GPU. Here each is loaded straight to the GPU when its turn comes: the Qwen
encoder reads every piece and goes, then the DiT and the VAE make them. The
weights, the modules and the sampling are AuK's own, so the sound is the same.

Each piece reaches AuK as the ComfyUI-AuK node sends it: resampled to the
model's rate for the VAE and to 16 kHz for the Qwen encoder, under the one
PyTorch setting ComfyUI changes that AuK's result depends on. Pieces are mono
16-bit WAV, in and out. Prints "piece <n>" after each.
"""

import gc
import json
import os
import sys
import wave

import numpy as np
import torch
import torchaudio
from omegaconf import OmegaConf
from transformers import Qwen2_5OmniProcessor, Qwen2_5OmniThinkerForConditionalGeneration

from auk.infer.infer_auk import _DTYPE_MAP, AukInfer
from auk.model import CFMEdit, Flux2Edit
from auk.model.vae import load_vae_model
from auk.model.vae.bigvgan_flow_vae import BigVGANFlowVAEConfig

QWEN_AUDIO_SAMPLE_RATE = 16_000
# AuK can answer above full scale; the file is turned down to peak here (-0.5 dBFS) rather than clipped.
PEAK_CEILING = 0.944


def read_wav(path):
    with wave.open(path, "rb") as source:
        if source.getnchannels() != 1 or source.getsampwidth() != 2:
            raise ValueError(f"{path} is not a mono 16-bit WAV.")
        samples = np.frombuffer(source.readframes(source.getnframes()), dtype="<i2")
        return torch.from_numpy(samples.astype(np.float32) / 32768.0).unsqueeze(0), source.getframerate()


def write_wav(path, waveform, sample_rate):
    samples = (waveform * 32767.0).round().to(torch.int16).numpy()
    with wave.open(path, "wb") as target:
        target.setnchannels(1)
        target.setsampwidth(2)
        target.setframerate(sample_rate)
        target.writeframes(samples.astype("<i2").tobytes())


def resample(waveform, source_rate, target_rate):
    return waveform if source_rate == target_rate else torchaudio.functional.resample(waveform, source_rate, target_rate)


class DitSeat(torch.nn.Module):
    """Holds the DiT's place in AuK's model while the encoder works."""

    def __init__(self, dim):
        super().__init__()
        self.dim = dim


def load_weights(state, path, prefix=""):
    """Copy a checkpoint's float32 tensors into a module's own, one at a time and in file order. All must be there.

    Read rather than memory-mapped: mapped pages count as this process's RAM and come off a disk much slower.
    """
    with open(path, "rb") as file, torch.no_grad():
        header = json.loads(file.read(int.from_bytes(file.read(8), "little")))
        start = file.tell()
        missing = sorted(name for name in state if prefix + name not in header)
        if missing:
            raise RuntimeError(f"{path} lacks {len(missing)} of AuK's weights, such as {prefix + missing[0]}.")
        for name in sorted(state, key=lambda name: header[prefix + name]["data_offsets"][0]):
            entry = header[prefix + name]
            if entry["dtype"] != "F32":
                raise RuntimeError(f"{path} holds {prefix + name} as {entry['dtype']}, not float32.")
            first, last = entry["data_offsets"]
            file.seek(start + first)
            values = np.fromfile(file, dtype="<f4", count=(last - first) // 4)
            state[name].copy_(torch.from_numpy(values).reshape(entry["shape"]))


def encode(job, config, arch, pieces):
    """The encoder's turn: AuK's model with its encoder gone again, and what the encoder made of each piece."""
    device = job["device"]
    encoder = Qwen2_5OmniThinkerForConditionalGeneration.from_pretrained(
        job["encoder"], torch_dtype=torch.bfloat16, device_map={"": device})
    encoder.visual = None
    processor = Qwen2_5OmniProcessor.from_pretrained(job["encoder"])
    model = CFMEdit(
        transformer=DitSeat(arch["dim"]),
        text_encoder=encoder,
        text_processor=processor,
        num_channels=config.model.vae.latent_dim,
        **OmegaConf.to_container(config.model.get("schedule", OmegaConf.create({})), resolve=True),
    )
    own = {name: parameter for name, parameter in model.named_parameters(recurse=False)}
    for parameter in own.values():
        parameter.data = parameter.data.to(device)
    load_weights(own, job["checkpoint"])
    model.eval()
    encoded = []
    for waveform in pieces:
        messages = [{"role": "user", "content": [
            {"type": "text", "text": job["instruction"]},
            {"type": "audio", "audio": waveform.squeeze(0).contiguous().numpy()},
        ]}]
        with torch.inference_mode(), torch.autocast("cuda", dtype=_DTYPE_MAP[job["dtype"]]):
            encoded.append(model.encode_text(model.build_cond_inputs([messages], processor), device))
    model.text_encoder = None
    del encoder
    gc.collect()
    torch.cuda.empty_cache()
    # AuK's sampling asks the model to encode its messages; they are encoded already.
    model.build_cond_inputs = lambda batch, _processor: batch[0]
    model.encode_text = lambda conditioning, _device: conditioning
    return model, encoded


def load_engine(job, config, arch, model):
    """AuK's inference class around an encoded model, its DiT and VAE loaded to the GPU."""
    device = job["device"]
    vae = config.model.vae
    engine = AukInfer.__new__(AukInfer)
    engine.config, engine.device, engine.dtype, engine.cpu_offload = config, device, _DTYPE_MAP[job["dtype"]], False
    engine.is_flash = config.model.get("name", "") == "AuK-Flash"
    engine.target_sample_rate, engine.downsample_rate, engine.latent_dim = vae.target_sample_rate, vae.downsample_rate, vae.latent_dim
    with torch.device(device):
        model.transformer = Flux2Edit(**arch, latent_dim=vae.latent_dim).to(torch.float32).eval()
    # Buffers too: the checkpoint carries the position table it was trained with.
    load_weights(model.transformer.state_dict(), job["checkpoint"], "transformer.")
    engine.model = model
    vae_config = OmegaConf.to_container(vae.get("model_init_kwargs", OmegaConf.create({})), resolve=True)
    engine.vae_model = load_vae_model(
        vae_name=vae.vae_name,
        vae_cfg=BigVGANFlowVAEConfig.from_dict(vae_config),
        vae_ckpt=os.path.join(os.path.dirname(job["checkpoint"]), "vae.safetensors"),
        map_location="cpu",
    ).to(device).eval()
    engine.vae_model.requires_grad_(False)
    return engine


def main():
    with open(sys.argv[1], encoding="utf-8") as file:
        job = json.load(file)
    torch.backends.cuda.allow_fp16_bf16_reduction_math_sdp(True)
    config = OmegaConf.load(job["config"])
    arch = OmegaConf.to_container(config.model.arch, resolve=True)
    arch["attn_backend"] = "torch"
    rate = config.model.vae.target_sample_rate

    sources = [resample(*read_wav(piece["input"]), rate).contiguous() for piece in job["pieces"]]
    model, encoded = encode(job, config, arch, [resample(source, rate, QWEN_AUDIO_SAMPLE_RATE) for source in sources])
    engine = load_engine(job, config, arch, model)

    made = []
    for index, (piece, source, conditioning) in enumerate(zip(job["pieces"], sources, encoded), start=1):
        torch.manual_seed(job["seed"])
        audio, sample_rate = engine.generate(
            conditioning,
            audio=(source, rate),
            gen_seconds=piece["seconds"],
            nfe=job["nfe_steps"],
            cfg_strength=job["cfg_strength"],
            sway_sampling_coef=job["sway_sampling_coef"],
            seed=job["seed"],
        )
        if not torch.isfinite(audio).all():
            raise RuntimeError("AuK returned audio containing NaN or Inf.")
        made.append((piece["output"], audio.detach().cpu().to(torch.float32).reshape(-1), sample_rate))
        print(f"piece {index}", flush=True)
    # One level for the whole file, so a piece is never louder than the next.
    peak = max(float(audio.abs().max()) for _, audio, _ in made)
    level = min(1.0, PEAK_CEILING / peak) if peak > 0 else 1.0
    for output, audio, sample_rate in made:
        write_wav(output, audio * level, sample_rate)


if __name__ == "__main__":
    main()
