/**
 * Shaders for the Event Horizon theme.
 *
 * Light bending depends only on the camera, so MAP_SHADER traces it once and stores where each
 * pixel's ray meets the accretion disk. A frame then only shades the disk at those points.
 */
export const VERTEX_SHADER = `#version 300 es
void main() {
  vec2 p = vec2((gl_VertexID << 1) & 2, gl_VertexID & 2);
  gl_Position = vec4(p * 2.0 - 1.0, 0.0, 1.0);
}
`;

const DISK_PROFILE = `
const float TAU = 6.2831853;
const float RI = 3.0;
const float RO = 13.5;

float envelope(float r) {
  float x = (r - RI) / (RO - RI);
  return smoothstep(0.0, 0.05, x) * pow(max(1.0 - x, 0.0), 1.55);
}

vec4 shade(float r, float g, float density) {
  float x = (r - RI) / (RO - RI);
  float env = envelope(r);
  float intensity = pow(g, 2.7) * env * (0.12 + 1.75 * density);
  float temp = clamp((1.0 - x) * 0.9 * g, 0.0, 1.5);
  vec3 c = mix(vec3(0.85, 0.20, 0.045), vec3(1.0, 0.56, 0.22), smoothstep(0.12, 0.55, temp));
  c = mix(c, vec3(1.0, 0.87, 0.70), smoothstep(0.5, 0.95, temp));
  c = mix(c, vec3(0.80, 0.90, 1.0), smoothstep(0.95, 1.35, temp));
  return vec4(c * intensity * 1.25, clamp(env * (0.35 + 1.5 * density), 0.0, 0.94));
}
`;

export const MAP_SHADER = `#version 300 es
precision highp float;
uniform vec2 uResolution;
layout(location = 0) out vec4 outFirst;
layout(location = 1) out vec4 outSecond;
layout(location = 2) out vec4 outBehind;
layout(location = 3) out vec4 outGlow;
${DISK_PROFILE}
float hash3(vec3 p) {
  p = fract(p * 0.3183099 + 0.1);
  p *= 17.0;
  return fract(p.x * p.y * p.z * (p.x + p.y + p.z));
}

vec3 sky(vec3 d) {
  vec3 c = vec3(0.0);
  for (int l = 0; l < 3; l++) {
    vec3 q = d * (46.0 + float(l) * 38.0);
    vec3 i = floor(q);
    float r = hash3(i + float(l) * 17.0);
    if (r > 0.982) {
      vec3 o = vec3(hash3(i + 1.7), hash3(i + 5.1), hash3(i + 9.4)) * 0.6 + 0.2;
      float m = length(q - i - o);
      float b = exp(-m * m * 90.0) * 0.7 * (r - 0.982) / 0.018;
      c += b * mix(vec3(1.0, 0.8, 0.62), vec3(0.7, 0.85, 1.0), hash3(i + 3.3)) * 0.9;
    }
  }
  return c;
}

void trace(vec2 uv, out vec4 first, out vec4 second, out vec3 behind, out vec3 glow) {
  first = second = vec4(0.0);
  behind = glow = vec3(0.0);
  float inclination = 0.135;
  vec3 ro = 27.0 * vec3(0.0, sin(inclination), cos(inclination));
  vec3 f = normalize(-ro), s = normalize(cross(f, vec3(0.0, 1.0, 0.0))), u = cross(s, f);
  vec3 p = ro, v = normalize(f * 1.62 + uv.x * s + uv.y * u);
  vec3 hv = cross(p, v);
  float h2 = dot(hv, hv);
  float clear = 1.0, clearBehind = 1.0;
  int hits = 0;
  bool captured = false;
  for (int i = 0; i < 420; i++) {
    float r = length(p);
    if (r < 1.0) { captured = true; break; }
    if (r > 40.0 && dot(p, v) > 0.0) break;
    float dt = clamp(0.045 * r, 0.02, 0.7);
    if (abs(p.y) < 0.7 && r < 15.0) dt = min(dt, 0.12 + 0.02 * r);
    vec3 pull = -1.5 * h2 * p / pow(r, 5.0);
    vec3 vn = v + pull * dt;
    vec3 pn = p + (v + pull * dt * 0.5) * dt;
    if (p.y * pn.y < 0.0) {
      vec3 q = mix(p, pn, p.y / (p.y - pn.y));
      float qr = length(q.xz);
      if (qr > RI && qr < RO) {
        float beta = 0.62 * inversesqrt(qr / RI);
        float doppler = sqrt(1.0 - beta * beta)
          / (1.0 - beta * dot(normalize(vec3(q.z, 0.0, -q.x)), -normalize(v)));
        doppler *= sqrt(max(0.0, 1.0 - 1.0 / qr));
        vec4 hit = vec4(qr, atan(q.z, q.x), doppler, 1.0);
        vec4 still = shade(qr, doppler, 0.45);
        hits++;
        if (hits == 1) first = hit;
        else if (hits == 2) second = hit;
        else { behind += clearBehind * still.rgb; clearBehind *= 1.0 - still.a; }
        clear *= 1.0 - still.a;
      }
    }
    float rr = length(p.xz);
    if (rr < RO && rr > 2.6) {
      float g = exp(-abs(p.y) * 7.0) * pow(max(0.0, 1.0 - (rr - 2.6) / (RO - 2.6)), 2.5);
      glow += clear * g * dt * vec3(1.0, 0.5, 0.2) * 0.028;
    }
    p = pn;
    v = vn;
  }
  if (!captured) behind += clearBehind * sky(normalize(v));
}

void main() {
  float roll = -0.21;
  mat2 turn = mat2(cos(roll), -sin(roll), sin(roll), cos(roll));
  vec4 first, second;
  vec3 behind, glow, behindSum = vec3(0.0), glowSum = vec3(0.0);
  for (int j = 0; j < 2; j++) for (int i = 0; i < 2; i++) {
    vec2 at = gl_FragCoord.xy + vec2(i, j) * 0.5 - 0.25;
    trace(turn * ((at - 0.5 * uResolution) / uResolution.y), first, second, behind, glow);
    behindSum += behind;
    glowSum += glow;
  }
  trace(turn * ((gl_FragCoord.xy - 0.5 * uResolution) / uResolution.y), outFirst, outSecond, behind, glow);
  outBehind = vec4(behindSum * 0.25, 1.0);
  outGlow = vec4(glowSum * 0.25, 1.0);
}
`;

export const DISK_SHADER = `#version 300 es
precision highp float;
uniform sampler2D tFirst, tSecond, tBehind, tGlow;
uniform float uPhase, uFlare, uInfall, uInfallStrength;
out vec4 fragColor;
${DISK_PROFILE}
float hash(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p, float period) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  float x0 = mod(i.x, period), x1 = mod(i.x + 1.0, period);
  return mix(
    mix(hash(vec2(x0, i.y)), hash(vec2(x1, i.y)), f.x),
    mix(hash(vec2(x0, i.y + 1.0)), hash(vec2(x1, i.y + 1.0)), f.x), f.y);
}

float fbm(vec2 p, float period) {
  float a = 0.5, s = 0.0;
  for (int i = 0; i < 5; i++) {
    s += a * noise(p, period);
    p = vec2(p.x * 2.0, p.y * 2.1 + 7.3);
    period *= 2.0;
    a *= 0.52;
  }
  return s;
}

float flow(float r, float angle, float t, float seed) {
  float turn = (angle + 5.2 * pow(r, -1.5) * t * 2.4) / TAU;
  return fbm(vec2(turn * 9.0, r * 2.6 + seed), 9.0) * 0.62
    + fbm(vec2(turn * 4.0, r * 7.5 + seed * 3.1), 4.0) * 0.55;
}

vec4 disk(vec4 hit) {
  if (hit.w < 0.5) return vec4(0.0);
  // Two sheared copies crossfade, so the pattern flows forever without winding up.
  float k = fract(uPhase), k2 = fract(uPhase + 0.5);
  float w = 1.0 - abs(2.0 * k - 1.0);
  float density = flow(hit.x, hit.y, (k - 0.5) * 8.0, 3.0) * w
    + flow(hit.x, hit.y, (k2 - 0.5) * 8.0, 41.0) * (1.0 - w);
  vec4 c = shade(hit.x, hit.z, smoothstep(0.34, 0.86, density));
  float front = (hit.x - mix(RO, RI, uInfall)) / 1.2;
  c.rgb *= 1.0 + uFlare + uInfallStrength * exp(-front * front);
  return c;
}

void main() {
  ivec2 at = ivec2(gl_FragCoord.xy);
  vec4 a = disk(texelFetch(tFirst, at, 0));
  vec4 b = disk(texelFetch(tSecond, at, 0));
  vec3 c = texelFetch(tGlow, at, 0).rgb * (1.0 + uFlare)
    + a.rgb + (1.0 - a.a) * (b.rgb + (1.0 - b.a) * texelFetch(tBehind, at, 0).rgb);
  fragColor = vec4(c / (1.0 + c * 0.22), 1.0);
}
`;

/** Runs at quarter size. rgb = bloom plus the anamorphic streak. */
export const BLOOM_SHADER = `#version 300 es
precision highp float;
uniform sampler2D tDisk;
uniform vec2 uResolution;
out vec4 fragColor;
void main() {
  vec2 u = gl_FragCoord.xy / uResolution;
  float aspect = uResolution.x / uResolution.y;
  vec3 bloom = vec3(0.0), streak = vec3(0.0);
  float weight = 0.0;
  for (int i = 0; i < 64; i++) {
    float a = float(i) * 2.39996, r = sqrt(float(i) + 0.5) * 0.0148, k = exp(-float(i) * 0.05);
    bloom += max(texture(tDisk, u + vec2(cos(a) / aspect, sin(a)) * r).rgb - 0.35, 0.0) * k;
    weight += k;
  }
  for (int i = -20; i <= 20; i++) {
    float f = float(i) / 20.0;
    vec3 s = texture(tDisk, u + vec2(f * 0.24, -f * 0.24 * aspect * 0.213)).rgb;
    streak += max(s - 1.05, 0.0) * exp(-f * f * 5.0);
  }
  fragColor = vec4(bloom / weight * 0.6 + streak / 41.0 * vec3(0.6, 0.75, 1.0) * 0.55, 1.0);
}
`;

export const COMPOSITE_SHADER = `#version 300 es
precision highp float;
uniform sampler2D tDisk, tBloom;
uniform vec2 uResolution;
uniform vec2 uCenter;
uniform vec2 uWave; // radius, strength
uniform vec4 uBox; // composer: centre x, bottom y, half width, unused; in uv
uniform float uGlow, uShade, uExposure, uTime;
out vec4 fragColor;
void main() {
  vec2 u = gl_FragCoord.xy / uResolution;
  float aspect = uResolution.x / uResolution.y;

  // A gravitational wave: it bends what is behind it, then leaves a thin line of light.
  vec2 d = (u - uCenter) * vec2(aspect, 1.0);
  vec2 q = mat2(0.993, -0.12, 0.12, 0.993) * d / vec2(1.0, 0.5);
  float gap = length(q) - uWave.x;
  float bend = gap * exp(-gap * gap * 130.0) * uWave.y;
  u -= normalize(d + 1e-5) * bend * 0.9 / vec2(aspect, 1.0);

  vec3 c = texture(tDisk, u).rgb + texture(tBloom, u).rgb;
  c = mix(c, c * vec3(1.12, 0.84, 0.62), uShade * 0.7);
  c *= uExposure * mix(1.0, mix(0.055, 0.34, smoothstep(0.2, 0.5, abs(u.x - uCenter.x))), uShade);
  c += vec3(1.0, 0.74, 0.48) * uWave.y * (exp(-gap * gap * 9000.0) * 0.34 + exp(-gap * gap * 260.0) * 0.05);

  if (uGlow > 0.001) {
    float x = (u.x - uBox.x) / max(uBox.z, 0.01);
    float lift = 0.13 + 0.03 * sin(x * 4.0 + uTime * 5.0) + 0.02 * sin(x * 9.0 - uTime * 7.0);
    float y = max(u.y - uBox.y, 0.0) / (lift * (0.5 + uGlow));
    float side = exp(-x * x * 1.5);
    vec3 ember = mix(vec3(1.0, 0.27, 0.06), vec3(1.0, 0.56, 0.22), 0.5 + 0.5 * sin(x * 3.0 - uTime * 3.0));
    c += ember * exp(-y * y * 1.6) * side * uGlow * 0.55;
  }

  c = (c * (2.51 * c + 0.03)) / (c * (2.43 * c + 0.59) + 0.14);
  c = pow(clamp(c, 0.0, 1.0), vec3(1.0 / 2.05));
  float n = fract(sin(dot(gl_FragCoord.xy, vec2(12.98, 78.23))) * 43758.5);
  fragColor = vec4(c + (n - 0.5) / 255.0, 1.0);
}
`;

/** Embers in orbit while an agent works. The GPU places them, so they cost no script time. */
export const EMBER_VERTEX_SHADER = `#version 300 es
uniform vec2 uResolution, uCenter;
uniform float uTime, uWork;
out float vLight;
float hash(float n) { return fract(sin(n * 91.7) * 43758.5453); }
void main() {
  float id = float(gl_VertexID);
  float r = mix(0.24, 0.66, hash(id));
  float a = hash(id + 7.0) * 6.2831853 + uTime * 0.17 / pow(r, 1.5);
  vec2 p = vec2(cos(a), sin(a) * (0.19 + 0.05 * hash(id + 3.0))) * r;
  p = mat2(0.978, -0.208, 0.208, 0.978) * p;
  gl_Position = vec4((uCenter + p / vec2(uResolution.x / uResolution.y, 1.0)) * 2.0 - 1.0, 0.0, 1.0);
  gl_PointSize = mix(3.0, 7.0, hash(id + 11.0)) * uResolution.y / 810.0;
  vLight = uWork * (0.6 + 0.9 * hash(id + 5.0)) * smoothstep(0.35, -0.2, sin(a));
}
`;

export const EMBER_SHADER = `#version 300 es
precision highp float;
in float vLight;
out vec4 fragColor;
void main() {
  float d = length(gl_PointCoord - 0.5) * 2.0;
  fragColor = vec4(vec3(1.0, 0.76, 0.48) * vLight * (exp(-d * d * 9.0) + 0.2 * exp(-d * d * 2.5)) * smoothstep(1.0, 0.7, d), 1.0);
}
`;
