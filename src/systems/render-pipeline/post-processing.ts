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
   * Frame graph stage the effect declares its passes at: `"postProcessing"`,
   * after the scene is fully drawn, unless it has to run earlier — ambient
   * occlusion consumed as a lighting input rather than a post-hoc multiply is
   * the case this exists for. Nothing else changes: it still reads and
   * publishes through the same register, so anything downstream picks up its
   * output by name without knowing when it ran.
   *
   * On the entry rather than the module, so the slot of an effect that is
   * switched off, and so never loaded, is still known.
   */
  stage: string;
  /**
   * Separate from the effect itself so a scene without bloom never downloads or
   * parses the bloom shaders. Written as a literal specifier rather than a
   * template, so a bundler can follow each one to exactly one chunk.
   */
  load: () => Promise<{ default: PostProcessingEffect }>;
  /**
   * Part of the chain itself, so it has no component key of its own and runs
   * whenever the camera has post-processing. Exposure, the tonemap and the
   * output opacity are not optional effects, they are what makes an image.
   */
  required?: boolean;
}

/**
 * The built-in chain, in the order effects run _within a stage_ — which stage
 * an effect runs at is its entry's.
 *
 * Closed, and deliberately so. The order is fixed because the image chain
 * genuinely is sequential — bloom feeds combine, combine feeds smaa, smaa feeds
 * final — and an effect from outside does not need an entry here: every effect
 * anchored at `"postProcessing"` opens a stage of its own just before it (see
 * {@link POST_PROCESSING_STAGES}), and the context handed to a stage callback
 * declares passes the way a built-in effect does. A stage per slot rather than
 * per sub-pass: the slots are fixed, the sub-passes are each effect's own.
 *
 * The middle of it is Unity HDRP's: resolve, then defocus, then smear, then
 * glare. What fixes the two depth-driven effects against each other is that
 * depth of field reads a circle of confusion per pixel, so it has to run while
 * the image still corresponds to the depth buffer — a smeared image no longer
 * does. Motion blur only compares depths along its sample line, which survives
 * a defocused image far better.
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

/**
 * The stage opened just before each effect anchored at `"postProcessing"`,
 * keyed by effect. Opened whether or not the effect is enabled, so a custom
 * effect can take the slot of a built-in one switched off.
 */
const EFFECT_STAGES = new Map(
  EFFECT_ORDER.flatMap(({ name, stage }) =>
    stage === "postProcessing" ? [[name, `${stage}.${name}`]] : [],
  ),
) as Map<string, PostProcessingStageName>;

/** The per-effect stages, in chain order. */
export const POST_PROCESSING_STAGES = [...EFFECT_STAGES.values()];

/** Prefixes `name` with an effect's, when declared from inside one. */
const scopedName = (prefix: string | undefined, name: string) =>
  prefix ? `${prefix}.${name}` : name;

/** One fullscreen pass, in the terms `PassDeclaration` already uses. */
export interface FullscreenPassOptions {
  /**
   * Unique within the effect, published as `"<effect>.<name>"`; from a stage
   * callback, the register key itself.
   */
  name: string;
  /** WGSL generator, same contract as the renderer shaders. */
  shader: (defines: Set<string>) => string;
  defines?: Set<string>;
  /**
   * WGSL `override` values. Part of the pipeline variant key, so a pass that
   * flips one gets its own pipeline rather than mutating a shared object whose
   * passes have not executed yet.
   */
  constants?: Record<string, number | boolean>;
  blend?: GPUBlendState;
  /**
   * Texture bound as `uTexture`. Defaults to the current `"color"`; `null`
   * binds nothing, for a shader that declares no `uTexture` — which is a read
   * edge the graph would otherwise carry for a sample that never happens.
   */
  source?: ResourceHandle | null;
  /** Where to draw. A texture is allocated when omitted. */
  target?: ResourceHandle;
  /**
   * Further colour attachments, at `@location(1)` onwards. Each is published
   * under `"<effect>.<name>"` from its own entry, so a reader asks for the
   * buffer it wants rather than for the pass that happened to write it.
   */
  targets?: { name: string; texture: ResourceHandle; clearValue?: GPUColor }[];
  /** Size of the allocated target. Defaults to the full viewport. */
  size?: number[];
  /**
   * Allocate this many mip levels on the target.
   *
   * For a later pass that samples the result at a varying rate: a tap standing
   * for more than one texel has to read the level whose texels are that size,
   * or it reports a point where it was asked about an area — which is what
   * turns a sparse gather into a picture of its own sample pattern.
   *
   * Filling them is the caller's, through `level` and `views`. A generic box
   * reduction is only correct for a texture that is all colour: anything
   * carrying a second quantity — a circle of confusion, a depth, a coverage —
   * needs a filter that knows what averaging it would mean.
   */
  mipLevelCount?: number;
  /** Mip level of the target to draw into. Defaults to 0. */
  level?: number;
  /**
   * Bindings resolved as a view of one mip or layer inside `execute`, rather
   * than as read edges like `uniforms`.
   *
   * What a pass filling a mip chain needs: it writes level N and samples level
   * N-1 of the same texture, and a handle may not be read and written by one
   * pass. The write-after-write edge against the previous level's pass is what
   * orders them instead. Resolved through the pass context, never
   * `createView()` — see `resolveView`.
   */
  views?: Record<string, { handle: ResourceHandle } & SubResourceView>;
  /** Format of the allocated target. Defaults to the effect's working format. */
  format?: GPUTextureFormat;
  uniforms?: PassUniforms;
  clearValue?: GPUColor;
  /**
   * Publish this output as `"color"`, making it the image every later pass
   * reads by default. Off unless set: most passes write data only their own
   * effect consumes — a visibility buffer, a bloom pyramid level, an edge mask
   * — and leave the image alone. The output is published under
   * `"<effect>.<name>"` either way.
   */
  chain?: boolean;
}

/** One dispatch, in the terms `PassDeclaration` already uses. */
export interface ComputePassOptions {
  /**
   * Unique within the effect, naming the pass `"<effect>.<name>"`; from a stage
   * callback, the name itself.
   */
  name: string;
  /** WGSL generator, same contract as the fullscreen shaders. */
  shader: (defines: Set<string>) => string;
  defines?: Set<string>;
  constants?: Record<string, number | boolean>;
  /** Workgroup counts. */
  dispatch: [number, number?, number?];
  /**
   * Resources the dispatch writes through a storage binding. Attachments are
   * writes already; these are not, so the graph only learns of them here — and
   * without them the target is culled and its usage flags lack
   * STORAGE_BINDING.
   */
  writes?: ResourceHandle[];
  uniforms?: PassUniforms;
  /**
   * Bindings that need a view of one mip or layer rather than the whole
   * texture, which is every storage-texture binding: a storage view is a single
   * level, so writing a mip chain means one binding per level. Resolved through
   * the pass context, never `createView()` — see `resolveView`.
   */
  views?: Record<string, { handle: ResourceHandle } & SubResourceView>;
}

export interface PostProcessingEffect {
  /**
   * Must match the entry's name: it is both the component key that switches the
   * effect on and the prefix its outputs are published under.
   */
  name: string;
  /**
   * Main pass outputs this effect samples, beyond the color chain — `"normal"`,
   * `"emissive"`, and whatever later ones exist.
   *
   * Declared here rather than in the pipeline so the requirement sits with the
   * code that reads it; the pipeline unions whatever the loaded effects ask
   * for. An output is an attachment on the main pass, so adding one relayouts
   * it and recompiles the material pipelines — which is why a function of the
   * component only suits an option that switches a feature, never a value
   * tweaked every frame.
   */
  outputs?: string[] | ((cameraEntity: Entity) => string[]);
  /** Outputs are display-referred from this effect onwards. */
  srgb?: boolean;
  /**
   * Declare the effect's passes, in order, through `context.pass`. Returning
   * without declaring any is how an effect sits the frame out — its inputs are
   * missing, or its settings amount to a no-op.
   */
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

/**
 * Stable identity for a shader generator, so two sub-passes sharing a name but
 * not a shader don't share a pipeline. Weak: a generator belongs to an effect
 * module, and a module that is never loaded again should not be held alive.
 */
const shaderIds = new WeakMap<object, number>();
let nextShaderId = 0;
const shaderId = (shader: object) =>
  shaderIds.getOrInsertComputed(shader, () => nextShaderId++);

/**
 * Pipeline variants kept before the least recently used is dropped. Generous:
 * the working set is one per sub-pass of every enabled effect, and the point is
 * to bound a slider dragged through its range, not to ration normal use.
 */
const PASS_PIPELINE_LIMIT = 128;

/** Where a pass draws and what it is called. */
export interface FullscreenPassScope {
  renderView: CameraRenderView;
  textures: RenderTextures;
  /**
   * Prefixes the pass name and the register key: the effect's name, inside
   * one.
   */
  prefix?: string;
  /** Allocate display-referred targets rather than HDR ones. */
  srgb?: boolean;
}

/**
 * Post-processing as frame graph passes.
 *
 * An effect is a function that declares passes, the same way the pipeline's own
 * modules do. `context.pass` carries what is genuinely shared — the pipeline
 * variant cache, the uniform block every shader binds, target allocation, and
 * publishing the result — and hands back the handle, so wiring one pass into
 * the next is a variable rather than a name looked up in the register.
 */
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
   * Pex-gpu keys compiled pipelines by descriptor identity, so each shader
   * variant needs one stable object for the lifetime of the system.
   *
   * Bounded, because `constants` carries slider-driven counts — sample counts,
   * spiral turns — and not just feature flags, so dragging one mints a variant
   * per value. pex-gpu holds its compiled pipelines in a WeakMap keyed by the
   * descriptor, so dropping the oldest here is what makes them collectable.
   */
  getPassPipeline(
    key: string,
    shader: (defines: Set<string>) => string,
    defines: Set<string>,
    constants: Record<string, number | boolean>,
    blend?: GPUBlendState,
    compute?: boolean,
  ) {
    // Two sub-passes can share a key and differ only in their shader — ssao's
    // "main" is the SAO or the GTAO generator depending on `type` — so the
    // function is part of the identity, not just the name it was declared under.
    const variantKey = `${key}|${shaderId(shader)}|${definesKey(defines)}|${constantsKey(constants)}|${blend ? JSON.stringify(blend) : ""}`;

    const existing = this.passPipelines.get(variantKey);
    if (existing) {
      // Re-inserting moves it to the end: a Map iterates in insertion order, so
      // the first key is the least recently used.
      this.passPipelines.delete(variantKey);
      this.passPipelines.set(variantKey, existing);
      return existing;
    }

    const source = shader(defines);
    // WGSL `override ...: bool` constants are authored as JS booleans; pex-gpu's
    // `constants` is Record<string, number> (GPUPipelineConstantValue is a
    // `double`), so coerce here rather than lean on the browser's WebIDL
    // ToNumber() conversion to do it for us.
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

  /**
   * Declare one fullscreen pass, returning what it wrote: `context.pass`, for
   * built-in effects and stage callbacks alike, so an injected pass costs no
   * more to write than a built-in one.
   *
   * Publishing the result as `"color"` (via `chain`) is what splices it into
   * the image; nothing downstream has to be told it exists.
   */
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

    const output =
      target ??
      frameGraph.createTexture({
        label: `${key}_${viewId}`,
        width: Math.max(1, Math.trunc(size[0]!)),
        height: Math.max(1, Math.trunc(size[1]!)),
        format: format ?? (srgb ? "rgba8unorm-srgb" : "rgba16float"),
        ...(mipped && { mipLevelCount }),
      });

    const input = source === undefined ? textures.get("color") : source;

    const textureSize = (handle: ResourceHandle): number[] | undefined => {
      const descriptor = frameGraph.describe(handle);
      return descriptor && isTextureDescriptor(descriptor)
        ? [descriptor.width, descriptor.height]
        : undefined;
    };

    // Both grids come from the graph, not from `size`: `size` is only consulted
    // when this pass allocates, so it describes neither a target that was handed
    // in nor the source being sampled.
    const targetSize = textureSize(output) ?? size;
    const sourceSize = (input && textureSize(input)) ?? targetSize;

    // Handle-valued uniforms become read edges and are swapped for physical
    // textures before execute runs, so nothing here declares dependencies twice.
    // Only the chain input is bound for every pass; a pass binds the
    // depth/normal/emissive textures it actually reads itself, so it doesn't hold
    // alive what it never samples.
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

    // Dropped by an override: publishing would point readers, `"color"`
    // included, at a texture nothing writes, where the override meant the
    // image to carry on from whatever was published before.
    if (!declared) return output;

    textures.set(key, output);
    for (const target of targets ?? []) {
      textures.set(scopedName(prefix, target.name), target.texture);
    }
    if (chain) textures.set("color", output);

    return output;
  },

  /**
   * Declare one compute dispatch, on the same terms a fullscreen pass gets: the
   * same pipeline cache, the same uniform block, the same naming.
   *
   * Nothing is returned — a dispatch writes through storage bindings the caller
   * already holds handles to, so there is no output to hand back. Those handles
   * must be listed in `writes`: they are not attachments, so the graph has no
   * other way to learn the pass produces them, and without it the pass is
   * culled and its targets never gain STORAGE_BINDING.
   */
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
   * module has not arrived.
   *
   * Loading starts here, so whichever question is asked first is also what
   * fetches. An effect switched on this frame therefore contributes from the
   * next one, which costs nothing: its passes are a frame behind for the same
   * reason, and an effect whose inputs are missing sits the frame out anyway.
   */
  *enabledPostProcessingEffects(
    cameraEntity: Entity,
  ): Generator<PostProcessingEffect> {
    for (const entry of enabledEffectEntries(cameraEntity)) {
      // Never awaited. The caller's frame segment acquired the swapchain
      // texture when it opened, and a module fetch is long enough for the
      // browser to present in the meantime — which destroys that texture and
      // takes the whole command buffer with it, bakes included. That failure is
      // invisible and permanent: the sky and reflection probe bake once, into
      // the frame this would have straddled, and clear their dirty flags either
      // way.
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
   * The enabled effects grouped by the stage they declare at, so the pipeline
   * looks up rather than rescanning the chain at every boundary — and can see,
   * before opening any of them, that something is anchored at a stage which is
   * conditional. An effect at `"prePass"` is asking for a pre-pass, not just
   * for a place in the frame.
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
   * Declare the effects anchored at `stage`, in chain order, at the point in
   * the frame reached now. Opens each effect's own stage just before it, so
   * external callbacks there run before the effect and see the image it is
   * about to read.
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
