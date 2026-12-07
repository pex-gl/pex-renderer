import {
  NAMESPACE,
  compareStrings,
  definesKey,
  mapValues,
} from "../../utils.js";
import { isTextureDescriptor } from "../../frame-graph/state.js";
import {
  isResourceHandle,
  isTextureViewHandle,
} from "../../frame-graph/types.js";
import { resolvePassFormat } from "./render-textures.js";
import type { ComputeCommand, ComputePipeline, RenderPipeline } from "pex-gpu";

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
  TextureViewHandle,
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

/**
 * A texture for the pass to allocate. `size` defaults to the viewport, `format`
 * to {@link resolvePassFormat}'s.
 */
export interface PassTextureDescriptor {
  size?: number[];
  format?: GPUTextureFormat;
  mipLevelCount?: number;
}

export type PassTexture =
  ResourceHandle | TextureViewHandle | PassTextureDescriptor;

export interface PassOutput {
  texture: PassTexture;
  /** Register names, such as `"dof.main"` or `"color"`. */
  publish?: string | string[] | undefined;
}

/** An output of {@link RenderPassOptions}, at `@location(index)`. */
export interface PassColorAttachment extends PassOutput {
  blend?: GPUBlendState;
  clearValue?: GPUColor;
}

/** An output of {@link ComputePassOptions}, bound as a storage texture. */
export interface PassWrite extends PassOutput {
  binding: string;
}

/** What a render pass and a compute pass share. */
interface ShaderPassOptions {
  /** Names the pass `"<effect>.<name>"`, or as is from a stage callback. */
  name: string;
  /** WGSL generator, same contract as the renderer shaders. */
  shader: (defines: Set<string>) => string;
  defines?: Set<string>;
  /** WGSL `override` values. Part of the pipeline variant key. */
  constants?: Record<string, number | boolean>;
  uniforms?: PassUniforms;
}

/** One triangle covering the first attachment. */
export interface RenderPassOptions extends ShaderPassOptions {
  colorAttachments: PassColorAttachment[];
}

/** One dispatch. */
export interface ComputePassOptions extends ShaderPassOptions {
  writes: PassWrite[];
  dispatch: ComputeCommand["dispatch"];
}

export interface PostProcessingEffect {
  /** The entry's name: component key and register prefix. */
  name: string;
  /**
   * Main pass attachments this effect samples beyond `"color"`. Adding one
   * recompiles material pipelines, so a function suits a feature switch only.
   */
  colorAttachments?: string[] | ((cameraEntity: Entity) => string[]);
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
export interface PassScope {
  renderView: CameraRenderView;
  textures: RenderTextures;
  /** Prefixes the pass name: the effect's name. */
  prefix?: string;
  /** Allocate display-referred textures rather than HDR ones. */
  srgb?: boolean | undefined;
}

const toPublishedNames = (publish: PassOutput["publish"]): string[] => {
  if (publish === undefined) return [];
  return typeof publish === "string" ? [publish] : publish;
};

const toResourceHandle = (texture: ResourceHandle | TextureViewHandle) =>
  isTextureViewHandle(texture) ? texture.handle : texture;

const getOutputLabel = (key: string, viewId: number, index: number) => {
  const suffix = index ? `[${index}]` : "";
  return `${key}${suffix}.${viewId}`;
};

const getPassTexture = (
  frameGraph: SystemOptions["frameGraph"],
  { renderView, textures, srgb }: PassScope,
  label: string,
  { texture, publish }: PassOutput,
): ResourceHandle | TextureViewHandle => {
  if (isResourceHandle(texture) || isTextureViewHandle(texture)) return texture;

  const {
    size = [renderView.viewport[2], renderView.viewport[3]],
    format,
    mipLevelCount = 1,
  } = texture;
  return frameGraph.createTexture({
    label,
    width: Math.max(1, Math.trunc(size[0]!)),
    height: Math.max(1, Math.trunc(size[1]!)),
    format:
      format ??
      resolvePassFormat(textures, {
        srgb,
        replacesColor: toPublishedNames(publish).includes("color"),
      }),
    mipLevelCount,
  });
};

/** At the mip level written, not the texture's base size. */
const getPassViewportSize = (
  frameGraph: SystemOptions["frameGraph"],
  renderView: CameraRenderView,
  texture: ResourceHandle | TextureViewHandle | undefined,
): number[] => {
  const descriptor = texture && frameGraph.describe(toResourceHandle(texture));
  if (!descriptor || !isTextureDescriptor(descriptor)) {
    return [renderView.viewport[2], renderView.viewport[3]];
  }
  const level = isTextureViewHandle(texture)
    ? (texture.descriptor.baseMipLevel ?? 0)
    : 0;
  return [
    Math.max(1, descriptor.width >> level),
    Math.max(1, descriptor.height >> level),
  ];
};

const publishOutputs = (
  textures: RenderTextures,
  outputs: PassOutput[],
  handles: ResourceHandle[],
) => {
  for (const [index, { publish }] of outputs.entries()) {
    for (const name of toPublishedNames(publish)) {
      textures.set(name, handles[index]!);
    }
  }
};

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
    blend?: RenderPipeline["blend"],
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

  /** {@link RenderViewContext.addRenderPass}. */
  addRenderPass(
    scope: PassScope,
    {
      name,
      shader,
      defines = new Set<string>(),
      constants = {},
      uniforms,
      colorAttachments,
    }: RenderPassOptions,
  ): ResourceHandle[] {
    const { renderView, textures, prefix } = scope;
    const viewId = renderView.cameraEntity.id;
    const key = scopedName(prefix, name);

    const attachments = colorAttachments.map((attachment, index) =>
      getPassTexture(
        frameGraph,
        scope,
        getOutputLabel(key, viewId, index),
        attachment,
      ),
    );
    const handles = attachments.map(toResourceHandle);

    const blend = colorAttachments.some((attachment) => attachment.blend)
      ? colorAttachments.map((attachment) => attachment.blend)
      : undefined;
    const pipeline = this.getPassPipeline(
      key,
      shader,
      defines,
      constants,
      blend,
    );

    const declared = frameGraph.addPass({
      name: `${key}.${viewId}`,
      colorAttachments: attachments.map((texture, index) => {
        const { clearValue } = colorAttachments[index]!;
        return clearValue === undefined ? { texture } : { texture, clearValue };
      }),
      uniforms: {
        uPass: {
          viewportSize: getPassViewportSize(
            frameGraph,
            renderView,
            attachments[0],
          ),
          time: this.time,
        },
        ...uniforms,
      },
      renderView,
      command: {
        label: key,
        pipeline: pipeline as RenderPipeline,
        attributes: this.fullscreen.triangle.attributes,
        count: this.fullscreen.triangle.count,
      },
    });
    // Dropped by an override: nothing wrote them.
    if (declared) publishOutputs(textures, colorAttachments, handles);

    return handles;
  },

  /** {@link RenderViewContext.addComputePass}. */
  addComputePass(
    scope: PassScope,
    {
      name,
      shader,
      defines = new Set<string>(),
      constants = {},
      uniforms,
      writes,
      dispatch,
    }: ComputePassOptions,
  ): ResourceHandle[] {
    const { renderView, textures, prefix } = scope;
    const viewId = renderView.cameraEntity.id;
    const key = scopedName(prefix, name);

    const outputs = writes.map((write, index) =>
      getPassTexture(
        frameGraph,
        scope,
        getOutputLabel(key, viewId, index),
        write,
      ),
    );
    const handles = outputs.map(toResourceHandle);

    const pipeline = this.getPassPipeline(
      key,
      shader,
      defines,
      constants,
      undefined,
      true,
    );

    const declared = frameGraph.addPass({
      name: `${key}.${viewId}`,
      type: "compute",
      // Several bindings may write views of one texture: one write each.
      writes: [...new Set(handles)],
      uniforms: {
        uPass: {
          viewportSize: getPassViewportSize(frameGraph, renderView, outputs[0]),
          time: this.time,
        },
        ...uniforms,
        ...Object.fromEntries(
          writes.map(({ binding }, index) => [binding, outputs[index]!]),
        ),
      },
      renderView,
      command: { label: key, pipeline: pipeline as ComputePipeline, dispatch },
    });
    if (declared) publishOutputs(textures, writes, handles);

    return handles;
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

  /** Main pass attachments the enabled effects need. */
  postProcessingColorAttachments(cameraEntity: Entity): string[] {
    const names: string[] = [];
    for (const { colorAttachments } of this.enabledPostProcessingEffects(
      cameraEntity,
    )) {
      if (!colorAttachments) continue;
      names.push(
        ...(typeof colorAttachments === "function"
          ? colorAttachments(cameraEntity)
          : colorAttachments),
      );
    }
    return names;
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

      const scope: PassScope = {
        renderView,
        textures,
        prefix: effect.name,
        srgb: effect.srgb,
      };
      effect.declare({
        ...context,
        addRenderPass: (options) => this.addRenderPass(scope, options),
        addComputePass: (options) => this.addComputePass(scope, options),
      });
    }
  },
});
