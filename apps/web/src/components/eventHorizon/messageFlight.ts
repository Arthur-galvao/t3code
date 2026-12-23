const MAX_GLYPHS = 64;
const SPARKS = 90;
const FALL_SECONDS = 0.62;
const FLIGHT_SECONDS = 1.7;

interface Glyph {
  readonly char: string;
  readonly x: number;
  readonly y: number;
}

export interface SentMessage {
  readonly glyphs: readonly Glyph[];
  readonly font: string;
  readonly box: DOMRect;
}

export interface FlightTarget {
  readonly x: number;
  readonly y: number;
  /** Height of the scene on screen, which sets the orbit size. */
  readonly scale: number;
}

export interface Flight {
  /** Draws one frame. Returns false when the flight is over. */
  readonly draw: (now: number, target: FlightTarget) => boolean;
  readonly cancel: () => void;
}

const clamp = (value: number) => Math.min(1, Math.max(0, value));
const smooth = (from: number, to: number, value: number) => {
  const x = clamp((value - from) / (to - from));
  return x * x * (3 - 2 * x);
};
const mix = (from: number, to: number, amount: number) => from + (to - from) * amount;

/** Reads where each visible character sits, so the drawn copy starts exactly on top of the text. */
export function captureMessage(editor: HTMLElement, composer: HTMLElement): SentMessage | null {
  if (editor.innerText.trim() === "") return null;
  const box = composer.getBoundingClientRect();
  const style = getComputedStyle(editor);
  const glyphs: Glyph[] = [];
  const range = document.createRange();
  const walker = document.createTreeWalker(editor, NodeFilter.SHOW_TEXT);
  while (glyphs.length < MAX_GLYPHS && walker.nextNode()) {
    const node = walker.currentNode;
    let offset = 0;
    for (const char of node.textContent ?? "") {
      const start = offset;
      offset += char.length;
      if (char.trim() === "") continue;
      range.setStart(node, start);
      range.setEnd(node, offset);
      const rect = range.getBoundingClientRect();
      if (rect.width === 0 || rect.top < box.top || rect.bottom > box.bottom) continue;
      glyphs.push({ char, x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
      if (glyphs.length >= MAX_GLYPHS) break;
    }
  }
  const font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`;
  return { glyphs, font, box };
}

/** A sent message stretches into the hole while the send button throws sparks into orbit. */
export function createFlight(canvas: HTMLCanvasElement, message: SentMessage): Flight | null {
  const context = canvas.getContext("2d");
  if (!context) return null;
  const width = window.innerWidth;
  const height = window.innerHeight;
  const ratio = Math.min(window.devicePixelRatio || 1, 1.5);
  canvas.width = Math.round(width * ratio);
  canvas.height = Math.round(height * ratio);
  canvas.style.display = "block";
  const startedAt = performance.now();
  const origin = { x: message.box.right - 24, y: message.box.bottom - 24 };
  const sparks = Array.from({ length: SPARKS }, () => ({
    angle: Math.random() * Math.PI * 2,
    speed: 0.5 + Math.random(),
    radius: 0.2 + Math.random() * 0.34,
    size: 0.6 + Math.random() * 1.5,
    delay: Math.random() * 0.14,
    color: ["255 236 212", "255 196 128", "255 150 84"][Math.floor(Math.random() * 3)],
  }));
  const first = message.glyphs[0]?.x ?? 0;
  const span = Math.max(1, ...message.glyphs.map((glyph) => glyph.x - first));

  const cancel = () => {
    canvas.style.display = "none";
    canvas.width = 0;
    canvas.height = 0;
  };

  return {
    cancel,
    draw: (now, target) => {
      const t = (now - startedAt) / 1000;
      if (t >= FLIGHT_SECONDS) {
        cancel();
        return false;
      }
      context.setTransform(ratio, 0, 0, ratio, 0, 0);
      context.clearRect(0, 0, width, height);

      context.font = message.font;
      context.textAlign = "center";
      context.textBaseline = "middle";
      for (const glyph of message.glyphs) {
        // Characters nearest the end of the line leave first, so the text pulls out as a thread.
        const wait = 0.2 * (1 - clamp((glyph.x - first) / span));
        const q = smooth(0, 1, (t - wait) / FALL_SECONDS);
        if (q >= 0.985) continue;
        const dx = glyph.x - target.x;
        const dy = glyph.y - target.y;
        const turn = q * 2.3;
        const x = target.x + (dx * Math.cos(turn) - dy * Math.sin(turn)) * (1 - q);
        const y = target.y + (dx * Math.sin(turn) * 0.55 + dy * Math.cos(turn)) * (1 - q);
        const pull = Math.sin(q * Math.PI);
        const heading = Math.atan2(target.y - y, target.x - x);
        context.save();
        context.translate(x, y);
        context.rotate(Math.atan(Math.tan(heading)) * pull);
        context.scale(1 + pull * 1.9, 1 - pull * 0.45);
        context.globalAlpha = 1 - smooth(0.88, 0.985, q);
        context.fillStyle = `rgb(255 ${Math.round(mix(240, 190, q))} ${Math.round(mix(240, 120, q))})`;
        context.fillText(glyph.char, 0, 0);
        context.restore();
      }

      context.globalCompositeOperation = "lighter";
      for (const spark of sparks) {
        const q = (t - spark.delay) / (FLIGHT_SECONDS - 0.15);
        if (q <= 0 || q >= 1) continue;
        const join = smooth(0.08, 0.42, q);
        const burst = 64 * spark.speed * (1 - (1 - Math.min(1, q * 5)) ** 2);
        const orbit = spark.angle + q * 4.6 * spark.speed;
        const radius = spark.radius * target.scale;
        const x = mix(
          origin.x + Math.cos(spark.angle) * burst,
          target.x + Math.cos(orbit) * radius,
          join,
        );
        const y = mix(
          origin.y + Math.sin(spark.angle) * burst,
          target.y + Math.sin(orbit) * radius * 0.24 + Math.cos(orbit) * radius * 0.2,
          join,
        );
        const light = 1 - smooth(0.6, 1, q);
        context.fillStyle = `rgb(${spark.color} / ${light * 0.16})`;
        context.beginPath();
        context.arc(x, y, spark.size * 3.4, 0, Math.PI * 2);
        context.fill();
        context.fillStyle = `rgb(${spark.color} / ${light})`;
        context.beginPath();
        context.arc(x, y, spark.size, 0, Math.PI * 2);
        context.fill();
      }
      context.globalCompositeOperation = "source-over";
      return true;
    },
  };
}
