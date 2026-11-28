# Workflow plugins

A video (`kind: video`) or still (`kind: image`, ComfyUI only) model beside the built-in ones is one JSON file in [config/workflows/](../config/workflows/), committed with the install, or in `data/workflows/`, personal to this installation and never committed. It is either a ComfyUI API export (Local; Modal when its image has the nodes; RunningHub when its ComfyUI has them) or a FAL endpoint, plus the `[node, input]` each value Valryn fills: prompt, seed, size, frames, fps, start/end frames, or up to `max` image references. Put its models and LoRAs in ComfyUI yourself. `get_studio_status` lists it, or names its error under `invalid`; pick it in the Create bar or tell the agent to use workflow `<id>`. A request it cannot take is refused, never sent to the built-in model. The schema is in [src/server/workflows/plugins.ts](../src/server/workflows/plugins.ts). `config/workflows/` holds Seedance 2.5 (FAL).

```json
{ "id": "h3-my-lora", "name": "H3 + my LoRA", "kind": "video", "duration_s": [2, 15],
  "runtime": { "type": "comfyui", "graph": { "...": "API export" },
    "inputs": { "prompt": ["30", "prompt"], "seed": ["22", "noise_seed"], "width": ["30", "width"],
      "height": ["30", "height"], "frames": ["30", "length"], "fps": ["60", "fps"] },
    "references": { "node": "30", "input_prefix": "ref_images.ref_image_", "max": 9 } } }
```
