import { isGpuBuffer, isGpuTexture, hasPipelineFailed } from "pex-gpu";
import { mat2x3, mat3, mat4 } from "pex-math";

import {
  textureMatrixName,
  samplerName,
  uniformName,
} from "../../shaders/wgsl.js";
import { NAMESPACE, definesKey } from "../../utils.js";

import type {
  GpuBuffer,
  RenderPipeline,
  Uniforms,
  UniformValue,
  VertexAttribute,
} from "pex-gpu";
import type { Mat2x3, Mat3, Mat4, Vec2, Vec3 } from "pex-math";
import type {
  ModelStructOptions,
  PipelineShaderOptions,
} from "../../shaders/wgsl.js";
import type {
  RendererPassOptions,
  RendererSystem,
  RenderView,
  SystemDispose,
  SystemOptions,
  SystemUpdate,
} from "../../types.js";
import type {
  BlendMode,
  MaterialComponentOptions,
  MaterialTexture,
  TextureTransform,
} from "../../components/material.js";
import type { Entity } from "../../entity.js";
import type { SkinComponentOptions } from "../../components/skin.js";

/**
 * One packed uniform block; pex-gpu does not export `PackableValue` itself.
 *
 * @internal
 */
export type UniformBlock = Extract<UniformValue, Record<string, unknown>>;

const IDENTITY_MAT3 = mat3.create();
const IDENTITY_MAT4 = mat4.create();
// Matches wgsl.ts modelStruct's default maxJoints (uJointMatrices is a
// fixed-size WGSL binding, unlike the light arrays which size to the real count
// via defines).
const MAX_JOINTS = 256;
// Shared so the common case allocates nothing: only a camera with temporal
// antialiasing carries a jitter, and a shadow pass's light camera never does.
/** @internal */
export const NO_JITTER = [0, 0];
const TEMP_MAT2X3 = mat2x3.create();
const TEMP_MAT3_SET = new Map<string, number[]>();

function getTextureMatrix(
  out: Mat2x3,
  texture: Partial<TextureTransform>,
): number[] {
  if (!texture.offset && !texture.rotation && !texture.scale) {
    return IDENTITY_MAT3;
  }
  mat2x3.identity(TEMP_MAT2X3);
  if (texture.offset) mat2x3.translate(TEMP_MAT2X3, texture.offset);
  if (texture.rotation) mat2x3.rotate(TEMP_MAT2X3, texture.rotation);
  if (texture.scale) mat2x3.scale(TEMP_MAT2X3, texture.scale);
  return mat3.fromMat2x3(out, TEMP_MAT2X3);
}

/**
 * Declarative rule mapping a material field to a WGSL define plus a
 * uMaterial/texture uniform. Renderer-agnostic — each renderer builds its own
 * table (e.g. `shaders/standard.ts`'s `STANDARD_MATERIAL_*_FIELDS`) and walks
 * it with `getFeatureFlags`. Table order is dependency order: `requires`/
 * `excludes` only see defines added earlier in the same pass.
 *
 * @internal
 */
export interface FeatureField {
  /** Property name on the material; also the uMaterial/texture uniform name. */
  key: string;
  /**
   * Define added when this field has a value. Sharing one `define` across
   * siblings OR-activates them. Omit on passenger fields gated by `requires`.
   */
  define?: string;
  /** Only processed if this define is already active. */
  requires?: string;
  /** Skipped if this define is already active. */
  excludes?: string;
  /**
   * Treat falsy as unset — needed wherever the field's "off" value is `0`/
   * `false` and something always writes the key: the material factory (line
   * `perspectiveScaling`) or the glTF loader materializing an extension's spec
   * defaults (`clearcoatFactor: 0`, `thicknessFactor: 0`, …). Not for fields
   * where 0 differs from unset — KHR_materials_specular's `specular: 0` means
   * no specular, its absence means 1. Default: only nullish is unset.
   */
  truthy?: boolean;
  /**
   * Texture field: adds "u"+Key, "u"+Key+"Sampler" uniforms and a
   * `${key}Matrix` mat3x3f struct field (KHR_texture_transform).
   */
  texture?: boolean;
  /** Scalar uMaterial struct field type. Presence marks a real struct field. */
  wgslType?: "f32" | "vec3f" | "vec4f";
  /** Uniform value while the feature is off. */
  default?: number | number[];
  /**
   * Always declare the struct field (with `default` when unset) and gate the
   * shader body on a same-named `override` constant instead of string presence,
   * so materials differing only by this feature share one compiled module (the
   * override constant-folds away at pipeline creation). `defines` still tracks
   * real per-material activation, returned as `constants`. Non-texture only.
   */
  runtime?: boolean;
}

/**
 * Defines owned by a field's own `runtime` activation. A `requires` pointing at
 * one of these is an internal link within the always-declared group (bypassed
 * like the field's own gate); a `requires` pointing elsewhere stays enforced.
 * Exported so external "is this field declared" checks (e.g.
 * shaders/standard.ts) share the exact rule.
 *
 * @internal
 */
export function getRuntimeDefines(
  fields: readonly FeatureField[],
): Set<string> {
  return new Set(
    fields.filter((f) => f.runtime && f.define).map((f) => f.define!),
  );
}

/**
 * Whether `field`'s struct field/uniform should be written for `defines` — the
 * single rule shared by getFeatureFlags and external struct-field listings.
 * `runtimeDefines` comes from getRuntimeDefines(fields).
 *
 * @internal
 */
export function isFieldActive(
  field: FeatureField,
  runtimeDefines: Set<string>,
  defines: Set<string>,
): boolean {
  return field.runtime &&
    field.requires &&
    !runtimeDefines.has(field.requires) &&
    !defines.has(field.requires)
    ? false
    : field.runtime || defines.has(field.define ?? field.requires ?? "");
}

const hasFieldValue = (field: FeatureField, value: unknown): boolean =>
  field.texture || field.truthy
    ? !!value
    : value !== undefined && value !== null;

function addActiveDefines(
  values: Record<string, unknown>,
  fields: readonly FeatureField[],
  defines: Set<string>,
) {
  for (const field of fields) {
    if (field.requires && !defines.has(field.requires)) continue;
    if (field.excludes && defines.has(field.excludes)) continue;
    if (field.define && hasFieldValue(field, values[field.key])) {
      defines.add(field.define);
    }
  }
}

/** Uniforms written by `getFeatureFlags`. */
export type FeatureUniforms = Uniforms & { uMaterial: UniformBlock };

function setTextureUniforms(
  uniforms: FeatureUniforms,
  key: string,
  texture: MaterialTexture,
  sampler?: GPUSampler,
) {
  const name = uniformName(key);
  uniforms[name] = isGpuTexture(texture) ? texture : texture.texture;
  // A texture's own sampler (e.g. from a glTF sampler's wrap/filter
  // settings) overrides the renderer's shared default.
  uniforms[samplerName(name)] = isGpuTexture(texture)
    ? sampler!
    : (texture.sampler ?? sampler!);
  let scratch = TEMP_MAT3_SET.get(key);
  if (!scratch) {
    scratch = mat3.create();
    TEMP_MAT3_SET.set(key, scratch);
  }
  uniforms.uMaterial[textureMatrixName(key)] = getTextureMatrix(
    scratch,
    isGpuTexture(texture) ? {} : texture,
  );
}

/**
 * Walks `fields` against `source` (material, geometry attributes, any flat bag)
 * in two passes: first collect active defines, then write uMaterial/texture
 * uniforms. Two passes because WGSL struct packing throws on an unknown member,
 * so a field can only write once its define set is final (e.g. `specularColor`
 * waits on sibling `specular`). Define-only tables leave `uniforms` empty.
 */
function getFeatureFlags(
  // A material component or an attributes map, read by field name.
  source: object,
  fields: readonly FeatureField[],
  defines: Set<string>,
  sampler?: GPUSampler,
): {
  defines: Set<string>;
  uniforms: FeatureUniforms;
  constants: Record<string, boolean>;
} {
  const values = source as Record<string, unknown>;

  addActiveDefines(values, fields, defines);

  const uMaterial: UniformBlock = {};
  const uniforms: FeatureUniforms = { uMaterial };
  // Real per-material activation for `runtime` fields, passed to the pipeline's
  // `constants` (see getPipeline).
  const constants: Record<string, boolean> = {};
  const runtimeDefines = getRuntimeDefines(fields);

  for (const field of fields) {
    if (field.runtime && field.define) {
      constants[field.define] = defines.has(field.define);
    }
    if (!isFieldActive(field, runtimeDefines, defines)) continue;
    const value = values[field.key];

    if (field.texture) {
      if (value) {
        setTextureUniforms(
          uniforms,
          field.key,
          value as MaterialTexture,
          sampler,
        );
      }
    } else if (field.wgslType) {
      uMaterial[field.key] = (value ?? field.default) as UniformBlock[string];
    }
  }

  return { defines, uniforms, constants };
}

// uJointMatrices is a fixed-length array<mat4x4f, maxJoints> binding, so the
// value must always be exactly that length — pad with identity past the skin's
// own joint count. Cached on the skin component: `jointMatrices`' entries are
// mutated in place by systems/skin.ts each frame, so the padded wrapper (built
// from the same references) stays valid without rebuilding.
function getJointMatricesUniform(
  skin: SkinComponentOptions,
  maxJoints: number,
  previous = false,
): Mat4[] {
  const key = previous
    ? "_paddedPreviousJointMatrices"
    : "_paddedJointMatrices";
  if (skin[key]?.length !== maxJoints) {
    const source =
      (previous ? skin._previousJointMatrices : skin.jointMatrices) ?? [];
    skin[key] = Array.from(
      { length: maxJoints },
      (_, i) => source[i] ?? IDENTITY_MAT4,
    );
  }
  return skin[key];
}

const NO_HOOK_UNIFORMS = {};

// The variant key each entity last drew with, per cache, so a miss can say
// what changed. Only filled while `debug` is on.
const LAST_VARIANT_KEYS = new WeakMap<
  Map<string, RenderPipeline>,
  WeakMap<Entity, string>
>();

// Never swapped again: a failing error shader is skipped, not rebuilt every
// frame.
const ERROR_PIPELINES = new WeakSet<RenderPipeline>();

// Defines never contain "|"; a debugRender expression might, which only splits
// that one part.
const keyParts = (key: string) => new Set(key.split("|"));

/**
 * Output names no fragment output corresponds to: `color` is unconditional in
 * `fragmentOutputStruct`, and `depth` is an attachment, not a colour target.
 */
const IMPLICIT_OUTPUTS = new Set(["color", "depth"]);

/**
 * A pass's extra fragment outputs, in the order the shader numbers their
 * `@location`s.
 *
 * Part of every renderer's variant key: `outputs` decides the shape of
 * `FragmentOutput`, so two passes asking for different ones need different
 * pipelines. A name list rather than a flag per known output, so an output
 * added from outside the engine keys itself.
 *
 * @internal
 */
export const outputsKey = (outputs: Record<string, unknown> = {}): string =>
  Object.keys(outputs)
    .filter((name) => !IMPLICIT_OUTPUTS.has(name))
    .join("|");

/**
 * The buffer behind a cached attribute, which may be the bare buffer.
 *
 * @internal
 */
export const attributeBuffer = (
  attribute: GpuBuffer | VertexAttribute,
): GpuBuffer => (isGpuBuffer(attribute) ? attribute : attribute.buffer);

// Named blend equations, shared by every renderer that draws blended geometry.
// "normal" is the glTF BLEND spec's straight (non-premultiplied) "over"
// equation — the fragment shader writes straight alpha by default (color
// unscaled by opacity, opacity written to .w separately), so its color channel
// needs src-alpha, not the premultiplied "one". "premultiplied" instead relies
// on the shader actually premultiplying (PREMULTIPLY_ALPHA override, see
// shaders/standard.ts) before this state's "one" src factor is applied.
/** @internal */
export const BLEND_MODES: Record<BlendMode, GPUBlendState> = {
  normal: {
    color: { srcFactor: "src-alpha", dstFactor: "one-minus-src-alpha" },
    alpha: { srcFactor: "one", dstFactor: "one" },
  },
  premultiplied: {
    color: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
    alpha: { srcFactor: "one", dstFactor: "one-minus-src-alpha" },
  },
  additive: {
    color: { srcFactor: "src-alpha", dstFactor: "one" },
    alpha: { srcFactor: "one", dstFactor: "one" },
  },
  multiply: {
    color: { srcFactor: "dst", dstFactor: "zero" },
    alpha: { srcFactor: "dst-alpha", dstFactor: "zero" },
  },
  screen: {
    color: { srcFactor: "one", dstFactor: "one-minus-src" },
    alpha: { srcFactor: "one", dstFactor: "one-minus-src" },
  },
};

/**
 * Pipeline state re-applied per draw; `undefined` resets a field.
 *
 * @internal
 */
export type PipelineOptions = {
  [K in Exclude<keyof RenderPipeline, "constants">]?:
    RenderPipeline[K] | undefined;
} & {
  // WGSL `bool` overrides: WebIDL converts booleans to the expected double.
  constants?: Record<string, number | boolean> | undefined;
};

/** `@group(0)` Frame block values shared by every renderer. */
export type FrameUniforms = {
  projectionMatrix: Mat4;
  viewMatrix: Mat4;
  inverseViewMatrix: Mat4;
  cameraPosition: Vec3;
  viewportSize: Vec2;
  exposure: number;
  jitter: Vec2;
  previousViewProjectionMatrix: Mat4;
};

/**
 * Members every renderer gets from the base renderer. Declared so `this` inside
 * a renderer resolves them before the `RendererSystem` index signature.
 */
export interface BaseRendererSystem extends RendererSystem {
  pipelineCache: Map<string, RenderPipeline>;
  getFeatureFlags: typeof getFeatureFlags;
  getShader(defines: Set<string>, options: PipelineShaderOptions): string;
  getErrorShader?(defines: Set<string>, options: PipelineShaderOptions): string;
  getShaderOptions(
    entity: Entity,
    options: RendererPassOptions,
    defines?: Set<string>,
  ): PipelineShaderOptions;
  getDefines(
    entity: Entity,
    options: RendererPassOptions,
    precomputed?: unknown,
  ): Set<string>;
  getVariantKey(
    entity: Entity,
    defines: Set<string>,
    options: RendererPassOptions,
  ): string;
  getPipelineOptions(
    entity: Entity,
    options: RendererPassOptions,
    precomputed?: unknown,
  ): PipelineOptions;
  getPipelineBlend(
    blend: MaterialComponentOptions["blend"],
  ): GPUBlendState | undefined;
  getModelUniforms(
    entity: Entity,
    normalMatrix: Mat3,
    options?: ModelStructOptions,
  ): Uniforms;
  getHookUniforms(
    entity: Entity,
    frameIndex: number | undefined,
    sampler?: GPUSampler,
  ): Uniforms;
  getFrameUniforms(renderView: RenderView): FrameUniforms;
  getCachedPipeline(
    name: string,
    cache: Map<string, RenderPipeline>,
    key: string,
    entity: Entity,
    create: () => RenderPipeline,
  ): RenderPipeline;
  getPipeline(
    entity: Entity,
    options?: RendererPassOptions,
    precomputed?: unknown,
  ): RenderPipeline;
  update: SystemUpdate;
  dispose: SystemDispose;
}

/**
 * All renderers are composed with it. Pipelines are cached per shader variant:
 * pex-gpu treats a RenderPipeline's WGSL source as immutable per object
 * identity, so a new object is only needed when the generated source changes
 * (its `defines`). Mutable state (blend, cull, depth) is re-applied per draw on
 * the cached object.
 */
export default ({ ctx }: Pick<SystemOptions, "ctx">): BaseRendererSystem => ({
  type: "base-renderer",
  pipelineCache: new Map(),
  debug: false,
  getFeatureFlags,
  getShader() {
    return "";
  },
  getShaderOptions(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _entity: Entity,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _options: RendererPassOptions,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _defines?: Set<string>,
  ) {
    return {};
  },
  getDefines(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _entity: Entity,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _options: RendererPassOptions,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _precomputed?: unknown,
  ) {
    return new Set<string>();
  },
  getVariantKey(
    entity: Entity,
    defines: Set<string>,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _options: RendererPassOptions,
  ) {
    return definesKey(defines);
  },
  getPipelineOptions(
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _entity: Entity,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _options: RendererPassOptions,
    // eslint-disable-next-line @typescript-eslint/no-unused-vars
    _precomputed?: unknown,
  ) {
    return {};
  },
  /**
   * A material's blend, as a pipeline takes it. Anything falsy — the empty
   * string included — is opaque, so one truthiness check covers "no blending"
   * and the named equations alike.
   */
  getPipelineBlend(
    blend: MaterialComponentOptions["blend"],
  ): GPUBlendState | undefined {
    if (!blend) return undefined;
    return typeof blend === "string" ? BLEND_MODES[blend] : blend;
  },
  /**
   * The `@group(3)` bindings, identical in every pass that draws geometry.
   *
   * Takes the options the pass generated its shader's `modelStruct` with, so
   * the block and the struct cannot disagree — a binding supplied where the
   * shader declared none is rejected at submit, and one declared but not
   * supplied fails validation.
   */
  getModelUniforms(
    entity: Entity,
    normalMatrix: Mat3,
    {
      previousModelMatrix = false,
      skin = false,
      previousSkin = false,
      maxJoints = MAX_JOINTS,
    }: ModelStructOptions = {},
  ) {
    return {
      uModel: {
        modelMatrix: entity._transform!.modelMatrix,
        normalMatrix,
        ...(previousModelMatrix && {
          previousModelMatrix: entity._transform!.previousModelMatrix,
        }),
      },
      ...(skin && {
        uJointMatrices: getJointMatricesUniform(entity.skin!, maxJoints),
        ...(previousSkin && {
          uPreviousJointMatrices: getJointMatricesUniform(
            entity.skin!,
            maxJoints,
            true,
          ),
        }),
      }),
    };
  },
  /**
   * Uniform values for a material's hook bindings, mapped onto the names the
   * generator declared: a texture entry keeps its name and pairs with
   * `<name>Sampler` (`sampler` when the hook supplies none of its own),
   * everything else becomes a field of the `uHooks` block.
   *
   * Computed once per entity per frame, keyed by `frameIndex`, rather than once
   * per draw: the shadow, pre- and main passes run the same vertex hook, and a
   * value read from a clock would displace a vertex differently in each — a
   * shadow that does not match its caster, and a pre-pass depth the opaque pass
   * can no longer test `less-equal` against. Without a frame index nothing
   * is reused.
   */
  getHookUniforms(
    entity: Entity,
    frameIndex = NaN,
    sampler?: GPUSampler,
  ): Uniforms {
    const hooks = entity.material?.hooks;
    if (!hooks?.uniforms) return NO_HOOK_UNIFORMS;

    const cache = (entity._hookUniforms ??= {});
    if (cache.hooks === hooks && cache.frameIndex === frameIndex) {
      return cache.uniforms!;
    }

    const bindings = hooks.bindings ?? {};
    const values = hooks.uniforms(entity);
    const uHooks: UniformBlock = {};
    const uniforms: Uniforms = {};

    for (const [key, value] of Object.entries(values)) {
      // Supplied alongside its texture below, and not a field of the block.
      if (
        key.endsWith("Sampler") &&
        bindings[key.slice(0, -"Sampler".length)]
      ) {
        continue;
      }
      if (bindings[key]?.startsWith("texture_")) {
        const samplerKey = samplerName(key);
        uniforms[key] = value;
        uniforms[samplerKey] = values[samplerKey] ?? sampler!;
      } else {
        uHooks[key] = value as UniformBlock[string];
      }
    }
    if (Object.keys(uHooks).length) uniforms.uHooks = uHooks;

    cache.hooks = hooks;
    cache.frameIndex = frameIndex;
    cache.uniforms = uniforms;
    return uniforms;
  },
  getFrameUniforms(renderView: RenderView) {
    const { camera, cameraEntity, viewport } = renderView;
    return {
      projectionMatrix: camera.projectionMatrix!,
      viewMatrix: camera.viewMatrix!,
      inverseViewMatrix: camera.inverseViewMatrix || IDENTITY_MAT4,
      cameraPosition: cameraEntity?._transform?.worldPosition ?? [0, 0, 0],
      viewportSize: [viewport[2], viewport[3]],
      exposure: camera._exposure ?? 1,
      jitter: camera._jitter ?? NO_JITTER,
      previousViewProjectionMatrix:
        camera._previousViewProjectionMatrix ?? IDENTITY_MAT4,
    };
  },
  /**
   * A pipeline cache lookup by variant key. With `debug` on, a miss logs how
   * long `create` took and what changed since the entity's last key in that
   * cache.
   */
  getCachedPipeline(
    name: string,
    cache: Map<string, RenderPipeline>,
    key: string,
    entity: Entity,
    create: () => RenderPipeline,
  ): RenderPipeline {
    if (!this.debug) return cache.getOrInsertComputed(key, create);

    const last = LAST_VARIANT_KEYS.getOrInsertComputed(
      cache,
      () => new WeakMap(),
    );
    const pipeline = cache.getOrInsertComputed(key, () => {
      const start = performance.now();
      const created = create();
      const parts = keyParts(key);
      // A first miss has nothing to compare against.
      const previousParts = keyParts(last.get(entity) ?? key);
      // A set difference loses repeated parts (the two shadow bucket counts),
      // hence the full key alongside.
      console.debug(
        NAMESPACE,
        this.type,
        `${name} variant miss, ${(performance.now() - start).toFixed(1)}ms`,
        {
          added: [...parts.difference(previousParts)],
          removed: [...previousParts.difference(parts)],
          key,
        },
        entity,
      );
      return created;
    });
    last.set(entity, key);
    return pipeline;
  },
  getPipeline(
    entity: Entity,
    options: RendererPassOptions = {},
    precomputed?: unknown,
  ) {
    const defines = this.getDefines(entity, options, precomputed);
    const key = this.getVariantKey(entity, defines, options);

    let pipeline = this.getCachedPipeline(
      "pipeline",
      this.pipelineCache,
      key,
      entity,
      () => ({
        shader: this.getShader(
          defines,
          this.getShaderOptions(entity, options, defines),
        ),
      }),
    );

    // pex-gpu skips failed pipelines: draw the error shader instead so the
    // failure stays visible.
    if (
      this.getErrorShader &&
      !ERROR_PIPELINES.has(pipeline) &&
      hasPipelineFailed(ctx, pipeline)
    ) {
      pipeline = {
        shader: this.getErrorShader(
          defines,
          this.getShaderOptions(entity, options, defines),
        ),
      };
      ERROR_PIPELINES.add(pipeline);
      this.pipelineCache.set(key, pipeline);
      console.error(
        NAMESPACE,
        this.type,
        "pipeline failed, drawing with the error shader",
        entity,
      );
    }

    // Blend/cull/depth may change between draws without a new pipeline object.
    Object.assign(
      pipeline,
      this.getPipelineOptions(entity, options, precomputed),
    );

    if (entity.material) entity.material.needsPipelineUpdate = false;
    return pipeline;
  },
  // render(renderView, entities, options) {},
  // renderBackground(renderView, entities, options) {},
  // renderShadow(renderView, entities, options) {},
  // renderOpaque(renderView, entities, options) {},
  // renderTransparent(renderView, entities, options) {},
  // renderPost(renderView, entities, options) {},
  update() {},
  dispose() {
    this.pipelineCache.clear();
  },
});
