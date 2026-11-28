/*
  BiRefNet background removal over a whole video, built from ComfyUI's
  official image template (workflow/BiRefNet Remove Background.json):
  LoadBackgroundRemovalModel → RemoveBackground, the template's own nodes and
  weights. Stated deviations, because the template is for one still:
  - LoadVideo → GetVideoComponents feeds RemoveBackground the take's frames
    as one batch (the node takes any batch; sprint spike S5).
  - The graph outputs only the matte, as PNG frames (lossless, so soft edges
    stay exact) through MaskToImage → SaveImage. The template's InvertMask →
    JoinImageWithAlpha is left out: the worker joins the matte with the
    untouched source in FFmpeg (alphamerge), so the picture's own pixels never
    pass through the model.
*/

export const BIREFNET_MODEL_FILE = 'birefnet.safetensors';

export function buildBiRefNetMatteGraph(options: { video: string; prefix: string }): Record<string, any> {
  return {
    '1': { class_type: 'LoadVideo', inputs: { file: options.video } },
    '2': { class_type: 'GetVideoComponents', inputs: { video: ['1', 0] } },
    '3': { class_type: 'LoadBackgroundRemovalModel', inputs: { bg_removal_name: BIREFNET_MODEL_FILE } },
    '4': { class_type: 'RemoveBackground', inputs: { bg_removal_model: ['3', 0], image: ['2', 0] } },
    '5': { class_type: 'MaskToImage', inputs: { mask: ['4', 0] } },
    '6': { class_type: 'SaveImage', inputs: { images: ['5', 0], filename_prefix: options.prefix } },
  };
}
