//! The animated ASCII backdrop, drawn by one small fragment shader.
//!
//! No bitmap assets and no web view: a dozen 5x7 glyphs live in the shader as
//! bit masks, and one swirl field (the same one T3 Code's web backdrop uses)
//! picks a glyph per cell. The shader also paints the frosted strips behind the
//! sidebar and the header, so those panels need no blur pass of their own.
//!
//! It is still by default. [`Backdrop::stir`] sets it drifting for a moment and
//! [`Backdrop::tick`] advances it from the app's `poll`, slowing to a stop; then
//! no timer is armed and the window draws nothing. It never moves while the
//! window is unfocused or hidden, with reduced motion, or switched off.

use std::cell::Cell;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;
use std::time::Duration;

use rune::{Color, El, ElementShader, Live, ShaderSpec, Tx, WakeKey, el};

/// The window's base colour, also what shows while the shader compiles.
pub const INK: Color = Color { r: 0.0024, g: 0.0030, b: 0.0044, a: 1.00 }; // #080a0e

/// How long one interaction keeps the backdrop moving, in seconds.
const DRIFT: f64 = 2.4;
/// Seconds between steps while it moves (about 16 a second).
const STEP: f64 = 0.06;
const WAKE: WakeKey = WakeKey::new(0x7433_6264);
/// Present in the app's own data folder when the backdrop was switched off.
const OFF_FILE: &str = "backdrop-off";

/// Where the panels are, so the shader frosts under them and keeps glyphs out of
/// the reading column. All in window points.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct Zones {
    pub sidebar: f32,
    pub header: f32,
    /// Centre and half width of the column with text; zero half width means none.
    pub column: [f32; 2],
}

#[derive(Debug)]
pub struct Backdrop {
    pub on: bool,
    /// Set by the view from the system preference.
    pub still: Cell<bool>,
    focused: bool,
    stirred: bool,
    until: f64,
    last: f64,
    phase: Live<f32>,
}

impl Default for Backdrop {
    fn default() -> Self {
        Self {
            on: true,
            still: Cell::new(false),
            focused: false,
            stirred: false,
            until: 0.0,
            last: 0.0,
            phase: Live::new(7.0),
        }
    }
}

impl Backdrop {
    /// Starts (or extends) the drift at the next `tick`.
    pub fn stir(&mut self) {
        self.stirred = true;
    }

    pub fn set_focused(&mut self, focused: bool) {
        self.focused = focused;
        self.stirred = focused;
    }

    fn may_move(&self) -> bool {
        self.on && self.focused && !self.still.get()
    }

    /// Advances the drift to `now`. Returns the delay until the next step, or
    /// `None` once it rests.
    fn step(&mut self, now: f64, visible: bool) -> Option<Duration> {
        let stirred = std::mem::take(&mut self.stirred);
        if !self.may_move() || !visible {
            self.until = 0.0;
            return None;
        }
        if stirred {
            if now >= self.until {
                self.last = now;
            }
            self.until = now + DRIFT;
        }
        if now >= self.until {
            return None;
        }
        let dt = now - self.last;
        if dt >= STEP * 0.9 {
            // Ease out: full speed while fresh, slowing to a stop.
            let left = ((self.until - now) / DRIFT).clamp(0.0, 1.0);
            self.phase.set(self.phase.get() + (dt.min(0.1) * left) as f32);
            self.last = now;
        }
        Some(Duration::from_secs_f64(STEP))
    }

    /// Call from the app's `poll`.
    pub fn tick(&mut self, now: f64, tx: &mut Tx) {
        match self.step(now, tx.window_visible()) {
            Some(delay) => tx.wake_after_key(WAKE, delay),
            None => tx.cancel_wake(WAKE),
        }
    }

    /// Whether the user switched it off earlier (`dir` is the app's own folder).
    pub fn load(&mut self, dir: Option<&Path>) {
        self.on = !dir.is_some_and(|d| d.join(OFF_FILE).exists());
    }

    /// Flips the switch and, with a `dir`, remembers it. Losing the preference is
    /// harmless, so a write error is ignored.
    pub fn toggle(&mut self, dir: Option<PathBuf>) {
        self.on = !self.on;
        self.stirred = self.on;
        if let Some(dir) = dir {
            let file = dir.join(OFF_FILE);
            let _ = if self.on {
                std::fs::remove_file(file)
            } else {
                std::fs::create_dir_all(&dir).and_then(|()| std::fs::write(file, b""))
            };
        }
    }

    /// The full-window layer behind everything.
    pub fn layer(&self, zones: Zones) -> El {
        let base = el()
            .key("backdrop")
            .pin(Some(0.0), Some(0.0), Some(0.0), Some(0.0))
            .fill(INK);
        if !self.on {
            return base;
        }
        base.shader(
            ElementShader::new(&*SPEC)
                .uniform_vec4([zones.sidebar, zones.header, zones.column[0], zones.column[1]])
                .live_f32(&self.phase),
        )
    }
}

static SPEC: LazyLock<ShaderSpec> = LazyLock::new(|| ShaderSpec::new(WGSL));

const WGSL: &str = r#"
// Rows 0-3 and 4-6 of twelve 5x7 glyphs: . : ~ + i x t c z 0 # @
const TOP = array<u32, 12>(0u, 4096u, 690176u, 1020032u, 137220u, 345088u, 145540u, 47104u, 293888u, 714286u, 359754u, 718382u);
const LOW = array<u32, 12>(128u, 128u, 8u, 132u, 452u, 17732u, 388u, 449u, 31812u, 14899u, 10591u, 14397u);
const CELL = vec2<f32>(14.0, 20.0);

fn hash(p: vec2<f32>) -> f32 {
    return fract(sin(dot(p, vec2<f32>(12.9898, 78.233))) * 43758.5453);
}

// The swirl of T3 Code's backdrop, 0..1.
fn field(cell: vec2<f32>, grid: vec2<f32>, t: f32) -> f32 {
    let d = cell - grid * vec2<f32>(0.62, 0.46);
    let e = vec2<f32>(d.x, d.y * 1.4);
    let dist = length(e);
    let swirl = sin(dist * 0.2 - t * 1.2 + atan2(e.y, e.x + 0.0001) * 3.0);
    let drift = cos(cell.x * 0.09 + t * 0.5) * sin(cell.y * 0.11 - t * 0.4);
    let decay = max(0.0, 1.0 - dist / (max(grid.x, grid.y) * 0.85));
    return clamp(((swirl * 0.6 + drift * 0.4) * decay + 1.15) / 2.3, 0.0, 0.999);
}

fn glyph(index: u32, q: vec2<f32>) -> f32 {
    if (q.x < 0.0 || q.y < 0.0 || q.x >= 5.0 || q.y >= 7.0) { return 0.0; }
    let bit = u32(q.y) * 5u + u32(q.x);
    var top = TOP; var low = LOW;
    if (bit < 20u) { return f32((top[index] >> bit) & 1u); }
    return f32((low[index] >> (bit - 20u)) & 1u);
}

@fragment
fn fs_main(in: RuneShaderIn) -> @location(0) vec4<f32> {
    let size = u_rune.size;
    let p = in.uv * size;
    let zone = u_rune.params[0];
    let t = u_rune.params[1].x;
    let grid = size / CELL;

    // Deep ink, a cold light from the top right and a sea-green one from below.
    var c = mix(vec3<f32>(0.036, 0.046, 0.066), vec3<f32>(0.022, 0.028, 0.040), in.uv.y);
    let a = length((in.uv - vec2<f32>(0.86, -0.10)) * vec2<f32>(1.0, 1.25));
    let b = length((in.uv - vec2<f32>(0.10, 1.12)) * vec2<f32>(1.0, 1.1));
    c += vec3<f32>(0.035, 0.085, 0.150) * pow(max(0.0, 1.0 - a / 0.95), 2.0);
    c += vec3<f32>(0.010, 0.070, 0.070) * pow(max(0.0, 1.0 - b / 0.85), 2.0);

    let in_side = p.x < zone.x;
    let in_head = !in_side && p.y < zone.y;
    if (in_side || in_head) {
        // Frosted: the same field, smooth instead of in glyphs.
        let f = field(p / CELL, grid, t);
        c += vec3<f32>(0.020, 0.036, 0.052) + vec3<f32>(0.018, 0.040, 0.056) * smoothstep(0.35, 0.95, f);
        if (in_side) {
            // The pane bends light at its far edge.
            let edge = zone.x - p.x;
            c += vec3<f32>(0.030, 0.052, 0.070) * exp(-edge / 5.0);
        }
    } else {
        let cell = floor(p / CELL);
        let f = field(cell + 0.5, grid, t);
        if (f > 0.42) {
            let pick = u32(clamp((f - 0.42) / 0.58, 0.0, 0.999) * 12.0);
            let q = (p - cell * CELL - vec2<f32>(3.5, 5.1)) / 1.4;
            // Four taps soften the dots at any scale.
            let h = 0.3;
            let ink = 0.25 * (glyph(pick, q + vec2<f32>(h, h)) + glyph(pick, q + vec2<f32>(-h, h))
                + glyph(pick, q + vec2<f32>(h, -h)) + glyph(pick, q + vec2<f32>(-h, -h)));
            var strength = 1.0;
            if (zone.w > 0.0) {
                strength = 0.85 * smoothstep(zone.w + 6.0, zone.w + 90.0, abs(p.x - zone.z));
            }
            let tone = mix(vec3<f32>(0.25, 0.50, 0.95), vec3<f32>(0.55, 0.93, 0.95), smoothstep(0.5, 0.95, f));
            c = mix(c, tone, ink * (f - 0.40) * 0.60 * strength);
        }
    }
    // Under one step of noise: no banding in the dark gradients.
    c += (hash(in.pos.xy) - 0.5) / 255.0;
    return rune_from_srgb(vec4<f32>(clamp(c, vec3<f32>(0.0), vec3<f32>(1.0)), 1.0));
}
"#;

#[cfg(test)]
mod tests {
    use super::*;

    fn moving() -> Backdrop {
        let mut b = Backdrop::default();
        b.set_focused(true);
        b
    }

    /// Steps until it rests; returns how many steps were asked for.
    fn run(b: &mut Backdrop, from: f64) -> usize {
        let mut now = from;
        let mut steps = 0;
        while let Some(delay) = b.step(now, true) {
            now += delay.as_secs_f64();
            steps += 1;
            assert!(steps < 1000, "it never rests");
        }
        steps
    }

    #[test]
    fn focus_moves_it_for_a_moment_and_then_it_rests() {
        let mut b = moving();
        let before = b.phase.get();
        let steps = run(&mut b, 10.0);
        assert!((20..60).contains(&steps), "{steps} steps");
        assert!(b.phase.get() > before);
        let rest = b.phase.get();
        assert_eq!(b.step(60.0, true), None);
        assert_eq!(b.phase.get(), rest);
    }

    #[test]
    fn it_never_moves_unfocused_hidden_off_or_with_reduced_motion() {
        let phase = Backdrop::default().phase.get();
        let mut unfocused = Backdrop::default();
        unfocused.stir();
        assert_eq!(unfocused.step(1.0, true), None);

        assert_eq!(moving().step(1.0, false), None);

        let mut off = moving();
        off.toggle(None);
        off.stir();
        assert_eq!(off.step(1.0, true), None);

        let mut reduced = moving();
        reduced.still.set(true);
        assert_eq!(reduced.step(1.0, true), None);
        assert_eq!(reduced.phase.get(), phase);
    }

    #[test]
    fn losing_focus_stops_it_midway() {
        let mut b = moving();
        assert!(b.step(1.0, true).is_some());
        assert!(b.step(1.1, true).is_some());
        b.set_focused(false);
        assert_eq!(b.step(1.2, true), None);
    }

    #[test]
    fn the_switch_is_remembered() {
        let dir = std::env::temp_dir().join(format!("t3-native-backdrop-{}", std::process::id()));
        let mut b = Backdrop::default();
        b.toggle(Some(dir.clone()));
        let mut next = Backdrop::default();
        next.load(Some(&dir));
        assert!(!next.on);
        b.toggle(Some(dir.clone()));
        next.load(Some(&dir));
        assert!(next.on);
        let _ = std::fs::remove_dir_all(dir);
    }
}
