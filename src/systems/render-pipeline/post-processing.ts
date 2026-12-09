import { NAMESPACE } from "../../utils.js";
import type { GpuContext } from "pex-gpu";
import type { SystemOptions } from "../../types.js";
import type { Entity } from "../../entity.js";
import type {
  RenderPipelineSystem,
  RenderViewContext,
} from "./render-pipeline.js";

/** The members this module mixes into the render pipeline system. */
export interface PostProcessingMethods {
  /** `null` marks an effect whose module failed to load, so it is not retried. */
  postProcessingEffects: Map<string, PostProcessingEffect | null>;
  postProcessingLoading: Map<string, Promise<void>>;
  loadPostProcessingEffect(entry: {
    name: string;
    load: () => Promise<{ default: PostProcessingEffect }>;
  }): Promise<void> | undefined;
  /**
   * Append the pending loads of the effects enabled on `cameraEntity`, and of
   * their assets, to `pending`, or to a new array on the first one. `undefined`
   * when nothing is pending.
   */
  loadPostProcessing(
    cameraEntity: Entity,
    pending?: Promise<unknown>[],
  ): Promise<unknown>[] | undefined;
  enabledPostProcessingEffects(
    cameraEntity: Entity,
  ): Generator<PostProcessingEffect>;
  postProcessingColorAttachments(cameraEntity: Entity): string[];
  postProcessingEffectsByStage(
    cameraEntity: Entity,
  ): Map<string, PostProcessingEffect[]>;
  renderPostProcessing(
    stage: string,
    context: RenderViewContext,
    effects: PostProcessingEffect[] | undefined,
  ): void;
}

/**
 * A built-in effect module, fetched on demand.
 *
 * @internal
 */
export interface EffectModule {
  default: PostProcessingEffect;
}

/**
 * One entry in the built-in chain: what turns it on, and how to fetch it.
 *
 * @internal
 */
export interface EffectEntry {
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
  load: () => Promise<EffectModule>;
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
 *
 * @internal
 */
export const EFFECT_ORDER = [
  {
    name: "ssao",
    stage: "prePass",
    load: (): Promise<EffectModule> => import("./post-processing/ssao.js"),
  },
  {
    name: "taa",
    stage: "postProcessing",
    load: (): Promise<EffectModule> => import("./post-processing/taa.js"),
  },
  {
    name: "dof",
    stage: "postProcessing",
    load: (): Promise<EffectModule> => import("./post-processing/dof.js"),
  },
  {
    name: "motionBlur",
    stage: "postProcessing",
    load: (): Promise<EffectModule> =>
      import("./post-processing/motion-blur.js"),
  },
  {
    name: "bloom",
    stage: "postProcessing",
    load: (): Promise<EffectModule> => import("./post-processing/bloom.js"),
  },
  {
    name: "lensFlare",
    stage: "postProcessing",
    load: (): Promise<EffectModule> =>
      import("./post-processing/lens-flare.js"),
  },
  {
    name: "combine",
    stage: "postProcessing",
    load: (): Promise<EffectModule> => import("./post-processing/combine.js"),
    required: true,
  },
  {
    name: "smaa",
    stage: "postProcessing",
    load: (): Promise<EffectModule> => import("./post-processing/smaa.js"),
  },
  {
    name: "final",
    stage: "postProcessing",
    load: (): Promise<EffectModule> => import("./post-processing/final.js"),
    required: true,
  },
] as const satisfies readonly EffectEntry[];

const EFFECT_ENTRIES = new Map<string, EffectEntry>(
  EFFECT_ORDER.map((entry) => [entry.name, entry]),
);

/** The stage entered before each built-in effect anchored at `postProcessing`. */
export type PostProcessingStageName = `postProcessing.${Extract<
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

export interface PostProcessingEffect {
  /** The entry's name: the component key. */
  name: string;
  /**
   * Main pass attachments this effect samples beyond `"color"`. Adding one
   * recompiles material pipelines, so a function suits a feature switch only.
   */
  colorAttachments?: string[] | ((cameraEntity: Entity) => string[]);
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

/**
 * Post-processing as frame graph passes.
 *
 * @internal
 */
export default ({
  ctx,
  frameGraph,
  // eslint-disable-next-line sonarjs/no-useless-intersection -- ThisType types `this`, it has no members by design
}: SystemOptions): PostProcessingMethods & ThisType<RenderPipelineSystem> => ({
  postProcessingEffects: new Map<string, PostProcessingEffect | null>(),
  postProcessingLoading: new Map<string, Promise<void>>(),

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
    // `effects` is in chain order too, so one cursor walks both.
    let next = 0;
    for (const entry of EFFECT_ORDER) {
      if (entry.stage !== stage) continue;

      const effectStage = EFFECT_STAGES.get(entry.name);
      if (effectStage) frameGraph.stage(effectStage, context);

      const effect = effects?.[next];
      if (effect?.name !== entry.name) continue;
      next++;

      effect.declare(context);
    }
  },
});
