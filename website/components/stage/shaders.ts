// The "Wild Coast" video drawn on the 3D screen: a procedural sunset over the sea, with a before/after
// split (left half quantised to look like 480p) for the sharpen chapter. Colours are authored in sRGB.
export const screenVertex = /* glsl */ `
varying vec2 vUv;
void main() { vUv = uv; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }
`;

export const screenFragment = /* glsl */ `
uniform float uTime, uRadius, uDim, uSplitOn, uSplit, uOpacity, uBezel;
uniform vec2 uSize;
uniform vec3 uSurface, uLime, uInk;
varying vec2 vUv;

float hash(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p); vec2 u = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), u.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), u.x), u.y);
}
float fbm(vec2 p) { float v = 0.0, a = 0.5; for (int i = 0; i < 5; i++) { v += a * noise(p); p *= 2.03; a *= 0.5; } return v; }

vec3 sceneCol(vec2 uv) {
  float t = uTime; float hz = 0.42;
  float sy = clamp((uv.y - hz) / (1.0 - hz), 0.0, 1.0);
  vec3 col = mix(vec3(1.0, 0.6, 0.37), vec3(0.78, 0.33, 0.43), smoothstep(0.0, 0.35, sy));
  col = mix(col, vec3(0.15, 0.1, 0.27), smoothstep(0.3, 1.0, sy));
  vec2 sp = vec2(0.64, hz + 0.1);
  float r = length((uv - sp) * vec2(1.7778, 1.0));
  col += vec3(1.0, 0.72, 0.4) * 0.38 * exp(-r * 7.0);
  col = mix(col, vec3(1.0, 0.88, 0.58), 1.0 - smoothstep(0.068, 0.074, r));
  float cl = fbm(vec2(uv.x * 3.0 + t * 0.015, uv.y * 11.0));
  float band = smoothstep(hz + 0.1, hz + 0.28, uv.y) * (1.0 - smoothstep(0.78, 0.98, uv.y));
  col = mix(col, col * 0.78 + vec3(0.22, 0.08, 0.14), smoothstep(0.55, 0.78, cl) * band * 0.7);
  if (uv.y < hz) {
    float dy = (hz - uv.y) / hz;
    col = mix(vec3(0.56, 0.3, 0.38), vec3(0.04, 0.11, 0.17), pow(dy, 0.6));
    float w = sin(uv.x * 55.0 * (1.0 + dy * 2.5) + t * 1.6 + fbm(uv * vec2(7.0, 28.0)) * 6.0);
    col += vec3(0.95, 0.62, 0.5) * smoothstep(0.86, 1.0, w) * 0.22 * (1.0 - dy * 0.6);
    float rx = abs((uv.x - sp.x) * 1.7778);
    float sh = noise(vec2(uv.x * 80.0, uv.y * 150.0 - t * 3.0));
    col += vec3(1.0, 0.76, 0.46) * (1.0 - smoothstep(0.0, 0.08 + dy * 0.14, rx)) * smoothstep(0.42, 0.9, sh) * (1.0 - dy * 0.7);
  }
  float ch = hz + 0.02 + 0.34 * smoothstep(0.44, 0.0, uv.x) + (fbm(vec2(uv.x * 7.0, 2.0)) - 0.5) * 0.09;
  if (uv.x < 0.48 && uv.y < ch) {
    float rim = smoothstep(ch - 0.012, ch, uv.y);
    col = mix(vec3(0.06, 0.045, 0.08), vec3(0.75, 0.4, 0.32), rim * 0.6);
  }
  vec2 v = uv - 0.5; col *= 1.0 - dot(v, v) * 0.55;
  return col;
}

void main() {
  vec2 p = (vUv - 0.5) * uSize;
  float rad = uRadius * min(uSize.x, uSize.y);
  vec2 q = abs(p) - (uSize * 0.5 - rad);
  float sd = length(max(q, 0.0)) + min(max(q.x, q.y), 0.0) - rad;
  float alpha = 1.0 - smoothstep(-0.02, 0.0, sd);
  float aspect = uSize.x / uSize.y; float fa = 1.7778;
  vec2 uv = vUv;
  if (aspect < fa) uv.x = (vUv.x - 0.5) * aspect / fa + 0.5; else uv.y = (vUv.y - 0.5) * fa / aspect + 0.5;
  vec3 col = sceneCol(uv);
  if (uSplitOn > 0.001) {
    vec2 grid = vec2(96.0, 54.0);
    vec3 lo = sceneCol((floor(uv * grid) + 0.5) / grid);
    lo = mix(lo, vec3(dot(lo, vec3(0.299, 0.587, 0.114))), 0.25) * 0.9;
    vec3 hi = clamp((col * 1.05 - 0.5) * 1.08 + 0.5, 0.0, 1.0);
    vec3 cmp = mix(lo, hi, step(uSplit, vUv.x));
    float dl = abs(p.x - (uSplit - 0.5) * uSize.x);
    cmp = mix(cmp, uLime, 1.0 - smoothstep(0.018, 0.034, dl));
    col = mix(col, cmp, uSplitOn);
  }
  col = mix(col, uSurface, uDim);
  float bezel = smoothstep(-0.07, -0.02, sd);
  col = mix(col, uInk, bezel * 0.35 * uBezel);
  gl_FragColor = vec4(col, alpha * uOpacity);
}
`;
