import { aabb } from "pex-geom";
import { avec4, mat2x3, mat3, mat4, quat, vec3, vec4 } from "pex-math";

import type { AABB } from "pex-geom";
import type { Mat3, Mat4, Vec3 } from "pex-math";
import type { GpuContext } from "pex-gpu";
import type { Viewport } from "./types.js";
import type { ShaderHooks } from "./shaders/wgsl.js";
import type { SkyboxComponentOptions } from "./components/skybox.js";

// pex-math vectors and matrices are `number[]` of a known length, which
// `noUncheckedIndexedAccess` cannot see — indexing one otherwise yields
// `number | undefined` at every component.
/** @internal */
export type Vec3Elements = [number, number, number];
/** @internal */
export type Vec4Elements = [number, number, number, number];
/** @internal */
export type Mat4Elements = [
  ...Vec4Elements,
  ...Vec4Elements,
  ...Vec4Elements,
  ...Vec4Elements,
];

const NAMESPACE = "pex-renderer";

const TEMP_VEC3 = vec3.create();
const TEMP_VEC4 = vec4.create();
const TEMP_QUAT = quat.create();
const TEMP_MAT4 = mat4.create();
const TEMP_MAT3 = mat3.create();
const TEMP_AABB = aabb.create();
const TEMP_MAT2X3 = mat2x3.create();
const Y_UP = Object.freeze([0, 1, 0]);
const TEMP_BOUNDS_POINTS = Array.from({ length: 8 }, () => vec3.create());
// Six planes of (nx, ny, nz, d). Callers that keep a frustum around own their
// own array; this is for one-shot tests.
const TEMP_FRUSTUM = new Float32Array(24);

// Stand-in far plane for an unbounded frustum (a light with no `range`, a
// camera with an infinite `far`): it just has to not clip.
const FAR_ENOUGH = 1e6;

// prettier-ignore
const quad = {
  positions:  Float32Array.of(
    -1, -1,
    1, -1,
    1, 1,
    -1, 1,
  ),
  uvs: Uint16Array.of(
    0, 0,
    1, 0,
    1, 1,
    0, 1
  ),
  cells: Uint16Array.of(
    0, 1, 2,
    2, 3, 0
  ),
};

// prettier-ignore
const fullscreenTriangle = {
  positions: Float32Array.of(
    -1, -1,
    3, -1,
    -1, 3,
  ),
};

const CUBEMAP_PROJECTION_MATRIX = Object.freeze(
  mat4.perspectiveZO(mat4.create(), Math.PI / 2, 1, 0.1, 100),
);

// prettier-ignore
const CUBEMAP_SIDES = [
  { eye: [0, 0, 0], target: [1, 0, 0], up: [0, -1, 0], color: [1, 0, 0, 1], projectionMatrix: CUBEMAP_PROJECTION_MATRIX },
  { eye: [0, 0, 0], target: [-1, 0, 0], up: [0, -1, 0], color: [0.5, 0, 0, 1], projectionMatrix: CUBEMAP_PROJECTION_MATRIX },
  { eye: [0, 0, 0], target: [0, 1, 0], up: [0, 0, 1], color: [0, 1, 0, 1], projectionMatrix: CUBEMAP_PROJECTION_MATRIX },
  { eye: [0, 0, 0], target: [0, -1, 0], up: [0, 0, -1], color: [0, 0.5, 0, 1], projectionMatrix: CUBEMAP_PROJECTION_MATRIX },
  { eye: [0, 0, 0], target: [0, 0, 1], up: [0, -1, 0], color: [0, 0, 1, 1], projectionMatrix: CUBEMAP_PROJECTION_MATRIX },
  { eye: [0, 0, 0], target: [0, 0, -1], up: [0, -1, 0], color: [0, 0, 0.5, 1], projectionMatrix: CUBEMAP_PROJECTION_MATRIX },
];

// View + projection for rendering into cube face `face` from `position`. `face`
// is 0..5 in CUBEMAP_SIDES order (+X, -X, +Y, -Y, +Z, -Z), matching WebGPU cube
// array-layer order.
//
// The projection Y is flipped: WebGPU's top-left texture origin is opposite the
// depth-cube sampler's top-down t axis, and a cube is addressed by direction so
// it can't be corrected at sample time the way a 2D map is (v = 0.5 - ndc.y*0.5).
// This is a pure t flip — s stays correct, unlike negating the view up vectors.
// It reverses winding, so cube passes must disable culling.
//
// WebGPU has no negative-viewport equivalent (unlike Vulkan), so this lives here
// rather than in the GPU wrapper. Shared by all render-to-cube paths.
const getCubeFaceCamera = (
  face: number,
  position: Vec3,
  near: number,
  far: number,
  viewMatrix: Mat4 = mat4.create(),
  projectionMatrix: Mat4 = mat4.create(),
) => {
  const { target, up } = CUBEMAP_SIDES[face]!;

  mat4.lookAt(
    viewMatrix,
    position,
    vec3.add(vec3.set(TEMP_VEC3, target), position),
    up,
  );

  mat4.perspectiveZO(projectionMatrix, Math.PI / 2, 1, near, far);
  projectionMatrix[5]! *= -1;

  return { viewMatrix, projectionMatrix };
};

const getDefaultViewport = (ctx: GpuContext): Viewport => [
  0,
  0,
  ctx.width,
  ctx.height,
];

const getFileExtension = (path?: string) => {
  return (path?.match(/[^\\/]\.([^.\\/]+)$/) || [null]).pop();
};

const getDirname = (path: string) => {
  let code = path.codePointAt(0);
  const hasRoot = code === 47;
  let end = -1;
  let matchedSlash = true;
  for (let i = path.length - 1; i >= 1; --i) {
    code = path.codePointAt(i);
    if (code === 47) {
      if (!matchedSlash) {
        end = i;
        break;
      }
    } else {
      // We saw the first non-path separator
      matchedSlash = false;
    }
  }

  if (end === -1) return hasRoot ? "/" : ".";
  return hasRoot && end === 1 ? "//" : path.slice(0, end);
};

const isObject = (obj: unknown) =>
  Object.prototype.toString.call(obj) === "[object Object]";

/** Maps each value of a plain object through `fn`, keeping the same keys. */
const mapValues = <T, R>(
  obj: Record<string, T>,
  fn: (value: T, key: string, index: number) => R,
): Record<string, R> =>
  Object.fromEntries(
    Object.entries(obj).map(([key, value], i): [string, R] => [
      key,
      fn(value, key, i),
    ]),
  );

/** Maps each key of a plain object through `fn`, keeping the same values. */
const mapKeys = <T>(
  obj: Record<string, T>,
  fn: (key: string, value: T, index: number) => string,
): Record<string, T> =>
  Object.fromEntries(
    Object.entries(obj).map(([key, value], i): [string, T] => [
      fn(key, value, i),
      value,
    ]),
  );

// Environment maps (equirect skybox, prefiltered specular cubemap, SH
// coefficients) are baked in the probe/skybox entity's unrotated local
// space, so sampling them with a world-space direction after the entity is
// rotated by R needs the inverse: R⁻¹ = Rᵀ for a pure rotation matrix. Shared
// by systems/reflection-probe.ts (IBL) and systems/renderer/skybox.ts
// (background) so both read the same entity transform the same way.
const getEnvironmentRotation = (out: Mat3, modelMatrix: Mat4 | undefined) =>
  modelMatrix ? mat3.transpose(mat3.fromMat4(out, modelMatrix)) : undefined;

// A user envMap hides the analytic sky rather than replacing it, so it wins
// while it is set and the baked sky stays behind it. Shared by the skybox
// system (bake target), the render pipeline (read edge) and the skybox
// renderer (what it draws) so all three agree on which map is in use.
const getSkyboxEnvMap = (skybox: SkyboxComponentOptions) =>
  skybox.envMap || skybox._skyTexture;

/**
 * Gribb/Hartmann plane extraction from a view-projection, normalized so plane
 * distances are metric. Order: -x, +x, +y, -y, then the depth planes: far, near
 * for a conventional projection (shadow maps), near, far for a reversed-Z one
 * (cameras).
 */
const computeFrustumPlanes = (
  out: Float32Array,
  projectionMatrix: Mat4,
  viewMatrix: Mat4,
) => {
  mat4.set(TEMP_MAT4, projectionMatrix);
  mat4.mult(TEMP_MAT4, viewMatrix);
  const m = TEMP_MAT4 as Mat4Elements;

  // WebGPU clips 0 <= z <= w (as D3D does), not -w <= z, so the z >= 0 plane is
  // the third row alone rather than w + z. Every projection here is zero-to-one.
  // Which of the two depth planes is near depends on the convention; culling
  // tests all six alike, so nothing downstream needs to know. Gribb/Hartmann
  // 2001, §2.
  // prettier-ignore
  {
    avec4.set4(out, 0, m[3] - m[0], m[7] - m[4], m[11] - m[8], m[15] - m[12])
    avec4.set4(out, 1, m[3] + m[0], m[7] + m[4], m[11] + m[8], m[15] + m[12])
    avec4.set4(out, 2, m[3] + m[1], m[7] + m[5], m[11] + m[9], m[15] + m[13])
    avec4.set4(out, 3, m[3] - m[1], m[7] - m[5], m[11] - m[9], m[15] - m[13])
    avec4.set4(out, 4, m[3] - m[2], m[7] - m[6], m[11] - m[10], m[15] - m[14])
    avec4.set4(out, 5, m[2], m[6], m[10], m[14])
  }

  for (let i = 0; i < 6; i++) {
    TEMP_VEC3[0] = out[i * 4]!;
    TEMP_VEC3[1] = out[i * 4 + 1]!;
    TEMP_VEC3[2] = out[i * 4 + 2]!;
    const length = vec3.length(TEMP_VEC3);
    // An infinite far plane comes out as (0, 0, 0, near), at index 4 or 5 by
    // convention: no normal to normalize, and every point in front of it.
    if (length > 0) avec4.scale(out, i, 1 / length);
  }
  return out;
};

/** Conservative AABB test against a frustum: false only if fully outside. */
const isAABBInFrustum = (worldBounds: AABB, frustum: Float32Array) => {
  const v = TEMP_VEC4 as Vec4Elements;
  const [min, max] = worldBounds as [Vec3Elements, Vec3Elements];
  for (let i = 0; i < 6; i++) {
    avec4.set(TEMP_VEC4 as unknown as Float32Array, 0, frustum, i);
    // Positive vertex: the corner furthest along the plane normal.
    TEMP_VEC3[0] = v[0] >= 0 ? max[0] : min[0];
    TEMP_VEC3[1] = v[1] >= 0 ? max[1] : min[1];
    TEMP_VEC3[2] = v[2] >= 0 ? max[2] : min[2];
    if (vec3.dot(TEMP_VEC4, TEMP_VEC3) + v[3] < 0) return false;
  }
  return true;
};

// Photometric conversions between the units lights are authored in and the
// units the shaders integrate. The shaders take what the rendering equation
// needs — `intensity * attenuation` is the illuminance reaching the surface —
// so punctual lights arrive as luminous intensity (cd) and area lights as the
// luminance (cd/m²) of their emitting surface. systems/light.ts applies these
// once per frame; nothing downstream sees lumens.
const FOUR_PI = 4 * Math.PI;
const TWO_PI = 2 * Math.PI;

/** Luminous power (lm) of an isotropic point source to luminous intensity (cd). */
const pointPowerToIntensity = (luminousPower: number): number =>
  luminousPower / FOUR_PI;

/** Luminous intensity (cd) of an isotropic point source to luminous power (lm). */
const pointIntensityToPower = (luminousIntensity: number): number =>
  luminousIntensity * FOUR_PI;

/**
 * Luminous power (lm) of a spot light to its axial luminous intensity (cd).
 *
 * `focused` couples the beam to the cone: the same power concentrated into a
 * narrower cone burns brighter, which is what a real fixture does and what
 * `KHR_lights_punctual` describes. Left off, power spreads over a hemisphere (Φ
 * = πI) and narrowing the cone only makes the pool smaller.
 *
 * `angle` is the outer cone half-angle, in radians.
 */
const spotPowerToIntensity = (
  luminousPower: number,
  angle: number,
  focused?: boolean,
): number =>
  luminousPower / (focused ? TWO_PI * (1 - Math.cos(angle)) : Math.PI);

/** Axial luminous intensity (cd) of a spot light to luminous power (lm). */
const spotIntensityToPower = (
  luminousIntensity: number,
  angle: number,
  focused?: boolean,
): number =>
  focused
    ? luminousIntensity * TWO_PI * (1 - Math.cos(angle))
    : luminousIntensity * Math.PI;

/**
 * Luminous power (lm) of a Lambertian emitter to its luminance (cd/m²), the
 * unit the linearly transformed cosines integrate against.
 *
 * `width` and `height` are the light's world-space extent — the model matrix's
 * x and y axes — so a disk is the ellipse they bound. A double-sided emitter
 * spreads the same power over both faces.
 */
const areaPowerToLuminance = (
  luminousPower: number,
  width: number,
  height: number,
  disk?: boolean,
  doubleSided?: boolean,
): number => {
  const area = disk ? (Math.PI * width * height) / 4 : width * height;
  const faceCount = doubleSided ? 2 : 1;
  return area > 0 ? luminousPower / (Math.PI * area * faceCount) : 0;
};

/**
 * Code point order, so a cache key built from sorted strings is the same
 * everywhere: the default sort is locale-dependent.
 */
const compareStrings = (a: string, b: string) => Number(a > b) - Number(a < b);

/**
 * Stable cache key for a set of shader defines — the feature set a shader
 * variant was generated from.
 *
 * Sorted because a Set iterates in insertion order: the same features gathered
 * in a different order must land on the same variant, or the cache grows a
 * duplicate entry and the shader is compiled twice. "|" separates because it
 * cannot appear in a define name.
 */
const definesKey = (defines: Iterable<string>) =>
  [...defines].toSorted(compareStrings).join("|");

// FNV-1a, base36. Short enough to sit in a pipeline cache key and cheap enough
// to run over a whole shader hook body.
const hashString = (value: string) => {
  let hash = 0x81_1c_9d_c5;
  for (let i = 0; i < value.length; i++) {
    hash ^= value.codePointAt(i)!;
    hash = Math.imul(hash, 0x01_00_01_93);
  }
  return (hash >>> 0).toString(36);
};

const HOOKS_KEYS = new WeakMap<object, string>();

/**
 * A material's hooks as a pipeline cache key: derived from the WGSL they
 * generate, so two materials sharing hook source share one compiled pipeline,
 * and a changed hook is a new variant rather than a stale one. Memoised per
 * hooks object — a draw pays a WeakMap lookup, not a hash of the source.
 *
 * `hooks.uniforms` is a function and drops out of the serialization, which is
 * what makes per-frame values free: only what reaches the shader text keys it.
 */
const hooksKey = (hooks?: ShaderHooks) => {
  if (!hooks) return "";
  let key = HOOKS_KEYS.get(hooks);
  if (key === undefined) {
    key = hashString(JSON.stringify(hooks));
    HOOKS_KEYS.set(hooks, key);
  }
  return key;
};

export {
  NAMESPACE,
  compareStrings,
  definesKey,
  hooksKey,
  TEMP_VEC3,
  TEMP_VEC4,
  TEMP_QUAT,
  TEMP_MAT4,
  TEMP_MAT3,
  TEMP_AABB,
  TEMP_MAT2X3,
  Y_UP,
  TEMP_BOUNDS_POINTS,
  TEMP_FRUSTUM,
  FAR_ENOUGH,
  computeFrustumPlanes,
  isAABBInFrustum,
  quad,
  fullscreenTriangle,
  CUBEMAP_PROJECTION_MATRIX,
  CUBEMAP_SIDES,
  getCubeFaceCamera,
  getDefaultViewport,
  getFileExtension,
  getDirname,
  isObject,
  mapValues,
  mapKeys,
  getEnvironmentRotation,
  getSkyboxEnvMap,
  pointPowerToIntensity,
  pointIntensityToPower,
  spotPowerToIntensity,
  spotIntensityToPower,
  areaPowerToLuminance,
};
