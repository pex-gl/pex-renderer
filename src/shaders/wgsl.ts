import { mapValues } from "../utils.js";

import type { FeatureField } from "../systems/renderer/base.js";

/**
 * WGSL injected at fixed points of a pipeline shader, plus the declarations
 * that cannot be written as free text: a vertex attribute needs an `@location`
 * inside the generated `VertexInput`, an inter-stage variable a member of the
 * shared `VertexOutput`, and a uniform a `@group`/`@binding` the generator
 * alone can allocate without colliding.
 *
 * Vertex hooks read the geometry through `attributes.<name>` (`normal`,
 * `tangent`, `texCoord0`, `texCoord1`, `vertexColor`, `offset`, `scale`,
 * `rotation`, `color`), which holds a value with no effect when the geometry
 * has no such attribute. Every define is a `bool` override, so a hook can
 * branch on `USE_INSTANCED_OFFSET` and the like in any variant.
 */
export interface ShaderHooks {
  /**
   * Extra vertex attributes, name to WGSL type. Located after the pass' own
   * attributes and read as `input.<name>`; the value comes from
   * `geometry.attributes.<name>`, which pex-gpu resolves by that name.
   */
  attributes?: Record<string, string>;
  /**
   * Extra inter-stage variables, name to WGSL type. Written as `output.<name>`
   * in a vertex hook and read as `input.<name>` in a fragment one. They count
   * against `maxInterStageShaderVariables` alongside the pass' own.
   */
  interStage?: Record<string, string>;
  /**
   * Extra bindings in the material bind group, name to WGSL type. A `texture_*`
   * type becomes a texture plus its sampler, named `<name>` and
   * `<name>Sampler`; everything else becomes a field of the `uHooks` uniform
   * block, read as `uHooks.<name>`.
   */
  bindings?: Record<string, string>;
  vertDeclarationsEnd?: string;
  vertBeforeTransform?: string;
  vertEnd?: string;
  fragDeclarationsEnd?: string;
  fragBeforeTextures?: string;
  fragBeforeLighting?: string;
  fragAfterLighting?: string;
  fragEnd?: string;
}

/**
 * Which optional MRT fragment outputs a pipeline shader should emit, beyond
 * color.
 *
 * Only presence is read. The render pipeline passes the pass's attachment
 * handles as the values rather than booleans, so nothing may depend on the
 * value's type.
 */
export interface FragmentOutputs {
  normal?: unknown;
  emissive?: unknown;
  /** Screen-space motion vectors, for temporal reprojection and motion blur. */
  velocity?: unknown;
  /** Per-pixel mask marking surfaces a temporal filter should not trust. */
  responsive?: unknown;
  /** Outputs added from outside the engine, which key their own variants. */
  [name: string]: unknown;
}

/** Options accepted by the pipeline WGSL generators in src/shaders. */
export interface PipelineShaderOptions {
  hooks?: ShaderHooks | undefined;
  /** Optional MRT fragment outputs (normal, emissive, velocity) to emit. */
  outputs?: FragmentOutputs | undefined;
  /** Size of the skinning joint matrix array. */
  maxJoints?: number | undefined;
  /** Per-texture texture coordinate set index (0 or 1), e.g. { baseColor: 1 }. */
  texCoords?: Record<string, number> | undefined;
  /**
   * Distinct shadow map sizes in use, each one array texture binding. The only
   * thing about a scene's lights the generated WGSL depends on — how many
   * lights of which type it holds is uniform data (see shaders/light.ts).
   */
  shadow2DBuckets?: number | undefined;
  shadowCubeBuckets?: number | undefined;
  /**
   * WGSL expression written over the shaded colour instead of it, for
   * inspecting one term of the surface: a `PBRData` member (`"data.roughness"`)
   * or anything else in scope at the end of the fragment stage
   * (`"input.normalView"`). Standard renderer only.
   */
  debugRender?: string | undefined;
}

// Binding primitives

/**
 * A material texture's `@group(2)` uniform binding slot (texture + sampler).
 *
 * @internal
 */
export interface MaterialTextureBinding {
  texture: number;
  sampler: number;
}

/**
 * Sequential `@binding` counter for a single bind group.
 *
 * @internal
 */
export interface BindingAllocator {
  next: () => number;
  nextTextureSampler: () => MaterialTextureBinding;
}

/**
 * Curries a pipeline shader's `options.texCoords` (per-texture-slot texCoord
 * set) into a `tc(key)` lookup, defaulting to set 0 when a slot isn't assigned
 * — shared so every generator's texCoord-set expressions read the same options
 * shape the same way.
 *
 * @internal
 */
export function getTexCoordGetter(
  texCoords: Record<string, number>,
): (key: string) => number {
  return (key) => texCoords[key] ?? 0;
}

/**
 * Turns a whole `DEFINE`-style map (e.g. `shaders/standard.ts`'s
 * `MATERIAL_DEFINE`/`VERTEX_DEFINE`) into a flags object of the same shape, one
 * `defines.has(...)` check per key — the read-side counterpart to
 * `getFeatureFlags`'s write-side walk, replacing one hand-written `const useX =
 * defines.has(DEFINE.x)` per define with a single call.
 *
 * @internal
 */
export function getDefineFlags<T extends Record<string, string>>(
  defineMap: T,
  defines: Set<string>,
): { [K in keyof T]: boolean } {
  return mapValues(defineMap, (value) => defines.has(value)) as {
    [K in keyof T]: boolean;
  };
}

/**
 * Declares every define of `defineMaps` as a `bool` override, so WGSL (hooks
 * included) can branch on any of them whether or not the variant sets it.
 * `runtime` defines are declared `false`: their value comes per draw through
 * the pipeline's constants.
 *
 * @internal
 */
export function defineOverrides(
  defineMaps: readonly Record<string, string>[],
  defines: Set<string>,
  runtime: Set<string> = new Set(),
): string {
  // Baked as literals, never passed as constants: the value is already part of
  // the variant, and WebKit rejects a constant for an override the entry point
  // doesn't reference.
  return [...new Set(defineMaps.flatMap((map) => Object.values(map)))]
    .map(
      (name) =>
        `override ${name}: bool = ${!runtime.has(name) && defines.has(name)};`,
    )
    .join("\n");
}

/**
 * Curries a bind group's binding counter into a closure (not a class — matches
 * the getTexCoordGetter/getDefineFlags factory idiom and keeps the module
 * tree-shakeable). Material groups reserve binding 0 for the uMaterial struct,
 * so start at 1; the light group has no reserved slot, so start at 0.
 *
 * @internal
 */
export function createBindingAllocator(start = 0): BindingAllocator {
  let next = start;
  return {
    next: () => next++,
    nextTextureSampler: () => ({ texture: next++, sampler: next++ }),
  };
}

/**
 * A single `@group`/`@binding` `var` declaration line — the primitive every
 * other binding declaration here is built from. `addressSpace` (e.g.
 * `"uniform"`) is omitted for handle types (textures/samplers), which take none
 * in WGSL.
 *
 * @internal
 */
export function bindingDeclaration(
  group: number,
  binding: number,
  name: string,
  type: string,
  addressSpace = "",
): string {
  const qualifier = addressSpace ? `<${addressSpace}>` : "";
  return `@group(${group}) @binding(${binding}) var${qualifier} ${name}: ${type};`;
}

// Uniform naming conventions. These are the single source shared by both the
// decl side (textureSamplerDeclaration / textureMatrixField here) and the
// runtime uniform-write side (getFeatureFlags in systems/renderer/base.ts, and
// the light writes in systems/renderer/standard.ts), so a shader can never
// declare a name the renderer writes under a different one.

/**
 * Property/feature key → its `u`-prefixed uniform var name:
 * `"baseColorTexture"` → `"uBaseColorTexture"`, `"directionalShadowMap0"` →
 * `"uDirectionalShadowMap0"`. The `u`+capitalize convention for every uniform
 * (textures, light arrays, shadow maps) lives here.
 *
 * @internal
 */
export function uniformName(key: string): string {
  return `u${key[0]!.toUpperCase()}${key.slice(1)}`;
}

/**
 * Texture/shadow-map var name → its paired sampler var name:
 * `"uBaseColorTexture"` → `"uBaseColorTextureSampler"`.
 *
 * @internal
 */
export function samplerName(varName: string): string {
  return `${varName}Sampler`;
}

/**
 * Material-feature key → its KHR_texture_transform matrix name:
 * `"baseColorTexture"` → `"baseColorTextureMatrix"`.
 *
 * @internal
 */
export function textureMatrixName(key: string): string {
  return `${key}Matrix`;
}

// Declaration builders

/**
 * One texture+sampler binding-pair declaration, or "" when the pair is unused.
 * Shared by material textures (non-comparison sampler) and shadow maps (depth
 * texture + comparison sampler) — they differ only by group, texture kind and
 * sampler kind.
 *
 * @internal
 */
export function textureSamplerDeclaration(
  group: number,
  binding: MaterialTextureBinding | null,
  varName: string,
  kind = "texture_2d<f32>",
  samplerKind = "sampler",
): string {
  return binding
    ? `${bindingDeclaration(group, binding.texture, varName, kind)}\n${bindingDeclaration(group, binding.sampler, samplerName(varName), samplerKind)}`
    : "";
}

/**
 * KHR_texture_transform struct field for a texture, or "" when absent. `key` is
 * the full material-feature key (e.g. `"baseColorTexture"`), emitting
 * `baseColorTextureMatrix: mat3x3f,`.
 *
 * @internal
 */
export function textureMatrixField(
  key: string,
  binding: MaterialTextureBinding | null,
): string {
  return binding ? `${textureMatrixName(key)}: mat3x3f,` : "";
}

// Uniform struct builders

/**
 * Options for {@link frameStruct}.
 *
 * @internal
 */
export interface FrameStructOptions {
  /**
   * Extra trailing struct members, appended verbatim (e.g. depth-pass's `"far:
   * f32,"` for omni shadows).
   */
  extraFields?: string;
}

/**
 * The `@group(0)` per-frame uniform block, shared by every pass.
 *
 * @internal
 */
export function frameStruct({
  extraFields = "",
}: FrameStructOptions = {}): string {
  return `struct Frame {
  projectionMatrix: mat4x4f,
  viewMatrix: mat4x4f,
  inverseViewMatrix: mat4x4f,
  cameraPosition: vec3f,
  viewportSize: vec2f,
  // Scene luminance to sensor-referred scale. Applied by every pass that writes
  // scene colour, before the store, so the half-float target holds an exposed
  // image and every threshold downstream is a number about that image.
  exposure: f32,
  // Sub-pixel NDC offset for temporal antialiasing, zero without it. Applied
  // after projection rather than baked into projectionMatrix, so everything
  // reconstructing view position from that matrix — ambient occlusion,
  // transmission, depth of field — keeps reading an unjittered one.
  jitter: vec2f,
  // Last frame's projectionMatrix * viewMatrix, unjittered. Only a pass writing
  // motion vectors reads it; it costs one matrix in a block that already
  // carries three, which is cheaper than a second variant of every shader.
  previousViewProjectionMatrix: mat4x4f,
  ${extraFields}
}
${bindingDeclaration(0, 0, "uFrame", "Frame", "uniform")}`;
}

/**
 * The jitter offset, applied to a clip-space position after projection.
 *
 * Multiplied by `w` because the perspective divide has not happened yet: the
 * offset has to survive it as a constant NDC displacement. Emitted at the end
 * of every rasterizing vertex stage — and nowhere in a shadow pass, whose
 * camera is the light and whose result is sampled, not resolved.
 *
 * @internal
 */
export const vertexJitter = (position = "output.position"): string =>
  `${position} += vec4f(uFrame.jitter * ${position}.w, 0.0, 0.0);`;

/**
 * Inter-stage variables a pass writing motion vectors carries.
 *
 * Both clip positions rather than the screen-space offset itself: the offset is
 * not linear under perspective, so interpolating it would bend every motion
 * vector towards the triangle's interior. The divide belongs per fragment.
 *
 * Both are unjittered. The jitter says where geometry was rasterized, not where
 * a surface went, and leaving it in would report the sampling pattern as
 * motion.
 *
 * @internal
 */
export const VELOCITY_MEMBERS: readonly ShaderStructMember[] = [
  { name: "positionClip", type: "vec4f" },
  { name: "previousPositionClip", type: "vec4f" },
];

/**
 * Options for {@link vertexVelocity}.
 *
 * @internal
 */
export interface VertexVelocityOptions {
  /** Expression for this frame's unjittered clip position. */
  clip?: string;
  /**
   * Expression for the previous frame's world position. Defaults to the current
   * local position through `previousModelMatrix`, which covers rigid motion — a
   * skinned or morphed surface has no previous local position to offer yet, and
   * passes its current world position to report camera motion alone.
   */
  previousWorld?: string;
}

/**
 * Vertex-stage half of the motion vector: both clip positions, unjittered.
 *
 * @internal
 */
export const vertexVelocity = ({
  clip = "positionOut",
  previousWorld = "uModel.previousModelMatrix * position",
}: VertexVelocityOptions = {}): string =>
  `output.positionClip = ${clip};
  output.previousPositionClip = uFrame.previousViewProjectionMatrix * (${previousWorld});`;

/**
 * Where this vertex was last frame, in world space — the other half of what a
 * motion vector is made of.
 *
 * Emitted after `vertexTransform`, which is what makes the two branches differ:
 * the plain path finds `position` already carrying this frame's instancing,
 * which is last frame's too while instance attributes are static, so the
 * previous model matrix is all it needs. The skin path finds `position`
 * untouched — `vertexTransform` instances the skinned world position, not the
 * local one — so it composes the same chain itself from last frame's joints.
 *
 * @internal
 */
export function vertexPreviousWorld({
  useSkin = false,
  instancedScale = false,
  instancedRotation = false,
  instancedOffset = false,
  previousPosition = false,
  previousInstancedScale = false,
  previousInstancedRotation = false,
  previousInstancedOffset = false,
  displacement = false,
}: VertexTransformFlags &
  VertexInputFlags & {
    displacement?: boolean;
  }): string {
  // Last frame's values where the geometry system kept them, this frame's
  // where it did not — an attribute it never saw change holds the same data for
  // both frames, so reading the current one is not an approximation.
  const previousInstancing = {
    instancedScale,
    instancedRotation,
    instancedOffset,
  };
  const attribute = {
    scale: previousInstancedScale ? "input.previousScale" : "input.scale",
    rotation: previousInstancedRotation
      ? "input.previousRotation"
      : "input.rotation",
    offset: previousInstancedOffset ? "input.previousOffset" : "input.offset",
  };
  // No previous normal: reuse this frame's offset.
  const previousDisplacement = displacement ? " + displacement" : "";
  const local = previousPosition
    ? `vec4f(input.previousPosition${previousDisplacement}, 1.0)`
    : "position";

  if (!useSkin) {
    // The plain path instances the local position before the model matrix, so
    // it has to redo that chain whenever either half has a previous value.
    const deforming =
      previousPosition ||
      previousInstancedScale ||
      previousInstancedRotation ||
      previousInstancedOffset;
    if (!deforming) {
      return "var previousPositionWorld = uModel.previousModelMatrix * position;";
    }

    return [
      `var previousLocalPosition = ${local};`,
      ...instancedOps("previousLocalPosition", previousInstancing, {
        rotationMat: "previousRotationMat",
        attribute,
      }),
      "var previousPositionWorld = uModel.previousModelMatrix * previousLocalPosition;",
    ].join("\n  ");
  }

  return [
    skinMatrix("previousSkinMat", "uPreviousJointMatrices"),
    `var previousPositionWorld = previousSkinMat * ${local};`,
    ...instancedOps("previousPositionWorld", previousInstancing, {
      rotationMat: "previousRotationMat",
      attribute,
    }),
  ].join("\n  ");
}

/**
 * Fragment-stage half: where this surface was last frame, minus where it is
 * now, in texture coordinates.
 *
 * `previous - current` so a reader adds it to its own coordinate to find the
 * history, and scaled by (0.5, -0.5) because NDC spans [-1, 1] with Y up where
 * texture coordinates span [0, 1] with V down.
 *
 * @internal
 */
export const FRAGMENT_VELOCITY = `output.velocity =
    (input.previousPositionClip.xy / input.previousPositionClip.w -
      input.positionClip.xy / input.positionClip.w) * vec2f(0.5, -0.5);`;

/**
 * Options for {@link modelStruct}.
 *
 * @internal
 */
export interface ModelStructOptions {
  /**
   * Declare `previousModelMatrix`, for a pass writing motion vectors. Gated
   * rather than always present because this block is written per entity.
   */
  previousModelMatrix?: boolean;
  /** Declare the skin joint-matrix array (binding 1). */
  skin?: boolean;
  /**
   * Declare last frame's joint-matrix array (binding 2), for a skinned pass
   * writing motion vectors. Doubles what a skinned entity uploads, so it is
   * gated separately from `skin`.
   */
  previousSkin?: boolean;
  /** Skin joint-matrix array length. */
  maxJoints?: number;
}

/**
 * The `@group(3)` per-model uniform block plus its optional current (binding 1)
 * and previous (binding 2) skin joint-matrix decls — the same layout in every
 * pass.
 *
 * @internal
 */
export function modelStruct({
  previousModelMatrix = false,
  skin = false,
  previousSkin = false,
  maxJoints = 256,
}: ModelStructOptions = {}): string {
  const jointMatricesType = `array<mat4x4f, ${maxJoints}>`;
  return `struct Model {
  modelMatrix: mat4x4f,
  normalMatrix: mat3x3f,
  ${previousModelMatrix ? "previousModelMatrix: mat4x4f," : ""}
}
${bindingDeclaration(3, 0, "uModel", "Model", "uniform")}
${skin ? bindingDeclaration(3, 1, "uJointMatrices", jointMatricesType, "uniform") : ""}
${skin && previousSkin ? bindingDeclaration(3, 2, "uPreviousJointMatrices", jointMatricesType, "uniform") : ""}`;
}

// Vertex stage: input struct and the transform body it feeds.

/**
 * Geometry/instancing attributes gated into a pass's `VertexInput`.
 *
 * @internal
 */
export interface VertexInputFlags {
  normal?: boolean;
  tangent?: boolean;
  texCoord0?: boolean;
  texCoord1?: boolean;
  vertexColor?: boolean;
  instancedOffset?: boolean;
  instancedScale?: boolean;
  instancedRotation?: boolean;
  instancedColor?: boolean;
  skin?: boolean;
  // Last frame's values, present only once the geometry system has seen the
  // attribute change — a surface that never deforms has none.
  previousPosition?: boolean;
  previousInstancedOffset?: boolean;
  previousInstancedScale?: boolean;
  previousInstancedRotation?: boolean;
}

/**
 * A WGSL IO struct member: field name and type.
 *
 * @internal
 */
export interface ShaderStructMember {
  name: string;
  type: string;
}
/**
 * A member, or a falsy placeholder for one left out of this variant.
 *
 * @internal
 */
export type OptionalStructMember =
  ShaderStructMember | false | null | undefined;

/**
 * Emits struct members with sequential `@location` indices, skipping falsy
 * entries so optional members gate inline with `cond && { … }`. Locations are
 * assigned in list order with no gaps, so members are added or removed without
 * hand-numbering. `start` offsets the first index (past a fixed leading
 * member). The numbers are only ever matched back by name — vertex inputs via
 * reflection (pex-gpu `vertex-layout.ts`), inter-stage variables by the shared
 * vertex/fragment struct — so their order and uniqueness matter, not their
 * values.
 *
 * @internal
 */
export function locationMembers(
  members: readonly OptionalStructMember[],
  start = 0,
): string {
  return members
    .filter((member): member is ShaderStructMember => Boolean(member))
    .map(
      ({ name, type }, index) =>
        `@location(${start + index}) ${name}: ${type},`,
    )
    .join("\n  ");
}

// VertexInput attributes gated by their flag, in @location order. Position is
// always present and leads (see vertexInputStruct); every other attribute is
// omitted when its flag is unset. `fallback` is the value with no effect, which
// hooks read in its place through `attributes` (see vertexAttributes).
const VERTEX_ATTRIBUTES: readonly (ShaderStructMember & {
  flag: keyof VertexInputFlags;
  fallback?: string;
})[] = [
  { flag: "normal", name: "normal", type: "vec3f", fallback: "vec3f(0.0)" },
  {
    flag: "tangent",
    name: "tangent",
    type: "vec4f",
    fallback: "vec4f(1.0, 0.0, 0.0, 1.0)",
  },
  {
    flag: "texCoord0",
    name: "texCoord0",
    type: "vec2f",
    fallback: "vec2f(0.0)",
  },
  {
    flag: "texCoord1",
    name: "texCoord1",
    type: "vec2f",
    fallback: "vec2f(0.0)",
  },
  {
    flag: "vertexColor",
    name: "vertexColor",
    type: "vec4f",
    fallback: "vec4f(1.0)",
  },
  {
    flag: "instancedOffset",
    name: "offset",
    type: "vec3f",
    fallback: "vec3f(0.0)",
  },
  {
    flag: "instancedScale",
    name: "scale",
    type: "vec3f",
    fallback: "vec3f(1.0)",
  },
  {
    flag: "instancedRotation",
    name: "rotation",
    type: "vec4f",
    fallback: "vec4f(0.0, 0.0, 0.0, 1.0)",
  },
  {
    flag: "instancedColor",
    name: "color",
    type: "vec4f",
    fallback: "vec4f(1.0)",
  },
  { flag: "skin", name: "joint", type: "vec4u" },
  { flag: "skin", name: "weight", type: "vec4f" },
  { flag: "previousPosition", name: "previousPosition", type: "vec3f" },
  { flag: "previousInstancedOffset", name: "previousOffset", type: "vec3f" },
  { flag: "previousInstancedScale", name: "previousScale", type: "vec3f" },
  {
    flag: "previousInstancedRotation",
    name: "previousRotation",
    type: "vec4f",
  },
];

const FALLBACK_ATTRIBUTES = VERTEX_ATTRIBUTES.filter(
  (attribute) => attribute.fallback,
);

/** @internal */
export function vertexInputStruct(
  flags: VertexInputFlags,
  extra: readonly ShaderStructMember[] = [],
): string {
  return `struct VertexInput {
  ${locationMembers([
    { name: "position", type: "vec3f" },
    ...VERTEX_ATTRIBUTES.map((attribute) => flags[attribute.flag] && attribute),
    ...extra,
  ])}
}

struct VertexAttributes {
  ${FALLBACK_ATTRIBUTES.map(({ name, type }) => `${name}: ${type},`).join("\n  ")}
}`;
}

/**
 * Declares `attributes`, a {@link vertexInputStruct}'s `VertexAttributes`: every
 * attribute with a fallback, read from `input` when `flags` declares it. Gives
 * vertex hooks one set of names that resolves in every variant.
 *
 * @internal
 */
export function vertexAttributes(flags: VertexInputFlags): string {
  return `let attributes = VertexAttributes(${FALLBACK_ATTRIBUTES.map(
    ({ flag, name, fallback }) => (flags[flag] ? `input.${name}` : fallback),
  ).join(", ")});`;
}

/**
 * Forwards whichever of the vertex and instanced colours `flags` declares to
 * `output.color`, multiplied when both are.
 *
 * @internal
 */
export function vertexColorAssignment({
  vertexColor,
  instancedColor,
}: VertexInputFlags): string {
  if (vertexColor && instancedColor) {
    return "output.color = input.vertexColor * input.color;";
  }
  if (instancedColor) return "output.color = input.color;";
  if (vertexColor) return "output.color = input.vertexColor;";
  return "";
}

/**
 * A vertex stage's output struct: the `@builtin(position)` clip position
 * followed by sequentially-located user members (falsy entries skipped). Every
 * pass shares this `VertexOutput` shape; the `@location`s are private to the
 * vertex/fragment pair, so they are assigned in order, not hand-numbered.
 *
 * `@invariant` is what makes a depth pre-pass safe. Two shaders computing the
 * same clip position from the same inputs are only guaranteed the same result
 * bit-for-bit if both declare it — a driver is otherwise free to contract
 * multiply-adds differently in each, and the depth-only and shading passes
 * differ in everything around the transform. Without it the second pass'
 * `less-equal` test fails on the fragments that landed a few ULPs further away,
 * which reads as hatching and dropouts across every surface.
 *
 * @internal
 */
export function vertexOutputStruct(
  members: readonly OptionalStructMember[],
): string {
  return `struct VertexOutput {
  @invariant @builtin(position) position: vec4f,
  ${locationMembers(members)}
}`;
}

// Hook declarations. The three things a `ShaderHooks` cannot write as free
// text — an attribute's @location, an inter-stage variable's place in the
// shared VertexOutput, a binding's @group/@binding — all come from here, so the
// hook author names and types them and the generator places them.

/**
 * A hook's `attributes`/`interStage`/`bindings` record as struct members.
 *
 * @internal
 */
export const hookMembers = (
  types: Record<string, string> = {},
): ShaderStructMember[] =>
  Object.entries(types).map(([name, type]) => ({ name, type }));

/** Whether a hook binding is a texture handle rather than a `uHooks` field. */
const isTextureType = (type: string) => type.startsWith("texture_");

/**
 * A hook's `bindings` as declarations in `group`, taking binding slots from
 * `alloc` after the pass' own. Scalar/vector/matrix entries share one `uHooks`
 * uniform block; a `texture_*` entry becomes a texture and sampler pair named
 * as authored.
 *
 * @internal
 */
export function hookBindingsDeclaration(
  group: number,
  alloc: BindingAllocator,
  bindings: Record<string, string> = {},
): string {
  const entries = Object.entries(bindings);
  const fields = entries.filter(([, type]) => !isTextureType(type));
  const textures = entries.filter(([, type]) => isTextureType(type));

  return [
    fields.length
      ? `struct Hooks {
  ${fields.map(([name, type]) => `${name}: ${type},`).join("\n  ")}
}
${bindingDeclaration(group, alloc.next(), "uHooks", "Hooks", "uniform")}`
      : "",
    ...textures.map(([name, type]) =>
      textureSamplerDeclaration(group, alloc.nextTextureSampler(), name, type),
    ),
  ]
    .filter(Boolean)
    .join("\n");
}

/**
 * Vertex-stage transform flags: which instancing attributes are active and
 * whether the pass needs the normal/tangent carried through the transform.
 *
 * @internal
 */
export interface VertexTransformFlags {
  useSkin?: boolean;
  instancedScale?: boolean;
  instancedRotation?: boolean;
  instancedOffset?: boolean;
  /**
   * Transform the normal into view space and write `output.normalView`. The
   * depth-only pass, which needs position alone, leaves this off.
   */
  transformNormal?: boolean;
  /**
   * Pre-transform the tangent by the skin matrix (standard's normal-mapping
   * path only; unused by both depth passes).
   */
  transformTangent?: boolean;
}

/** Weighted blend of the four influencing joints, from `array` into `name`. */
const skinMatrix = (name: string, array: string) => `let ${name} =
    input.weight.x * ${array}[input.joint.x] +
    input.weight.y * ${array}[input.joint.y] +
    input.weight.z * ${array}[input.joint.z] +
    input.weight.w * ${array}[input.joint.w];`;

const SKIN_MATRIX = skinMatrix("skinMat", "uJointMatrices");

/**
 * Per-instance scale, rotation and offset applied to `target`, in that order.
 *
 * Shared by the current and previous transforms so the two cannot drift: they
 * have to compose identically, or the difference between them reads as motion
 * that never happened.
 */
function instancedOps(
  target: string,
  {
    instancedScale = false,
    instancedRotation = false,
    instancedOffset = false,
  }: VertexTransformFlags,
  {
    rotationMat = "rotationMat",
    transformNormal = false,
    attribute = {
      scale: "input.scale",
      rotation: "input.rotation",
      offset: "input.offset",
    },
  }: {
    rotationMat?: string;
    transformNormal?: boolean;
    attribute?: { scale: string; rotation: string; offset: string };
  } = {},
): string[] {
  const normalRotation = transformNormal
    ? `\n  normal = (${rotationMat} * vec4f(normal, 0.0)).xyz;`
    : "";
  return [
    instancedScale &&
      `${target} = vec4f(${target}.xyz * ${attribute.scale}, ${target}.w);`,
    instancedRotation &&
      `let ${rotationMat} = quatToMat4(${attribute.rotation});\n  ${target} = ${rotationMat} * ${target};${normalRotation}`,
    instancedOffset &&
      `${target} = vec4f(${target}.xyz + ${attribute.offset}, ${target}.w);`,
  ].filter(Boolean) as string[];
}

/**
 * The shared vertex-stage transform: declares `positionWorld` and applies skin
 * (or model-matrix) plus instanced scale/rotation/offset, optionally carrying
 * the normal (and skinned tangent) through. Emits `output.normalView` when
 * `transformNormal` is set. Assumes `position`/`normal`/`tangent`/`output` are
 * already in scope (matching each pass's vertexMain).
 *
 * @internal
 */
export function vertexTransform({
  useSkin = false,
  instancedScale = false,
  instancedRotation = false,
  instancedOffset = false,
  transformNormal = false,
  transformTangent = false,
}: VertexTransformFlags): string {
  const instancing = { instancedScale, instancedRotation, instancedOffset };

  const branch = useSkin
    ? [
        SKIN_MATRIX,
        transformNormal && "normal = (skinMat * vec4f(normal, 0.0)).xyz;",
        "positionWorld = skinMat * position;",
        ...instancedOps("positionWorld", instancing, { transformNormal }),
        transformTangent && "tangent = skinMat * vec4f(tangent.xyz, 0.0);",
        transformNormal &&
          "output.normalView = (uFrame.viewMatrix * vec4f(normal, 0.0)).xyz;",
      ]
    : [
        ...instancedOps("position", instancing, { transformNormal }),
        "positionWorld = uModel.modelMatrix * position;",
        transformNormal && "output.normalView = uModel.normalMatrix * normal;",
      ];

  return `var positionWorld: vec4f;
  ${branch.filter(Boolean).join("\n\n  ")}`;
}

// Displacement: shared so every pass lands on the same depth.

const DISPLACEMENT_DEFINE = "USE_DISPLACEMENT_TEXTURE";

// prettier-ignore
/** @internal */
export const DISPLACEMENT_FIELDS: readonly FeatureField[] = [
  { key: "displacementTexture", define: DISPLACEMENT_DEFINE, texture: true },
  { key: "displacementScale", requires: DISPLACEMENT_DEFINE, wgslType: "f32", default: 1 },
  { key: "displacementMidlevel", requires: DISPLACEMENT_DEFINE, wgslType: "f32", default: 0.5 },
];

/** @internal */
export const DISPLACEMENT_FUNCTION = /* wgsl */ `fn getDisplacement(texCoord: vec2f) -> f32 {
  let uv = (uMaterial.displacementTextureMatrix * vec3f(texCoord, 1.0)).xy;
  // No derivatives in the vertex stage.
  let height = textureSampleLevel(uDisplacementTexture, uDisplacementTextureSampler, uv, 0.0).x;
  return (height - uMaterial.displacementMidlevel) * uMaterial.displacementScale;
}`;

// Before skinning and instancing, so the offset follows the bind pose.
/** @internal */
export const vertexDisplacement = (texCoordSet: number): string =>
  `let displacement = normal * getDisplacement(attributes.texCoord${texCoordSet});
  position = vec4f(position.xyz + displacement, position.w);`;

// Fragment stage

/**
 * The fragment stage's `FragmentOutput` struct: the always-present color target
 * (`@location(0)`) plus whatever extra MRT members the caller passes, assigned
 * sequential locations in that order via `locationMembers` — the same scheme
 * `vertexOutputStruct` uses, and for the same reason: a shader picks its own
 * member types (a motion-vector target might be `vec2f`, not `vec4f`) so this
 * only owns the location numbering, not the shape. Called with no args it's the
 * color-only form the depth pre-pass and post-processing blits use.
 *
 * @internal
 */
export function fragmentOutputStruct(
  members: readonly OptionalStructMember[] = [],
): string {
  return `struct FragmentOutput {
  ${locationMembers([{ name: "color", type: "vec4f" }, ...members])}
}`;
}

/**
 * The scene's extra fragment outputs past `color`, in the order their
 * `@location`s are numbered.
 *
 * A location means nothing on its own — it selects the pass attachment at the
 * same index — and the two lists are built in different files: the struct here,
 * the `colorAttachments` in the render pipeline. So both order by this
 * one list rather than by whatever asked for each output. Getting it wrong
 * passes validation whenever the mismatched formats happen to be
 * component-compatible, and then writes each buffer's contents into the next
 * one along.
 *
 * @internal
 */
export const SCENE_OUTPUT_MEMBERS: readonly (ShaderStructMember & {
  name: keyof FragmentOutputs;
})[] = [
  { name: "normal", type: "vec4f" },
  { name: "emissive", type: "vec4f" },
  // Screen-space offset, so two channels wherever it appears.
  { name: "velocity", type: "vec2f" },
  { name: "responsive", type: "vec4f" },
];

/**
 * The subset of them a pass writes, still in numbering order.
 *
 * @internal
 */
export const sceneOutputMembers = (
  outputs: FragmentOutputs = {},
): ShaderStructMember[] =>
  SCENE_OUTPUT_MEMBERS.filter((member) => outputs[member.name]);

/**
 * Format shaders
 *
 * @internal
 */
export function formatShader(source: string): string {
  return source.replaceAll(/\n\s*\n/g, "\n\n");
}
