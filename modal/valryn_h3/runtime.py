"""GPU runtime validation for CUDA 13.0, RTX PRO 6000 Blackwell, comfy-kitchen attention."""

from __future__ import annotations

import os
from collections.abc import Iterable

# The versions the local ComfyUI portable runs. torchaudio stops at 2.11 on
# cu130 and is installed without dependencies beside the newer torch, as the
# portable build has it.
PYTORCH_VERSION = "2.13.0+cu130"
TORCHVISION_VERSION = "0.28.0+cu130"
TORCHAUDIO_VERSION = "2.11.0+cu130"
PYTORCH_CUDA_INDEX = "https://download.pytorch.org/whl/cu130"
EXPECTED_CUDA_MAJOR = 13

#: The GPUs a deployment can target, chosen at deploy time with VALRYN_GPU and
#: baked into the image so the container validates against the same choice.
#: Modal allocates the Blackwell Server Edition (96 GB, sm_120) for
#: "RTX-PRO-6000" -- NOT the 48 GB RTX 6000 Ada (sm_89). B200 is datacenter Blackwell (sm_100), with native FP4
#: for the NVFP4 text encoder; Hopper is left out because it has no FP4.
GPU_TARGETS = {
    "RTX-PRO-6000": {"capability": (12, 0), "label": "sm_120 (RTX PRO 6000 Blackwell)"},
    "B200": {"capability": (10, 0), "label": "sm_100 (B200 Blackwell)"},
}
TARGET_GPU = os.environ.get("VALRYN_GPU", "RTX-PRO-6000")
if TARGET_GPU not in GPU_TARGETS:
    raise ValueError(f"VALRYN_GPU must be one of {sorted(GPU_TARGETS)}; got {TARGET_GPU!r}.")
EXPECTED_CAPABILITY = GPU_TARGETS[TARGET_GPU]["capability"]

SUPPORTED_CAPABILITIES = {
    EXPECTED_CAPABILITY: GPU_TARGETS[TARGET_GPU]["label"],
}


def _version_pair(raw: str | None) -> tuple[int, int] | None:
    if not raw:
        return None
    try:
        parts = raw.split(".")
        return int(parts[0]), int(parts[1]) if len(parts) > 1 else 0
    except (TypeError, ValueError):
        return None


def cuda_compatibility_error(
    *,
    cuda_version: str | None,
    capability: tuple[int, int],
    arch_list: Iterable[str],
) -> str | None:
    """Validate the CUDA version and that the GPU arch matches what we compiled for."""
    parsed_cuda = _version_pair(cuda_version)
    if parsed_cuda is None or parsed_cuda[0] < 12:
        return (
            f"PyTorch reported CUDA version {cuda_version or 'unknown'}, "
            "but CUDA 13.0 or 12.8+ is required."
        )
    if capability not in SUPPORTED_CAPABILITIES:
        return (
            f"GPU compute capability sm_{capability[0]}{capability[1]} is not in the "
            f"verified list ({', '.join(SUPPORTED_CAPABILITIES.values())})."
        )
    # A matching device is not enough: the compiled kernels must actually carry
    # this arch. Without it CUDA falls back to PTX JIT and the card runs well
    # below its real throughput while reporting success.
    tag = f"sm_{capability[0]}{capability[1]}"
    supported = set(arch_list)
    if supported and tag not in supported and f"compute_{capability[0]}{capability[1]}" not in supported:
        return (
            f"The running GPU is {tag} but the build only contains {sorted(supported)}. "
            "Kernels will fall back to PTX JIT. Rebuild with this arch in "
            "TORCH_CUDA_ARCH_LIST."
        )
    return None


def verify_gpu_runtime() -> dict:
    """Verify CUDA initialization and report the attention backend."""
    import torch

    if not torch.cuda.is_available():
        raise RuntimeError("CUDA is unavailable in the Modal GPU container.")

    device_name = torch.cuda.get_device_name(0)
    capability = tuple(int(x) for x in torch.cuda.get_device_capability(0))
    arch_list = [str(a) for a in torch.cuda.get_arch_list()]
    error = cuda_compatibility_error(
        cuda_version=torch.version.cuda,
        capability=capability,
        arch_list=arch_list,
    )
    if error:
        print(f"[Warning] Runtime check: {error}")

    # comfy-kitchen ships prebuilt kernels with ComfyUI's requirements;
    # each graph's ModelAttentionBackend node selects them for attention.
    try:
        import comfy_kitchen

        attention = f"comfy-kitchen-{getattr(comfy_kitchen, '__version__', 'unknown')}"
    except Exception as exc:
        attention = f"comfy-kitchen unavailable: {exc}"

    return {
        # Plain str, not torch's TorchVersion subclass — the caller unpickles
        # this without torch installed.
        "torch": str(torch.__version__),
        "cuda": str(torch.version.cuda),
        "gpu": device_name,
        "capability": f"sm_{capability[0]}{capability[1]}",
        "arch_list": arch_list,
        "arch_match": error is None,
        "compatibility_error": error,
        "attention": attention,
    }
