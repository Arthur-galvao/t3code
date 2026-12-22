import { useSyncExternalStore } from "react";

import { useStableCallback } from "../hooks/useStableCallback";
import { observeResize } from "../lib/observeResize";

// Matches the published environment theme ~/.t3/userdata/themes/unoneon.json.
const UNONEON_THEME_ID = "unoneon";
// The field pass folds 82 layers per fragment; 30fps and a pixel cap keep a
// full-window backdrop inside a sane GPU budget.
const FRAME_MS = 1000 / 30;
const MAX_PIXELS = 1_600_000;
const THEME_EASE = 7;
// Base multiplier for ASCII cell sizing on top of canvas scale so glyphs stay
// fine and calm instead of oversized static.
const GLYPH_CELL_SCALE = 1.15;
const DARK_BACKGROUND = [12 / 255, 7 / 255, 9 / 255] as const;
const LIGHT_BACKGROUND = [250 / 255, 241 / 255, 238 / 255] as const;

const VERTEX_SHADER = `#version 300 es
void main() {
  vec2 position = vec2(float((gl_VertexID << 1) & 2), float(gl_VertexID & 2));
  gl_Position = vec4(position * 2.0 - 1.0, 0.0, 1.0);
}
`;

// @unoneon field (fluid silk fold), constants as published on openshaders.com.
const FIELD_SHADER = `#version 300 es
precision highp float;

uniform vec2 iResolution;
uniform float iTime;
uniform float uLightMode;
uniform vec3 uDarkBackground;
uniform vec3 uLightBackground;
out vec4 fragColor;

const float HUE = 0.125018403;
const float HUE_SPREAD = -0.186015978;
const float HUE_TRAVEL = 2.19304037;
const float CHROMA = 0.0905412957;
const float LIGHTNESS = 0.571214914;
const float COLOUR_CYCLE = 0.173900828;
const float THETA = 2.11226511;
const float SHEAR = 0.965285897;
const float SHRINK = 0.948879838;
const float LAYERS = 82.0;
const float WARP_FREQ_X = 0.487302661;
const float WARP_FREQ_Y = 2.92375565;
const float WARP_AMP_X = 0.127448991;
const float WARP_AMP_Y = 0.0345778428;
const float ASPECT_X = 2.37482452;
const float ASPECT_Y = 0.168897569;
const float OFFSET_X = 0.326733291;
const float OFFSET_Y = -0.0392364487;
const float TILT = 0.355227143;
const float ZOOM = 1.03144288;
const float CENTRE_X = 0.389906257;
const float CENTRE_Y = 0.423888624;
const float GLOW_SIZE = 0.00223090686;
const float FALLOFF = 0.495946378;
const float VIGNETTE = 0.0816560164;
const float FLOW_SPEED = 0.440986544;
const float FLOW_DIRECTION = 1.0;
const float BREATH_RATE = 0.37571913;
const float BREATH_AMOUNT = 0.112174101;
const float PHASE = 79.8404312;
const float ECHO = 0.0;
const float ECHO_SHIFT = -0.152348757;
const float SOFTNESS = 0.00179727981;
const float LIGHT_SWING = 0.230841801;

const float TAU = 6.28318530718;

vec3 oklchToLinear(float L, float C, float h) {
  float a = C * cos(h), b = C * sin(h);
  float l_ = L + 0.3963377774 * a + 0.2158037573 * b;
  float m_ = L - 0.1055613458 * a - 0.0638541728 * b;
  float s_ = L - 0.0894841775 * a - 1.2914855480 * b;
  vec3 lms = vec3(l_, m_, s_);
  lms = lms * lms * lms;
  return mat3(4.0767416621, -1.2684380046, -0.0041960863,
              -3.3077115913, 2.6097574011, -0.7034186147,
              0.2309699292, -0.3413193965, 1.7076147010) * lms;
}

float blueNoise(vec2 p, float frame) {
  p += 5.588238 * mod(frame, 64.0);
  return fract(52.9829189 * fract(0.06711056 * p.x + 0.00583715 * p.y));
}

void main() {
  vec2 R = iResolution.xy;
  vec2 pos = (gl_FragCoord.xy - 0.5 * R) / R.y;
  float t = iTime * FLOW_SPEED * FLOW_DIRECTION + PHASE;
  float breath = (-sin(iTime * BREATH_RATE * 1.5) + sin(iTime * BREATH_RATE + 1.0)) * 0.25 + 0.5;

  vec2 u = (pos - vec2(CENTRE_X, CENTRE_Y)) * (ZOOM - breath * BREATH_AMOUNT);
  float ct = cos(TILT), st = sin(TILT);
  u = mat2(ct, st, -st, ct) * u;

  mat2 fold = mat2(cos(THETA), sin(THETA), -SHEAR, cos(THETA));

  float hue0 = HUE * TAU;
  float hue1 = hue0 + HUE_SPREAD * TAU;
  vec3 color = vec3(0.0);

  for (float i = 1.0; i <= 96.0; i += 1.0) {
    if (i > LAYERS) break;
    u.x += -sin(u.y * WARP_FREQ_X + t + i * 0.007) * WARP_AMP_X;
    u.y += -sin(u.x * WARP_FREQ_Y - t + i * 0.02) * WARP_AMP_Y;
    u = fold * u * SHRINK;

    vec2 q = u - vec2(OFFSET_X + breath * 0.1, OFFSET_Y);
    vec2 s = vec2(q.x * ASPECT_X, q.y * ASPECT_Y);
    float glow = GLOW_SIZE / (dot(s, s) + SOFTNESS);
    vec2 e = vec2((q.x - ECHO_SHIFT) * ASPECT_X, s.y);
    glow += ECHO * GLOW_SIZE / (dot(e, e) + SOFTNESS);
    glow *= 0.25 + breath * 0.4;

    float r = length(u);
    float k = sin(i * COLOUR_CYCLE + t * 1.2 + r * HUE_TRAVEL) * 0.5 + 0.5;
    vec3 tint = clamp(oklchToLinear(LIGHTNESS + LIGHT_SWING * k, CHROMA * (0.75 + 0.35 * k), mix(hue0, hue1, k)), 0.0, 1.0);
    color += glow * tint * exp2(-r * FALLOFF);
  }

  vec3 x = max(color, 0.0);
  color = (x * (2.51 * x + 0.03)) / (x * (2.43 * x + 0.59) + 0.14);
  color = pow(clamp(color, 0.0, 1.0), vec3(0.85, 0.92, 0.98));

  float edge = smoothstep(0.5, 1.6, length(pos));
  color *= 1.0 - edge * VIGNETTE;

  vec3 dark = uDarkBackground + color * (1.0 - uDarkBackground);
  float strength = max(color.r, max(color.g, color.b));
  vec3 light = uLightBackground * (1.0 - strength) + color * 0.96;
  color = mix(dark, light, uLightMode);

  color += (blueNoise(gl_FragCoord.xy, floor(iTime * 24.0)) - 0.5) / 255.0;
  fragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}
`;

// ASCII rarity pass: field tone picks a glyph, drawn in the field's colour.
const RARITY_SHADER = `#version 300 es
precision highp float;

uniform sampler2D tScene;
uniform sampler2D tGlyphs;
uniform vec2 iResolution;
uniform float iTime;
uniform float uLightMode;
uniform vec3 uDarkBackground;
uniform vec3 uLightBackground;
uniform float uPixelRatio;
out vec4 fragColor;

const float uStrength = 0.717783332;
const float uScale = 1.14795613;
const float uSeed = 0.904657125;
const float uGlyphCount = 10.0;

const float TAU = 6.28318530718;
const vec3 LUMA = vec3(0.2126, 0.7152, 0.0722);

vec3 toInk(vec3 c) { return mix(c - uDarkBackground, uLightBackground - c, uLightMode); }
vec3 fromInk(vec3 ink) { return mix(uDarkBackground + ink, uLightBackground - ink, uLightMode); }
vec3 sceneInk(vec2 uv) { return toInk(texture(tScene, clamp(uv, 0.0, 1.0)).rgb); }

vec3 ascii(vec2 frag) {
  vec2 cellPx = vec2(0.62, 1.0) * floor(uScale * 9.0 * uPixelRatio + 0.5);
  vec2 cell = floor(frag / cellPx);
  vec2 centre = (cell + 0.5) * cellPx;
  vec3 ink = vec3(0.0);
  ink += sceneInk(centre / iResolution) * 2.0;
  ink += sceneInk((centre + cellPx * vec2(0.3, 0.3)) / iResolution);
  ink += sceneInk((centre + cellPx * vec2(-0.3, 0.3)) / iResolution);
  ink += sceneInk((centre + cellPx * vec2(0.3, -0.3)) / iResolution);
  ink += sceneInk((centre + cellPx * vec2(-0.3, -0.3)) / iResolution);
  ink /= 6.0;
  float level = pow(clamp(dot(ink, LUMA) * (0.85 + 0.25 * uStrength), 0.0, 1.0), 0.95);
  float glyph = floor(level * (uGlyphCount - 1.0) + 0.5);
  vec2 local = (frag - cell * cellPx) / cellPx;
  vec2 atlas = vec2((glyph + local.x) / uGlyphCount, local.y);
  float mask = texture(tGlyphs, atlas).r;
  vec3 under = sceneInk(frag / iResolution) * 0.78;
  return under + ink * mask * (0.30 + 0.14 * uLightMode);
}

void main() {
  vec2 frag = gl_FragCoord.xy;
  vec3 ink = ascii(frag);
  vec3 color = fromInk(clamp(ink, 0.0, 1.0));
  fragColor = vec4(clamp(color, 0.0, 1.0), 1.0);
}
`;

const GLYPHS = " .:;+*oO8@";
const GLYPH_CELL = { width: 48, height: 80 } as const;
const GLYPH_MIP_LEVELS = 5;
const GLYPH_FONT = "500 62px ui-monospace, SFMono-Regular, Menlo, Consolas, monospace";

function subscribeThemeId(onChange: () => void) {
  const observer = new MutationObserver(onChange);
  observer.observe(document.documentElement, { attributeFilter: ["data-theme-id"] });
  return () => observer.disconnect();
}

function isUnoneonThemeActive() {
  return document.documentElement.dataset.themeId === UNONEON_THEME_ID;
}

export function UnoneonShaderBackdrop() {
  const active = useSyncExternalStore(subscribeThemeId, isUnoneonThemeActive, () => false);
  return active ? <UnoneonShaderStage /> : null;
}

function compileProgram(gl: WebGL2RenderingContext, fragmentSource: string): WebGLProgram | null {
  const program = gl.createProgram();
  if (!program) return null;
  const attach = (type: number, source: string) => {
    const shader = gl.createShader(type);
    if (!shader) return false;
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    const ok = gl.getShaderParameter(shader, gl.COMPILE_STATUS);
    if (!ok) console.warn(gl.getShaderInfoLog(shader));
    gl.attachShader(program, shader);
    gl.deleteShader(shader);
    return ok;
  };
  if (!attach(gl.VERTEX_SHADER, VERTEX_SHADER) || !attach(gl.FRAGMENT_SHADER, fragmentSource)) {
    gl.deleteProgram(program);
    return null;
  }
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    console.warn(gl.getProgramInfoLog(program));
    gl.deleteProgram(program);
    return null;
  }
  return program;
}

function createGlyphAtlas(): { width: number; height: number; levels: Uint8ClampedArray[] } | null {
  const width = GLYPH_CELL.width * GLYPHS.length;
  const height = GLYPH_CELL.height;
  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) return null;
  ctx.fillStyle = "#000";
  ctx.fillRect(0, 0, width, height);
  ctx.fillStyle = "#fff";
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.font = GLYPH_FONT;
  for (let i = 0; i < GLYPHS.length; i++) {
    ctx.fillText(
      GLYPHS[i] ?? "",
      i * GLYPH_CELL.width + GLYPH_CELL.width / 2,
      height / 2 + height * 0.04,
    );
  }
  const levels: Uint8ClampedArray[] = [ctx.getImageData(0, 0, width, height).data];
  for (let level = 1, w = width, h = height; level < GLYPH_MIP_LEVELS; level++) {
    const source = levels[level - 1]!;
    const next = new Uint8ClampedArray((w / 2) * (h / 2) * 4);
    for (let y = 0; y < h / 2; y++) {
      for (let x = 0; x < w / 2; x++) {
        const a = (y * 2 * w + x * 2) * 4;
        const b = a + 4;
        const c = a + w * 4;
        const d = c + 4;
        for (let ch = 0; ch < 4; ch++) {
          next[(y * (w / 2) + x) * 4 + ch] =
            ((source[a + ch] ?? 0) +
              (source[b + ch] ?? 0) +
              (source[c + ch] ?? 0) +
              (source[d + ch] ?? 0) +
              2) >>
            2;
        }
      }
    }
    levels.push(next);
    w /= 2;
    h /= 2;
  }
  return { width, height, levels };
}

function uploadGlyphAtlas(gl: WebGL2RenderingContext): WebGLTexture | null {
  const atlas = createGlyphAtlas();
  if (!atlas) return null;
  const texture = gl.createTexture();
  if (!texture) return null;
  gl.bindTexture(gl.TEXTURE_2D, texture);
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 1);
  atlas.levels.forEach((pixels, level) => {
    gl.texImage2D(
      gl.TEXTURE_2D,
      level,
      gl.RGBA,
      atlas.width >> level,
      atlas.height >> level,
      0,
      gl.RGBA,
      gl.UNSIGNED_BYTE,
      pixels,
    );
  });
  gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, atlas.levels.length - 1);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return texture;
}

function UnoneonShaderStage() {
  const bindStageRef = useStableCallback((stageNode: HTMLDivElement | null) => {
    const canvas = stageNode?.querySelector("canvas");
    if (!stageNode || !canvas) return;
    const gl = canvas.getContext("webgl2", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
    });
    if (!gl) return; // theme CSS wallpaper fallback stays visible
    // Aliased so the hooks rule does not mistake the WebGL API for a React hook.
    const bindProgram = gl.useProgram.bind(gl);

    const motionQuery = window.matchMedia("(prefers-reduced-motion: reduce)");
    let disposed = false;
    let rafId = 0;
    let elapsed = 0;
    let lastFrameAt = 0;
    let resizeRafId = 0;
    const isLight = () => !document.documentElement.classList.contains("dark");
    let lightMode = isLight() ? 1 : 0;

    let fieldProgram: WebGLProgram | null = null;
    let postProgram: WebGLProgram | null = null;
    type UniformLocations = Record<string, WebGLUniformLocation | null>;
    let fieldUniforms: UniformLocations | null = null;
    let postUniforms: UniformLocations | null = null;
    let framebuffer: WebGLFramebuffer | null = null;
    let sceneTexture: WebGLTexture | null = null;
    let glyphTexture: WebGLTexture | null = null;
    let sceneWidth = 0;
    let sceneHeight = 0;

    const disposeGl = () => {
      if (fieldProgram) gl.deleteProgram(fieldProgram);
      if (postProgram) gl.deleteProgram(postProgram);
      if (framebuffer) gl.deleteFramebuffer(framebuffer);
      if (sceneTexture) gl.deleteTexture(sceneTexture);
      if (glyphTexture) gl.deleteTexture(glyphTexture);
      fieldProgram = null;
      postProgram = null;
      fieldUniforms = null;
      postUniforms = null;
      framebuffer = null;
      sceneTexture = null;
      glyphTexture = null;
      sceneWidth = 0;
      sceneHeight = 0;
    };

    const initGl = (): boolean => {
      disposeGl();
      fieldProgram = compileProgram(gl, FIELD_SHADER);
      postProgram = compileProgram(gl, RARITY_SHADER);
      const locationsOf = (
        program: WebGLProgram | null,
        names: readonly string[],
      ): UniformLocations | null =>
        program
          ? Object.fromEntries(names.map((name) => [name, gl.getUniformLocation(program, name)]))
          : null;
      fieldUniforms = locationsOf(fieldProgram, [
        "iResolution",
        "iTime",
        "uLightMode",
        "uDarkBackground",
        "uLightBackground",
      ]);
      postUniforms = locationsOf(postProgram, [
        "iResolution",
        "iTime",
        "uLightMode",
        "uDarkBackground",
        "uLightBackground",
        "uPixelRatio",
        "tScene",
        "tGlyphs",
      ]);
      framebuffer = gl.createFramebuffer();
      sceneTexture = gl.createTexture();
      glyphTexture = uploadGlyphAtlas(gl);
      return Boolean(fieldProgram && postProgram && framebuffer && sceneTexture && glyphTexture);
    };

    const fitCanvas = (): number => {
      const cssW = Math.max(1, stageNode.clientWidth || window.innerWidth);
      const cssH = Math.max(1, stageNode.clientHeight || window.innerHeight);
      const scale = Math.min(
        window.devicePixelRatio || 1,
        2,
        Math.sqrt(MAX_PIXELS / (cssW * cssH)),
      );
      const w = Math.max(1, Math.floor(cssW * scale));
      const h = Math.max(1, Math.floor(cssH * scale));
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      return scale;
    };

    const ensureScene = () => {
      if (!framebuffer || !sceneTexture) return;
      if (sceneWidth === canvas.width && sceneHeight === canvas.height) return;
      sceneWidth = canvas.width;
      sceneHeight = canvas.height;
      gl.bindTexture(gl.TEXTURE_2D, sceneTexture);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
      gl.texImage2D(
        gl.TEXTURE_2D,
        0,
        gl.RGBA,
        sceneWidth,
        sceneHeight,
        0,
        gl.RGBA,
        gl.UNSIGNED_BYTE,
        null,
      );
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, sceneTexture, 0);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    };

    const setCommonUniforms = (uniforms: UniformLocations, time: number, mode: number) => {
      gl.uniform2f(uniforms.iResolution ?? null, canvas.width, canvas.height);
      gl.uniform1f(uniforms.iTime ?? null, time);
      gl.uniform1f(uniforms.uLightMode ?? null, mode);
      gl.uniform3f(
        uniforms.uDarkBackground ?? null,
        DARK_BACKGROUND[0],
        DARK_BACKGROUND[1],
        DARK_BACKGROUND[2],
      );
      gl.uniform3f(
        uniforms.uLightBackground ?? null,
        LIGHT_BACKGROUND[0],
        LIGHT_BACKGROUND[1],
        LIGHT_BACKGROUND[2],
      );
    };

    const draw = () => {
      if (
        disposed ||
        !fieldProgram ||
        !postProgram ||
        !fieldUniforms ||
        !postUniforms ||
        !sceneTexture
      )
        return;
      const scale = fitCanvas();
      ensureScene();
      gl.viewport(0, 0, canvas.width, canvas.height);
      gl.bindFramebuffer(gl.FRAMEBUFFER, framebuffer);
      bindProgram(fieldProgram);
      setCommonUniforms(fieldUniforms, elapsed, lightMode);
      gl.drawArrays(gl.TRIANGLES, 0, 3);

      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      bindProgram(postProgram);
      setCommonUniforms(postUniforms, elapsed, lightMode);
      gl.uniform1f(
        postUniforms.uPixelRatio ?? null,
        Math.max(GLYPH_CELL_SCALE, scale * GLYPH_CELL_SCALE),
      );
      gl.activeTexture(gl.TEXTURE0);
      gl.bindTexture(gl.TEXTURE_2D, sceneTexture);
      gl.uniform1i(postUniforms.tScene ?? null, 0);
      gl.activeTexture(gl.TEXTURE1);
      gl.bindTexture(gl.TEXTURE_2D, glyphTexture);
      gl.uniform1i(postUniforms.tGlyphs ?? null, 1);
      gl.drawArrays(gl.TRIANGLES, 0, 3);
      if (stageNode.dataset.unoneonReady !== "true") stageNode.dataset.unoneonReady = "true";
    };

    // An unfocused window keeps its last frame, so the GPU is free for the app in front.
    const shouldRun = () =>
      !disposed && !motionQuery.matches && !document.hidden && document.hasFocus();

    const tick = (now: number) => {
      rafId = shouldRun() ? window.requestAnimationFrame(tick) : 0;
      if (now - lastFrameAt < FRAME_MS) return;
      const delta = lastFrameAt === 0 ? 0 : Math.min((now - lastFrameAt) / 1000, 0.1);
      lastFrameAt = now;
      elapsed += delta;
      const target = isLight() ? 1 : 0;
      lightMode += (target - lightMode) * (1 - Math.exp(-delta * THEME_EASE));
      if (Math.abs(target - lightMode) < 0.002) lightMode = target;
      draw();
    };

    const syncLoop = () => {
      if (shouldRun()) {
        if (!rafId) {
          lastFrameAt = 0;
          rafId = window.requestAnimationFrame(tick);
        }
      } else {
        if (rafId) window.cancelAnimationFrame(rafId);
        rafId = 0;
        // Reduced motion / hidden: paint the current appearance once, unless the
        // theme class is unchanged under reduced motion (nothing new to show).
        const targetLightMode = isLight() ? 1 : 0;
        if (motionQuery.matches && targetLightMode === lightMode) return;
        lightMode = targetLightMode;
        draw();
      }
    };

    const handleResize = () => {
      // Coalesce resize-observer spam (e.g. sidebar drags) into one frame.
      if (resizeRafId) return;
      resizeRafId = window.requestAnimationFrame(() => {
        resizeRafId = 0;
        draw();
        syncLoop();
      });
    };

    const handleContextLost = (event: Event) => {
      event.preventDefault();
      delete stageNode.dataset.unoneonReady;
      if (rafId) window.cancelAnimationFrame(rafId);
      if (resizeRafId) window.cancelAnimationFrame(resizeRafId);
      resizeRafId = 0;
      rafId = 0;
    };

    const handleContextRestored = () => {
      if (initGl()) draw();
      syncLoop();
    };

    const classObserver = new MutationObserver(() => syncLoop());
    classObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });

    const stopObservingResize = observeResize(stageNode, handleResize);

    canvas.addEventListener("webglcontextlost", handleContextLost);
    canvas.addEventListener("webglcontextrestored", handleContextRestored);
    window.addEventListener("resize", handleResize);
    document.addEventListener("visibilitychange", syncLoop);
    window.addEventListener("focus", syncLoop);
    window.addEventListener("blur", syncLoop);
    motionQuery.addEventListener("change", syncLoop);

    if (initGl()) {
      draw();
      syncLoop();
    }

    return () => {
      disposed = true;
      if (rafId) window.cancelAnimationFrame(rafId);
      if (resizeRafId) window.cancelAnimationFrame(resizeRafId);
      classObserver.disconnect();
      stopObservingResize();
      canvas.removeEventListener("webglcontextlost", handleContextLost);
      canvas.removeEventListener("webglcontextrestored", handleContextRestored);
      window.removeEventListener("resize", handleResize);
      document.removeEventListener("visibilitychange", syncLoop);
      window.removeEventListener("focus", syncLoop);
      window.removeEventListener("blur", syncLoop);
      motionQuery.removeEventListener("change", syncLoop);
      delete stageNode.dataset.unoneonReady;
      disposeGl();
    };
  });

  return (
    <div
      ref={bindStageRef}
      aria-hidden="true"
      data-unoneon-shader-backdrop=""
      className="pointer-events-none fixed inset-0 z-0 overflow-hidden select-none"
    >
      <canvas className="absolute inset-0 block h-full w-full" />
      <div
        data-unoneon-scrim=""
        className="pointer-events-none absolute inset-0 bg-background/25 dark:bg-background/35"
      />
    </div>
  );
}
