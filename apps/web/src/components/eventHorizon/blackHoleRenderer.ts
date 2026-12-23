import {
  BLOOM_SHADER,
  COMPOSITE_SHADER,
  DISK_SHADER,
  EMBER_SHADER,
  EMBER_VERTEX_SHADER,
  MAP_SHADER,
  VERTEX_SHADER,
} from "./blackHoleShaders";

const WIDTH = 1440;
const HEIGHT = 810;
const MAP_STRIPS = 18;
const EMBERS = 44;

/** Where the hole sits in the picture, from the top left. */
export const HOLE_CENTER = { x: 0.503, y: 0.459 } as const;

export interface BlackHoleFrame {
  readonly time: number;
  /** Disk rotation, in pattern loops. */
  readonly phase: number;
  readonly flare: number;
  readonly infall: number;
  readonly infallStrength: number;
  readonly waveRadius: number;
  readonly waveStrength: number;
  readonly glow: number;
  readonly glowBox: { readonly x: number; readonly bottom: number; readonly halfWidth: number };
  /** 0 on the empty screen, 1 behind a conversation. */
  readonly shade: number;
  readonly exposure: number;
  readonly work: number;
}

export interface BlackHoleRenderer {
  /** Does one bounded piece of setup. Returns true once frames can be drawn. */
  readonly prepare: () => boolean;
  readonly draw: (frame: BlackHoleFrame) => void;
  readonly dispose: () => void;
}

interface Program {
  readonly program: WebGLProgram;
  readonly at: (name: string) => WebGLUniformLocation | null;
}

/** Throws when this GPU cannot run the scene. The theme then keeps its picture. */
export function createBlackHoleRenderer(canvas: HTMLCanvasElement): BlackHoleRenderer {
  const context = canvas.getContext("webgl2", {
    alpha: false,
    antialias: false,
    depth: false,
    stencil: false,
    powerPreference: "high-performance",
  });
  if (!context || !context.getExtension("EXT_color_buffer_float")) {
    throw new Error("Event Horizon needs WebGL2 with float targets.");
  }
  const gl = context;
  // Aliased so the hooks rule does not mistake the WebGL API for a React hook.
  const bindProgram = gl.useProgram.bind(gl);
  const parallel = gl.getExtension("KHR_parallel_shader_compile");
  canvas.width = WIDTH;
  canvas.height = HEIGHT;

  const compile = (vertex: string, fragment: string): WebGLProgram => {
    const program = gl.createProgram();
    if (!program) throw new Error("Could not create a program.");
    for (const [type, source] of [
      [gl.VERTEX_SHADER, vertex],
      [gl.FRAGMENT_SHADER, fragment],
    ] as const) {
      const shader = gl.createShader(type);
      if (!shader) throw new Error("Could not create a shader.");
      gl.shaderSource(shader, source);
      gl.compileShader(shader);
      gl.attachShader(program, shader);
      gl.deleteShader(shader);
    }
    gl.linkProgram(program);
    return program;
  };
  const pending = [
    compile(VERTEX_SHADER, MAP_SHADER),
    compile(VERTEX_SHADER, DISK_SHADER),
    compile(VERTEX_SHADER, BLOOM_SHADER),
    compile(VERTEX_SHADER, COMPOSITE_SHADER),
    compile(EMBER_VERTEX_SHADER, EMBER_SHADER),
  ] as const;

  const textures: WebGLTexture[] = [];
  const texture = (width: number, height: number, format: number, filter: number) => {
    const next = gl.createTexture();
    if (!next) throw new Error("Could not create a texture.");
    textures.push(next);
    gl.bindTexture(gl.TEXTURE_2D, next);
    gl.texStorage2D(gl.TEXTURE_2D, 1, format, width, height);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, filter);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    return next;
  };
  const framebuffers: WebGLFramebuffer[] = [];
  const target = (attachments: readonly WebGLTexture[]) => {
    const next = gl.createFramebuffer();
    if (!next) throw new Error("Could not create a framebuffer.");
    framebuffers.push(next);
    gl.bindFramebuffer(gl.FRAMEBUFFER, next);
    attachments.forEach((attachment, index) =>
      gl.framebufferTexture2D(
        gl.FRAMEBUFFER,
        gl.COLOR_ATTACHMENT0 + index,
        gl.TEXTURE_2D,
        attachment,
        0,
      ),
    );
    gl.drawBuffers(attachments.map((_, index) => gl.COLOR_ATTACHMENT0 + index));
    return next;
  };

  const maps = [0, 1, 2, 3].map(() => texture(WIDTH, HEIGHT, gl.RGBA16F, gl.NEAREST));
  const mapTarget = target(maps);
  const diskTexture = texture(WIDTH, HEIGHT, gl.R11F_G11F_B10F, gl.LINEAR);
  const diskTarget = target([diskTexture]);
  const bloomWidth = WIDTH >> 2;
  const bloomHeight = HEIGHT >> 2;
  const bloomTexture = texture(bloomWidth, bloomHeight, gl.R11F_G11F_B10F, gl.LINEAR);
  const bloomTarget = target([bloomTexture]);

  let programs: readonly Program[] | null = null;
  let strip = 0;
  const locate = (program: WebGLProgram): Program => {
    if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
      throw new Error(gl.getProgramInfoLog(program) ?? "Event Horizon shader failed to link.");
    }
    const cache = new Map<string, WebGLUniformLocation | null>();
    return {
      program,
      at: (name) => {
        if (!cache.has(name)) cache.set(name, gl.getUniformLocation(program, name));
        return cache.get(name) ?? null;
      },
    };
  };
  const bindTextures = (
    program: Program,
    entries: ReadonlyArray<readonly [string, WebGLTexture]>,
  ) =>
    entries.forEach(([name, value], unit) => {
      gl.activeTexture(gl.TEXTURE0 + unit);
      gl.bindTexture(gl.TEXTURE_2D, value);
      gl.uniform1i(program.at(name), unit);
    });

  return {
    prepare: () => {
      if (gl.isContextLost()) throw new Error("Event Horizon lost its WebGL context.");
      if (!programs) {
        if (
          parallel &&
          !pending.every((program) =>
            gl.getProgramParameter(program, parallel.COMPLETION_STATUS_KHR),
          )
        ) {
          return false;
        }
        programs = pending.map(locate);
        return false;
      }
      if (strip >= MAP_STRIPS) return true;
      // The ray trace is long, so it runs in strips and never holds the GPU for a whole frame.
      const map = programs[0]!;
      const rows = HEIGHT / MAP_STRIPS;
      bindProgram(map.program);
      gl.bindFramebuffer(gl.FRAMEBUFFER, mapTarget);
      gl.viewport(0, 0, WIDTH, HEIGHT);
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(0, strip * rows, WIDTH, rows);
      gl.uniform2f(map.at("uResolution"), WIDTH, HEIGHT);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      gl.disable(gl.SCISSOR_TEST);
      strip += 1;
      return strip >= MAP_STRIPS;
    },
    draw: (frame) => {
      if (!programs || gl.isContextLost()) return;
      const [, disk, bloom, composite, embers] = programs;
      if (!disk || !bloom || !composite || !embers) return;

      bindProgram(disk.program);
      gl.bindFramebuffer(gl.FRAMEBUFFER, diskTarget);
      gl.viewport(0, 0, WIDTH, HEIGHT);
      bindTextures(disk, [
        ["tFirst", maps[0]!],
        ["tSecond", maps[1]!],
        ["tBehind", maps[2]!],
        ["tGlow", maps[3]!],
      ]);
      gl.uniform1f(disk.at("uPhase"), frame.phase % 1);
      gl.uniform1f(disk.at("uFlare"), frame.flare);
      gl.uniform1f(disk.at("uInfall"), frame.infall);
      gl.uniform1f(disk.at("uInfallStrength"), frame.infallStrength);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      bindProgram(bloom.program);
      gl.bindFramebuffer(gl.FRAMEBUFFER, bloomTarget);
      gl.viewport(0, 0, bloomWidth, bloomHeight);
      bindTextures(bloom, [["tDisk", diskTexture]]);
      gl.uniform2f(bloom.at("uResolution"), bloomWidth, bloomHeight);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      bindProgram(composite.program);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, WIDTH, HEIGHT);
      bindTextures(composite, [
        ["tDisk", diskTexture],
        ["tBloom", bloomTexture],
      ]);
      gl.uniform2f(composite.at("uResolution"), WIDTH, HEIGHT);
      gl.uniform2f(composite.at("uCenter"), HOLE_CENTER.x, 1 - HOLE_CENTER.y);
      gl.uniform2f(composite.at("uWave"), frame.waveRadius, frame.waveStrength);
      gl.uniform4f(
        composite.at("uBox"),
        frame.glowBox.x,
        1 - frame.glowBox.bottom,
        frame.glowBox.halfWidth,
        0,
      );
      gl.uniform1f(composite.at("uGlow"), frame.glow);
      gl.uniform1f(composite.at("uShade"), frame.shade);
      gl.uniform1f(composite.at("uExposure"), frame.exposure);
      gl.uniform1f(composite.at("uTime"), frame.time);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      if (frame.work > 0.01) {
        bindProgram(embers.program);
        gl.enable(gl.BLEND);
        gl.blendFunc(gl.ONE, gl.ONE);
        gl.uniform2f(embers.at("uResolution"), WIDTH, HEIGHT);
        gl.uniform2f(embers.at("uCenter"), HOLE_CENTER.x, 1 - HOLE_CENTER.y);
        gl.uniform1f(embers.at("uTime"), frame.time);
        gl.uniform1f(embers.at("uWork"), frame.work);
        gl.drawArrays(gl.POINTS, 0, EMBERS);
        gl.disable(gl.BLEND);
      }
    },
    dispose: () => {
      pending.forEach((program) => gl.deleteProgram(program));
      framebuffers.forEach((framebuffer) => gl.deleteFramebuffer(framebuffer));
      textures.forEach((entry) => gl.deleteTexture(entry));
    },
  };
}
