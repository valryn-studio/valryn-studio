import { afterEach, expect, test, vi } from "vitest";
import { GradeCanvas } from "../components/workspace/editor/grade-gl";

/*
  A WebGL2 context that records what is made and deleted. Node has no WebGL;
  the class's resource handling is what is under test, not the drawing.
*/
function fakeGl() {
  const made: string[] = [];
  const deleted: string[] = [];
  let n = 0;
  const thing = (kind: string) => () => {
    const id = `${kind}-${++n}`;
    made.push(id);
    return id;
  };
  const gl: any = new Proxy(
    {
      createShader: thing("shader"),
      createProgram: thing("program"),
      createBuffer: thing("buffer"),
      createTexture: thing("texture"),
      deleteShader: (id: string) => deleted.push(id),
      deleteProgram: (id: string) => deleted.push(id),
      deleteBuffer: (id: string) => deleted.push(id),
      deleteTexture: (id: string) => deleted.push(id),
      getShaderParameter: () => true,
      getUniformLocation: () => ({}),
      getAttribLocation: () => 0,
      canvas: { clientWidth: 4, clientHeight: 4, width: 4, height: 4 },
    },
    {
      get: (target, key) =>
        key in target ? (target as any)[key] : typeof key === "string" && /^[A-Z_0-9]+$/.test(key) ? 1 : () => undefined,
    },
  );
  const canvas = { getContext: () => gl } as unknown as HTMLCanvasElement;
  return { canvas, made, deleted };
}

afterEach(() => vi.unstubAllGlobals());

test("dispose frees every shader, buffer, texture and program the grade made", () => {
  const { canvas, made, deleted } = fakeGl();
  const grade = GradeCanvas.create(canvas)!;
  grade.dispose();
  expect([...deleted].sort()).toEqual([...made].sort());
  grade.dispose();
  expect(deleted).toHaveLength(made.length);
});

test("a LUT that arrives after the player closed makes no texture", async () => {
  let answer!: (value: Response) => void;
  vi.stubGlobal(
    "fetch",
    vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          answer = resolve;
        }),
    ),
  );
  vi.stubGlobal("devicePixelRatio", 1);
  class HTMLVideoElementStub {}
  vi.stubGlobal("HTMLVideoElement", HTMLVideoElementStub);
  const { canvas, made } = fakeGl();
  const grade = GradeCanvas.create(canvas)!;
  const video = Object.assign(Object.create(HTMLVideoElementStub.prototype), { videoWidth: 4, videoHeight: 4, readyState: 4 });
  grade.draw([{ source: video, lut: "abc", alpha: 1 }]);
  const before = made.length;
  grade.dispose();
  answer(new Response("LUT_3D_SIZE 2\n0 0 0\n1 0 0\n0 1 0\n1 1 0\n0 0 1\n1 0 1\n0 1 1\n1 1 1\n"));
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(made.length).toBe(before);
});
