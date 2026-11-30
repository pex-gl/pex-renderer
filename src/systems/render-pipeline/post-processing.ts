import { submit } from "pex-gpu";

import {
  NAMESPACE,
  compareStrings,
  definesKey,
  mapValues,
} from "../../utils.js";
import { isTextureDescriptor } from "../../frame-graph/state.js";
import type { ComputePipeline, RenderPipeline } from "pex-gpu";

import type {
  Entity,
  GpuContext,
  PostProcessingMethods,
  RenderPipelineSystem,
  CameraRenderView,
  RenderViewContext,
  SystemOptions,
} from "../../types.js";
import type { RenderTextures } from "./render-textures.js";
import type {
  PassUniforms,
  ResourceHandle,
  SubResourceView,
} from "../../frame-graph/index.js";

/** One entry in the built-in chain: what turns it on, and how to fetch it. */
interface EffectEntry {
  /** Component key that switches the effect on, and its register prefix. */
  name: string;
  /**
   * Stage the effect declares at. On the entry rather than the module, so the
   * slot of an effect never loaded is still known.
   */
  stage: string;
  /**
   * Separate so a disabled effect's shaders are never fetched. A literal
   * specifier, so a bundler maps each to one chunk.
   */
  load: () => Promise<{ default: PostProcessingEffect }>;
  /**
   * No component key: runs whenever the camera has post-processing. Exposure,
   * tonemap and output opacity are what makes an image.
   */
  required?: boolean;
}

/**
 * The built-in chain, in the order effects run within a stage. Closed: the
 * image chain is sequential, and an external effect declares at the
 * `postProcessing.<effect>` stage of its slot instead.
 *
 * Depth of field runs before motion blur: its per-pixel circle of confusion
 * needs an image still matching the depth buffer.
 */
const EFFECT_ORDER = [
  {
    name: "ssao",
    stage: "prePass",
    load: () => import("./post-processing/ssao.js"),
  },
  {
    name: "taa",
    stage: "postProcessing",
    load: () => import("./post-processing/taa.js"),
  },
  {
    name: "dof",
    stage: "postProcessing",
    load: () => import("./post-processing/dof.js"),
  },
  {
    name: "motionBlur",
    stage: "postProcessing",
    load: () => import("./post-processing/motion-blur.js"),
  },
  {
    name: "bloom",
    stage: "postProcessing",
    load: () => import("./post-processing/bloom.js"),
  },
  {
    name: "lensFlare",
    stage: "postProcessing",
    load: () => import("./post-processing/lens-flare.js"),
  },
  {
    name: "combine",
    stage: "postProcessing",
    load: () => import("./post-processing/combine.js"),
    required: true,
  },
  {
    name: "smaa",
    stage: "postProcessing",
    load: () => import("./post-processing/smaa.js"),
  },
  {
    name: "final",
    stage: "postProcessing",
    load: () => import("./post-processing/final.js"),
    required: true,
  },
] as const satisfies readonly EffectEntry[];

const EFFECT_ENTRIES = new Map<string, EffectEntry>(
  EFFECT_ORDER.map((entry) => [entry.name, entry]),
);

type PostProcessingStageName = `postProcessing.${Extract<
  (typeof EFFECT_ORDER)[number],
  { stage: "postProcessing" }
>["name"]}`;

/** Entered even for a disabled effect, so a custom one can take its slot. */
const EFFECT_STAGES = new Map(
  EFFECT_ORDER.flatMap(({ name, stage }) =>
    stage === "postProcessing" ? [[name, `${stage}.${name}`]] : [],
  ),
) as Map<string, PostProcessingStageName>;

/** The per-effect stages, in chain order. */
export const POST_PROCESSING_STAGES = [...EFFECT_STAGES.values()];

const scopedName = (prefix: string | undefined, name: string) =>
  prefix ? `${prefix}.${name}` : name;

/** One fullscreen pass, in the terms `PassDeclaration` already uses. */
export interface FullscreenPassOptions {
  /** Published as `"<effect>.<name>"`, or as is from a stage callback. */
  name: string;
  /** WGSL generator, same contract as the renderer shaders. */
  shader: (defines: Set<string>) => string;
  defines?: Set<string>;
  /** WGSL `override` values. Part of the pipeline variant key. */
  constants?: Record<string, number | boolean>;
  blend?: GPUBlendState;
  /**
   * Texture bound as `uTexture`. Defaults to `"color"`; `null` binds nothing,
   * so an unsampled texture adds no read edge.
   */
  source?: ResourceHandle | null;
  /** Where to draw. A texture is allocated when omitted. */
  target?: ResourceHandle;
  /** Further colour attachments, at `@location(1)` onwards, each published. */
  targets?: { name: string; texture: ResourceHandle; clearValue?: GPUColor }[];
  /** Size of the allocated target. Defaults to the full viewport. */
  size?: number[];
  /**
   * Allocate this many mip levels on the target. Filled by the caller through
   * `level` and `views`: a box filter is wrong for anything but colour.
   */
  mipLevelCount?: number;
  /** Mip level of the target to draw into. Defaults to 0. */
  level?: number;
  /**
   * Bindings resolved as a view of one mip or layer, not as read edges: filling
   * a mip chain samples level N-1 of the handle it writes.
   */
  views?: Record<string, { handle: ResourceHandle } & SubResourceView>;
  /**
   * Format of the allocated target. A `chain` pass defaults to `"color"`'s, so
   * the image keeps its encoding; any other pass to `"rgba16float"`.
   */
  format?: GPUTextureFormat;
  uniforms?: PassUniforms;
  clearValue?: GPUColor;
  /**
   * Publish this output as `"color"`, the image later passes read by default.
   * Published under `"<effect>.<name>"` either way.
   */
  chain?: boolean;
}

/** One dispatch, in the terms `PassDeclaration` already uses. */
export interface ComputePassOptions {
  /** Names the pass `"<effect>.<name>"`, or as is from a stage callback. */
  name: string;
  /** WGSL generator, same contract as the fullscreen shaders. */
  shader: (defines: Set<string>) => string;
  defines?: Set<string>;
  constants?: Record<string, number | boolean>;
  /** Workgroup counts. */
  dispatch: [number, number?, number?];
  /**
   * Resources written through storage bindings. Without them the pass is culled
   * and its targets lack `STORAGE_BINDING`.
   */
  writes?: ResourceHandle[];
  uniforms?: PassUniforms;
  /** Bindings resolved as a view of one mip or layer, as storage views are. */
  views?: Record<string, { handle: ResourceHandle } & SubResourceView>;
}

export interface PostProcessingEffect {
  /** The entry's name: component key and register prefix. */
  name: string;
  /**
   * Main pass outputs this effect samples beyond `"color"`. Adding one
   * recompiles material pipelines, so a function suits a feature switch only.
   */
  outputs?: string[] | ((cameraEntity: Entity) => string[]);
  /** Outputs are display-referred from this effect onwards. */
  srgb?: boolean;
  /** Declare the effect's passes. Declaring none sits the frame out. */
  declare: (context: RenderViewContext) => void;
  /** Fetch assets the effect needs beyond its module. See `SystemLoad`. */
  load?: (ctx: GpuContext) => Promise<unknown> | undefined;
}

function* enabledEffectEntries(cameraEntity: Entity): Generator<EffectEntry> {
  const component = cameraEntity.postProcessing as
    Record<string, unknown> | undefined;
  if (!component) return;

  for (const entry of EFFECT_ENTRIES.values()) {
    if (entry.required || component[entry.name]) {
      yield entry;
    }
  }
}

const constantsKey = (constants: Record<string, number | boolean>) =>
  Object.keys(constants)
    .toSorted(compareStrings)
    .map((key) => `${key}=${constants[key]}`)
    .join("|");

// Weak, so an effect module never loaded again is not held alive.
const shaderIds = new WeakMap<object, number>();
let nextShaderId = 0;
const shaderId = (shader: object) =>
  shaderIds.getOrInsertComputed(shader, () => nextShaderId++);

// Bounds the variants a dragged slider mints, well above the working set.
const PASS_PIPELINE_LIMIT = 128;

/** Where a pass draws and what it is called. */
export interface FullscreenPassScope {
  renderView: CameraRenderView;
  textures: RenderTextures;
  /** Prefixes the pass name and the register key: the effect's name. */
  prefix?: string;
  /** Allocate display-referred targets rather than HDR ones. */
  srgb?: boolean;
}

/** Post-processing as frame graph passes. */
export default ({
  ctx,
  frameGraph,
  // eslint-disable-next-line sonarjs/no-useless-intersection -- ThisType types `this`, it has no members by design
}: SystemOptions): PostProcessingMethods & ThisType<RenderPipelineSystem> => ({
  postProcessingEffects: new Map<string, PostProcessingEffect | null>(),
  postProcessingLoading: new Map<string, Promise<void>>(),
  passPipelines: new Map<string, RenderPipeline | ComputePipeline>(),

  /**
   * Fetch an effect module once. A failed import is remembered as null so a
   * missing or broken effect doesn't retry every frame.
   */
  loadPostProcessingEffect({
    name,
    load,
  }: EffectEntry): Promise<void> | undefined {
    if (this.postProcessingEffects.has(name)) return;

    let loading = this.postProcessingLoading.get(name);
    if (!loading) {
      loading = (async () => {
        try {
          const module: { default: PostProcessingEffect } = await load();
          if (typeof module.default?.declare !== "function") {
            throw new TypeError(
              `"${name}" does not export a PostProcessingEffect.`,
            );
          }
          this.postProcessingEffects.set(name, module.default);
        } catch (error) {
          this.postProcessingEffects.set(name, null);
          console.error(
            NAMESPACE,
            "post-processing",
            `failed to load effect "${name}"`,
            error,
          );
        } finally {
          this.postProcessingLoading.delete(name);
        }
      })();
      this.postProcessingLoading.set(name, loading);
    }
    return loading;
  },

  loadPostProcessing(cameraEntity: Entity, pending?: Promise<unknown>[]) {
    for (const entry of enabledEffectEntries(cameraEntity)) {
      const loading = this.loadPostProcessingEffect(entry);
      const assets = loading
        ? (async () => {
            await loading;
            return this.postProcessingEffects.get(entry.name)?.load?.(ctx);
          })()
        : this.postProcessingEffects.get(entry.name)?.load?.(ctx);
      if (!assets) continue;
      pending ??= [];
      pending.push(assets);
    }
    return pending;
  },

  /**
   * One stable descriptor per variant: pex-gpu caches compiled pipelines in a
   * WeakMap keyed by descriptor, so evicting one here frees it.
   */
  getPassPipeline(
    key: string,
    shader: (defines: Set<string>) => string,
    defines: Set<string>,
    constants: Record<string, number | boolean>,
    blend?: GPUBlendState,
    compute?: boolean,
  ) {
    // The shader is in the key: ssao's "main" switches generator on `type`.
    const variantKey = `${key}|${shaderId(shader)}|${definesKey(defines)}|${constantsKey(constants)}|${blend ? JSON.stringify(blend) : ""}`;

    const existing = this.passPipelines.get(variantKey);
    if (existing) {
      // Re-insert as most recently used: Map iterates in insertion order.
      this.passPipelines.delete(variantKey);
      this.passPipelines.set(variantKey, existing);
      return existing;
    }

    const source = shader(defines);
    // GPUPipelineConstantValue is a double: coerce boolean overrides.
    const specialization = Object.keys(constants).length
      ? { constants: mapValues(constants, Number) }
      : {};

    const variant: RenderPipeline | ComputePipeline = compute
      ? { compute: source, ...specialization }
      : {
          shader: source,
          depthWriteEnabled: false,
          ...specialization,
          ...(blend && { blend }),
        };

    this.passPipelines.set(variantKey, variant);
    if (this.passPipelines.size > PASS_PIPELINE_LIMIT) {
      const oldest = this.passPipelines.keys().next().value!;
      this.passPipelines.delete(oldest);
    }
    return variant;
  },

  /** Declare one fullscreen pass, returning what it wrote. */
  declareFullscreenPass(
    { renderView, textures, prefix, srgb }: FullscreenPassScope,
    {
      name,
      shader,
      defines = new Set<string>(),
      constants = {},
      blend,
      source,
      target,
      targets,
      size = [renderView.viewport[2], renderView.viewport[3]],
      format,
      mipLevelCount,
      level,
      views,
      uniforms,
      clearValue,
      chain,
    }: FullscreenPassOptions,
  ): ResourceHandle {
    const viewId = renderView.cameraEntity.id;
    const key = scopedName(prefix, name);
    const mipped = !!mipLevelCount && mipLevelCount > 1;

    const describeTexture = (handle: ResourceHandle | undefined) => {
      const descriptor = handle && frameGraph.describe(handle);
      return descriptor && isTextureDescriptor(descriptor)
        ? descriptor
        : undefined;
    };

    // `-srgb` marks the display-referred image: a chained pass after the tone
    // map must not turn it back into an HDR-looking one.
    const defaultFormat = (): GPUTextureFormat => {
      if (srgb) return "rgba8unorm-srgb";
      if (chain)
        return describeTexture(textures.get("color"))?.format ?? "rgba16float";
      return "rgba16float";
    };

    const output =
      target ??
      frameGraph.createTexture({
        label: `${key}_${viewId}`,
        width: Math.max(1, Math.trunc(size[0]!)),
        height: Math.max(1, Math.trunc(size[1]!)),
        format: format ?? defaultFormat(),
        ...(mipped && { mipLevelCount }),
      });

    const input = source === undefined ? textures.get("color") : source;

    const textureSize = (handle: ResourceHandle): number[] | undefined => {
      const descriptor = describeTexture(handle);
      return descriptor && [descriptor.width, descriptor.height];
    };

    // From the graph: `size` only applies when this pass allocates.
    const targetSize = textureSize(output) ?? size;
    const sourceSize = (input && textureSize(input)) ?? targetSize;

    // Only the chain input is bound by default, so a pass keeps alive only what
    // it samples.
    const passUniforms: PassUniforms = {
      ...(input && {
        uTexture: input,
        uTextureSampler: this.samplers.linear,
      }),
      uPass: {
        viewportSize: targetSize,
        texelSize: [1 / targetSize[0]!, 1 / targetSize[1]!],
        sourceTexelSize: [1 / sourceSize[0]!, 1 / sourceSize[1]!],
        time: this.time,
      },
      ...uniforms,
    };

    const variant = this.getPassPipeline(
      key,
      shader,
      defines,
      constants,
      blend,
    );

    const declared = frameGraph.addPass({
      name: `${key}.${viewId}`,
      color: [
        {
          texture: output,
          ...(level && { level }),
          ...(clearValue && { clearValue }),
        },
        ...(targets ?? []).map(({ texture, clearValue: value }) => ({
          texture,
          ...(value && { clearValue: value }),
        })),
      ],
      uniforms: passUniforms,
      renderView,
      execute: ({ uniforms: resolved, resolveView }) => {
        this.drawFullscreen({
          label: key,
          pipeline: variant as RenderPipeline,
          uniforms: {
            ...resolved,
            ...mapValues(views ?? {}, ({ handle, ...view }) =>
              resolveView(handle, view),
            ),
          },
        });
      },
    });

    // Dropped by an override: nothing writes `output`.
    if (!declared) return output;

    textures.set(key, output);
    for (const target of targets ?? []) {
      textures.set(scopedName(prefix, target.name), target.texture);
    }
    if (chain) textures.set("color", output);

    return output;
  },

  /** Declare one compute dispatch. It writes the caller's `writes` handles. */
  declareComputePass(
    { renderView, prefix }: Pick<FullscreenPassScope, "renderView" | "prefix">,
    {
      name,
      shader,
      defines = new Set<string>(),
      constants = {},
      dispatch,
      writes,
      uniforms,
      views,
    }: ComputePassOptions,
  ): void {
    const viewId = renderView.cameraEntity.id;
    const key = scopedName(prefix, name);
    const viewport = renderView.viewport;

    const variant = this.getPassPipeline(
      key,
      shader,
      defines,
      constants,
      undefined,
      true,
    );

    frameGraph.addPass({
      name: `${key}.${viewId}`,
      type: "compute",
      ...(writes && { writes }),
      uniforms: {
        uPass: {
          viewportSize: [viewport[2], viewport[3]],
          texelSize: [1 / viewport[2], 1 / viewport[3]],
          sourceTexelSize: [1 / viewport[2], 1 / viewport[3]],
          time: this.time,
        },
        ...uniforms,
      },
      renderView,
      execute: ({ uniforms: resolved, resolveView, timestampWrites }) => {
        submit(ctx, {
          label: key,
          pipeline: variant as ComputePipeline,
          uniforms: {
            ...resolved,
            ...mapValues(views ?? {}, ({ handle, ...view }) =>
              resolveView(handle, view),
            ),
          },
          dispatch,
          ...(timestampWrites && { pass: { label: key, timestampWrites } }),
        });
      },
    });
  },

  /**
   * The effects this camera has switched on, in chain order, skipping any whose
   * module has not arrived: a new one contributes from the next frame.
   */
  *enabledPostProcessingEffects(
    cameraEntity: Entity,
  ): Generator<PostProcessingEffect> {
    for (const entry of enabledEffectEntries(cameraEntity)) {
      // Never awaited: a browser present during the fetch destroys the
      // swapchain texture and fails the whole command buffer, bakes included.
      void this.loadPostProcessingEffect(entry);

      const effect = this.postProcessingEffects.get(entry.name);
      if (effect) yield effect;
    }
  },

  /** Main pass outputs the enabled effects need. */
  postProcessingOutputs(cameraEntity: Entity): string[] {
    const outputs: string[] = [];
    for (const { outputs: effectOutputs } of this.enabledPostProcessingEffects(
      cameraEntity,
    )) {
      if (!effectOutputs) continue;
      outputs.push(
        ...(typeof effectOutputs === "function"
          ? effectOutputs(cameraEntity)
          : effectOutputs),
      );
    }
    return outputs;
  },

  /**
   * The enabled effects grouped by the stage they declare at. Known before any
   * stage is entered, since an effect at `"prePass"` requests the pre-pass.
   */
  postProcessingEffectsByStage(
    cameraEntity: Entity,
  ): Map<string, PostProcessingEffect[]> {
    const byStage = new Map<string, PostProcessingEffect[]>();
    for (const effect of this.enabledPostProcessingEffects(cameraEntity)) {
      const { stage } = EFFECT_ENTRIES.get(effect.name)!;
      byStage.getOrInsertComputed(stage, () => []).push(effect);
    }
    return byStage;
  },

  /**
   * Declare the effects anchored at `stage`, in chain order. Each enters its
   * own stage first, so callbacks there see the image it is about to read.
   */
  renderPostProcessing(
    stage: string,
    context: RenderViewContext,
    effects: PostProcessingEffect[] | undefined,
  ): void {
    const { renderView, textures } = context;

    // `effects` is in chain order too, so one cursor walks both.
    let next = 0;
    for (const entry of EFFECT_ORDER) {
      if (entry.stage !== stage) continue;

      const effectStage = EFFECT_STAGES.get(entry.name);
      if (effectStage) frameGraph.stage(effectStage, context);

      const effect = effects?.[next];
      if (effect?.name !== entry.name) continue;
      next++;

      const scope: FullscreenPassScope = {
        renderView,
        textures,
        prefix: effect.name,
        ...(effect.srgb !== undefined && { srgb: effect.srgb }),
      };
      effect.declare({
        ...context,
        pass: (options) => this.declareFullscreenPass(scope, options),
        compute: (options) => this.declareComputePass(scope, options),
      });
    }
  },
});
