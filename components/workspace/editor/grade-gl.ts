"use client";
import { t } from "@/src/i18n";

/*
  The player's grade: each picture drawn through its compiled LUT on a WebGL2
  canvas, interpolated tetrahedrally from the LUT's own points (texelFetch,
  no hardware filtering), as FFmpeg's lut3d does in the render. The LUT is
  the very file the renderer applies, fetched by its hash, so what the editor
  shows is what the export gets (sprint spike S6: mean ΔE 0.38).
*/

const VERTEX = `#version 300 es
in vec2 corner;
uniform vec4 rect;
out vec2 uv;
void main() {
  uv = corner;
  vec2 at = rect.xy + corner * rect.zw;
  gl_Position = vec4(at.x * 2.0 - 1.0, 1.0 - at.y * 2.0, 0.0, 1.0);
}`;

const FRAGMENT = `#version 300 es
precision highp float;
precision highp sampler3D;
uniform sampler2D picture;
uniform sampler3D lut;
uniform float size;
uniform bool graded;
uniform float alpha;
uniform float split;
in vec2 uv;
out vec4 colour;
vec3 at(ivec3 p) { return texelFetch(lut, p, 0).rgb; }
vec3 tetrahedral(vec3 c) {
  vec3 p = clamp(c, 0.0, 1.0) * (size - 1.0);
  vec3 b = min(floor(p), vec3(size - 2.0));
  vec3 f = p - b;
  ivec3 i = ivec3(b);
  vec3 c000 = at(i);
  vec3 c111 = at(i + ivec3(1));
  if (f.r > f.g) {
    if (f.g > f.b) return (1.0 - f.r) * c000 + (f.r - f.g) * at(i + ivec3(1, 0, 0)) + (f.g - f.b) * at(i + ivec3(1, 1, 0)) + f.b * c111;
    if (f.r > f.b) return (1.0 - f.r) * c000 + (f.r - f.b) * at(i + ivec3(1, 0, 0)) + (f.b - f.g) * at(i + ivec3(1, 0, 1)) + f.g * c111;
    return (1.0 - f.b) * c000 + (f.b - f.r) * at(i + ivec3(0, 0, 1)) + (f.r - f.g) * at(i + ivec3(1, 0, 1)) + f.g * c111;
  }
  if (f.b > f.g) return (1.0 - f.b) * c000 + (f.b - f.g) * at(i + ivec3(0, 0, 1)) + (f.g - f.r) * at(i + ivec3(0, 1, 1)) + f.r * c111;
  if (f.b > f.r) return (1.0 - f.g) * c000 + (f.g - f.b) * at(i + ivec3(0, 1, 0)) + (f.b - f.r) * at(i + ivec3(0, 1, 1)) + f.r * c111;
  return (1.0 - f.g) * c000 + (f.g - f.r) * at(i + ivec3(0, 1, 0)) + (f.r - f.b) * at(i + ivec3(1, 1, 0)) + f.b * c111;
}
void main() {
  vec3 c = texture(picture, uv).rgb;
  bool before = gl_FragCoord.x < split;
  colour = vec4(graded && !before ? tetrahedral(c) : c, alpha);
}`;

/** A .cube's points, red varying fastest, as a 3D texture wants them. */
export function parseCubeText(text: string): { size: number; data: Float32Array } {
  let size = 0;
  const values: number[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    if (line.startsWith("LUT_3D_SIZE")) {
      size = Number(line.split(/\s+/)[1]);
      continue;
    }
    if (/^[A-Z_]/.test(line)) continue;
    for (const word of line.split(/\s+/)) values.push(Number(word));
  }
  return { size, data: Float32Array.from(values) };
}

export interface Layer {
  source: HTMLVideoElement | HTMLImageElement;
  lut: string | null;
  alpha: number;
}

export class GradeCanvas {
  private gl: WebGL2RenderingContext;
  private program: WebGLProgram;
  private picture: WebGLTexture;
  private shaders: WebGLShader[] = [];
  private buffer: WebGLBuffer | null = null;
  private disposed = false;
  private luts = new Map<string, { texture: WebGLTexture; size: number } | "loading">();
  private uniforms: Record<string, WebGLUniformLocation | null> = {};
  /** Called when a LUT finishes loading, so the frame is drawn again graded. */
  onReady: () => void = () => {};

  static create(canvas: HTMLCanvasElement): GradeCanvas | null {
    const gl = canvas.getContext("webgl2", { premultipliedAlpha: false, preserveDrawingBuffer: false });
    return gl ? new GradeCanvas(gl) : null;
  }

  private constructor(gl: WebGL2RenderingContext) {
    this.gl = gl;
    const shader = (type: number, source: string) => {
      const made = gl.createShader(type)!;
      gl.shaderSource(made, source);
      gl.compileShader(made);
      this.shaders.push(made);
      if (!gl.getShaderParameter(made, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(made) || t("editor.shaderFailed"));
      return made;
    };
    this.program = gl.createProgram()!;
    gl.attachShader(this.program, shader(gl.VERTEX_SHADER, VERTEX));
    gl.attachShader(this.program, shader(gl.FRAGMENT_SHADER, FRAGMENT));
    gl.linkProgram(this.program);
    gl.useProgram(this.program);
    for (const name of ["rect", "picture", "lut", "size", "graded", "alpha", "split"])
      this.uniforms[name] = gl.getUniformLocation(this.program, name);
    this.buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, this.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    const corner = gl.getAttribLocation(this.program, "corner");
    gl.enableVertexAttribArray(corner);
    gl.vertexAttribPointer(corner, 2, gl.FLOAT, false, 0, 0);
    this.picture = gl.createTexture()!;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, this.picture);
    for (const [key, value] of [
      [gl.TEXTURE_MIN_FILTER, gl.LINEAR],
      [gl.TEXTURE_MAG_FILTER, gl.LINEAR],
      [gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE],
      [gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE],
    ])
      gl.texParameteri(gl.TEXTURE_2D, key, value);
    gl.uniform1i(this.uniforms.picture, 0);
    gl.uniform1i(this.uniforms.lut, 1);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
  }

  private lut(hash: string) {
    const known = this.luts.get(hash);
    if (known) return known === "loading" ? null : known;
    this.luts.set(hash, "loading");
    void fetch(`/api/luts/${hash}`)
      .then((res) => (res.ok ? res.text() : Promise.reject(new Error("LUT missing"))))
      .then((text) => {
        // A LUT that arrives after the player closed has no context to go into.
        if (this.disposed) return;
        const { size, data } = parseCubeText(text);
        const gl = this.gl;
        const texture = gl.createTexture()!;
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_3D, texture);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
        gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
        gl.pixelStorei(gl.UNPACK_ALIGNMENT, 1);
        gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGB32F, size, size, size, 0, gl.RGB, gl.FLOAT, data);
        gl.activeTexture(gl.TEXTURE0);
        this.luts.set(hash, { texture, size });
        this.onReady();
      })
      .catch(() => {
        if (!this.disposed) this.luts.delete(hash);
      });
    return null;
  }

  /** Draw the pictures playing now, bottom first, each fitted inside the frame; `split` (0 to 1) leaves the left part ungraded. */
  draw(layers: Layer[], split = 0) {
    const gl = this.gl;
    const canvas = gl.canvas as HTMLCanvasElement;
    const width = Math.max(1, Math.round(canvas.clientWidth * devicePixelRatio));
    const height = Math.max(1, Math.round(canvas.clientHeight * devicePixelRatio));
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width;
      canvas.height = height;
    }
    gl.viewport(0, 0, width, height);
    gl.clearColor(0, 0, 0, 1);
    gl.clear(gl.COLOR_BUFFER_BIT);
    gl.uniform1f(this.uniforms.split, split * width);
    for (const layer of layers) {
      const source = layer.source;
      const natural =
        source instanceof HTMLVideoElement ? [source.videoWidth, source.videoHeight] : [source.naturalWidth, source.naturalHeight];
      if (!natural[0] || !natural[1] || layer.alpha <= 0) continue;
      if (source instanceof HTMLVideoElement && source.readyState < 2) continue;
      // Fitted inside the frame, as the render pads it.
      const scale = Math.min(width / natural[0], height / natural[1]);
      const w = (natural[0] * scale) / width;
      const h = (natural[1] * scale) / height;
      gl.uniform4f(this.uniforms.rect, (1 - w) / 2, (1 - h) / 2, w, h);
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, this.picture);
      try {
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
      } catch {
        continue;
      }
      const lut = layer.lut ? this.lut(layer.lut) : null;
      gl.uniform1i(this.uniforms.graded, lut ? 1 : 0);
      if (lut) {
        gl.activeTexture(gl.TEXTURE1);
        gl.bindTexture(gl.TEXTURE_3D, lut.texture);
        gl.uniform1f(this.uniforms.size, lut.size);
      }
      gl.uniform1f(this.uniforms.alpha, layer.alpha);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
  }

  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    const gl = this.gl;
    for (const entry of this.luts.values()) if (entry !== "loading") gl.deleteTexture(entry.texture);
    this.luts.clear();
    gl.deleteTexture(this.picture);
    for (const shader of this.shaders) gl.deleteShader(shader);
    gl.deleteBuffer(this.buffer);
    gl.deleteProgram(this.program);
  }
}
