import { createSampler, isGpuTexture } from "pex-gpu";
import { toLinear } from "pex-color";

import shadowMappingPipelineMethods from "./shadow-mapping.js";
import postProcessingPipelineMethods, {
  POST_PROCESSING_STAGES,
} from "./post-processing.js";
import renderViewPassMethods, {
  declareGaussianPyramid,
} from "./render-view-passes.js";
import cullingPipelineMethods from "./culling.js";
import sortingPipelineMethods, { getTransmissionLayers } from "./sorting.js";
import { SCENE_OUTPUT_MEMBERS } from "../../shaders/wgsl.js";
import { blitShader } from "../../shaders/blit.js";
import { grabPassShader } from "../../shaders/grab-pass.js";
import { depthResolveShader } from "../../shaders/depth-resolve.js";
import { RenderTextures } from "./render-textures.js";
import {
  DEFAULT_DISPLAY,
  getCanvasGamut,
  resolveDisplayOutput,
} from "./display.js";
import { toResourceHandle } from "../../frame-graph/handles.js";
import { getDefaultViewport, getSkyboxEnvMap, mapValues } from "../../utils.js";
import type { GpuTexture, GpuTextureView, RenderPipeline } from "pex-gpu";
import type {
  CameraRenderView,
  RenderView,
  RendererPassOptions,
  RendererStage,
  RendererSystem,
  ShadowCastingLightComponentOptions,
  SystemLoad,
  SystemOptions,
} from "../../types.js";
import type {
  ColorAttachmentDeclaration,
  DepthStencilAttachmentDeclaration,
  ResourceHandle,
  TextureViewHandle,
} from "../../frame-graph/types.js";
import type { Entity } from "../../entity.js";
import type { FragmentOutputs } from "../../shaders/wgsl.js";
import type { Gamut } from "../../shaders/gamut.js";
import type { Display, DisplayOutput } from "./display.js";
import type { LightShadow, ShadowMappingMethods } from "./shadow-mapping.js";
import type { ReflectionProbeCache } from "../reflection-probe.js";
import type { FrameContext, Samplers } from "../../render-engine.js";
import type {
  ComputePassOptions,
  RenderPassOptions,
  RenderViewPassMethods,
} from "./render-view-passes.js";
import type { PostProcessingMethods } from "./post-processing.js";
import type { CullingMethods } from "./culling.js";
import type { SortingMethods } from "./sorting.js";

/** One mesh pass' inputs, as the pipeline hands them to `drawMeshes`. */
export interface DrawMeshesOptions {
  renderers: RendererSystem[];
  renderView: RenderView;
  entitiesInView: Entity[];
  /** The pass' extra fragment outputs, beyond colour. */
  outputs?: FragmentOutputs | undefined;
  msaa?: boolean | undefined;
  shadowMappingLight?: ShadowCastingLightComponentOptions | undefined;
  lightShadow?: LightShadow | undefined;
  shadowScope?: string | undefined;
  transparent?: boolean | undefined;
  transmitted?: boolean | undefined;
  cullMode?: GPUCullMode | undefined;
  textures?: Record<string, GpuTexture | GpuTextureView> | undefined;
  prePass?: boolean | undefined;
  reflectionProbe?: ReflectionProbeCache | undefined;
}

/** Per-frame values the render engine threads into one camera's pipeline pass. */
export interface RenderPipelineUpdateOptions {
  time?: number | undefined;
  frameIndex?: number | undefined;
  renderers?: RendererSystem[] | undefined;
  renderView?: CameraRenderView | undefined;
  display?: Display | undefined;
}

/** The render pipeline system's own state and top-level orchestration. */
export interface RenderPipelineCore {
  type: string;
  time: number;
  /** Frames rendered, from the engine. Indexes every per-frame sequence. */
  frameIndex: number;
  debug: boolean;
  debugRender: string;
  reversibleToneMap: boolean;
  /** Draw depth (+ normal) before shading. See render-pipeline.ts. */
  depthPrePass: boolean;
  transmissionLayers: number;
  samplers: Samplers;
  blitPipelines: Map<string, RenderPipeline>;
  /** Resolve the depth buffer under MSAA so effects can sample it. */
  depthResolve: boolean;
  /** Main pass attachments every view gets. `"color"` and `"depth"` always. */
  colorAttachments: Set<string>;
  colorFormat: GPUTextureFormat;
  depthFormat: GPUTextureFormat;
  /** Per-attachment format overrides, for attachments not holding colour. */
  colorAttachmentFormats: Record<string, GPUTextureFormat>;

  getBlitPipeline(gamut: Gamut): RenderPipeline;
  drawMeshes(options: DrawMeshesOptions): void;
  update(
    entities: Entity[],
    options?: RenderPipelineUpdateOptions,
  ): Record<string, ResourceHandle>;
  load: SystemLoad;
  dispose(entities?: Entity[]): void;
}

/**
 * Context of the `colorAttachments` stage: what the main pass should produce
 * for one view, before any of it has been allocated.
 *
 * A module joins the frame at an injection point, but the attachments it wants
 * to read have to exist before the pass that writes them is declared — earlier
 * than any stage that hands over {@link RenderTextures}. Adding a name here is
 * how anything outside the pipeline asks for one.
 *
 * Union only: there is no way to withdraw a name another module asked for. Each
 * name is an attachment on the main pass, so the set changing relayouts it and
 * recompiles every material pipeline — a requirement that flickers frame to
 * frame is far more expensive than one that is simply always on.
 *
 * `"scene"` is the exception, written by combine: the image with fog, bloom,
 * lens flare and exposure, before the tone map, in linear Rec.709.
 */
export interface ColorAttachmentsContext extends FrameContext {
  renderView: CameraRenderView;
  /** Add a name to request it. `"color"` and `"depth"` are always present. */
  colorAttachments: Set<string>;
}

/**
 * Context of every per-view stage after `colorAttachments`, and of each
 * built-in effect.
 */
export interface RenderViewContext extends FrameContext {
  renderView: CameraRenderView;
  /**
   * The frame's images: `"color"`, the main pass attachments (`"depth"`,
   * `"normal"`, `"emissive"`) and whatever passes published so far.
   */
  textures: RenderTextures;
  /** `renderEngine.display`, resolved for this view. */
  displayOutput: DisplayOutput;
  /** @internal */
  sceneRequested: boolean;
  /**
   * Declare one fullscreen triangle pass. Returns each color attachment as
   * written, allocated ones as their handle; only `publish` puts it in the
   * register.
   */
  addRenderPass: (
    options: RenderPassOptions,
  ) => (ResourceHandle | TextureViewHandle)[];
  /**
   * Declare one dispatch. Returns each storage texture as written, in the form
   * readers sample: an allocated `-srgb` one as its `-srgb` view.
   */
  addComputePass: (
    options: ComputePassOptions,
  ) => (ResourceHandle | TextureViewHandle)[];
}

/** Each render pipeline stage, with the context its callbacks receive. */
export type RenderPipelineStages = {
  [K in (typeof RENDER_PIPELINE_STAGES)[number]]: K extends "colorAttachments"
    ? ColorAttachmentsContext
    : RenderViewContext;
};

/**
 * The render-pipeline-system object built in
 * systems/render-pipeline/render-pipeline.ts by spreading
 * RenderViewPassMethods, ShadowMappingMethods, PostProcessingMethods,
 * CullingMethods and SortingMethods into one literal alongside
 * RenderPipelineCore. Declared once here rather than in any single one of those
 * files because each calls back into members another one contributes (a shadow
 * pass calls `drawMeshes`, post-processing reads `time`): a contributor types
 * its return as its own slice (e.g. `ShadowMappingMethods`) intersected with
 * `ThisType<RenderPipelineSystem>`, so `this` resolves across all of them
 * instead of being typed from that one file's own object literal alone.
 */
export type RenderPipelineSystem = RenderPipelineCore &
  RenderViewPassMethods &
  ShadowMappingMethods &
  PostProcessingMethods &
  CullingMethods &
  SortingMethods;

// A "premultiplied" canvas expects encode(rgb) * a. Blending multiplies after
// the shader has encoded; doing it in linear would give encode(rgb * a).
const PREMULTIPLY_BLEND: GPUBlendState = {
  color: { srcFactor: "src-alpha", dstFactor: "zero" },
  alpha: { srcFactor: "one", dstFactor: "zero" },
};

const SCENE_IMAGE = "scene";

const MSAA_SAMPLE_COUNT = 4;

// One generator, so the pass pipeline cache holds one variant.
const msaaDepthResolveShader = () => depthResolveShader(MSAA_SAMPLE_COUNT);

/**
 * The stages the pipeline enters per view, in order. Each is entered whether or
 * not the work after it happens, except `prePass`: depth complete before
 * shading only exists with a pre-pass.
 */
export const RENDER_PIPELINE_STAGES = [
  "colorAttachments",
  "lights",
  "prePass",
  "opaque",
  "transparent",
  "transmission",
  "postProcessing",
  ...POST_PROCESSING_STAGES,
  "blit",
] as const;

/**
 * Adds:
 *
 * - "_shadows" to light components: one LightShadow per camera layer, holding the
 *   fitted frustum, the bucket slot the shader samples and the map
 */
export default ({ ctx, frameGraph }: SystemOptions): RenderPipelineSystem => ({
  type: "render-pipeline-system",
  time: 0,
  frameIndex: 0,
  debug: false,
  debugRender: "",
  reversibleToneMap: false,

  samplers: {
    linear: createSampler(ctx, { filter: "linear" }),
    nearest: createSampler(ctx, { filter: "nearest" }),
    linearRepeat: createSampler(ctx, {
      filter: "linear",
      addressMode: "repeat",
    }),
  },

  // Stable descriptors: pex-gpu caches compiled pipelines by identity.
  blitPipelines: new Map<string, RenderPipeline>(),
  /**
   * Resolve the depth buffer under MSAA so it can be sampled. Off, depth
   * readers sit out the frame.
   */
  // TODO(dmnsgn): default to true once the MSAA scene pass GPU hang is fixed.
  depthResolve: false,

  /**
   * Rejects hidden fragments before shading, and lets ambient occlusion be a
   * shading input. Off by default: a net loss with little overdraw.
   */
  depthPrePass: false,

  /**
   * Grabs transmission is split into, so nearer glass refracts the glass behind
   * it. Each costs a grab and a Gaussian pyramid.
   */
  transmissionLayers: 1,

  /** Always produced. Effects add to it — "normal", "emissive". */
  colorAttachments: new Set(["color", "depth"]),
  colorFormat: "rgba16float",
  /** Float, so reversed-Z has precision near 0. */
  depthFormat: "depth32float",
  /** Attachments not holding colour. Motion vectors are signed, so not UNORM. */
  colorAttachmentFormats: {
    velocity: "rg16float",
    responsive: "r8unorm",
  },

  ...renderViewPassMethods({ ctx, frameGraph }),
  ...shadowMappingPipelineMethods({ frameGraph }),
  ...postProcessingPipelineMethods({ ctx, frameGraph }),
  ...cullingPipelineMethods(),
  ...sortingPipelineMethods(),

  getBlitPipeline(gamut: Gamut) {
    const canvasGamut = getCanvasGamut(ctx);
    const premultiplied = ctx.alphaMode === "premultiplied";
    return this.blitPipelines.getOrInsertComputed(
      `${gamut}|${canvasGamut}|${premultiplied}`,
      () => ({
        shader: blitShader(gamut, canvasGamut),
        ...(premultiplied && { blend: PREMULTIPLY_BLEND }),
        depthWriteEnabled: false,
      }),
    );
  },

  /** Dispatch one pass' draws to every renderer implementing its entry point. */
  drawMeshes({
    renderers,
    renderView,
    outputs = {},
    msaa,
    entitiesInView,
    shadowMappingLight,
    lightShadow,
    shadowScope,
    transparent,
    transmitted,
    cullMode,
    textures,
    prePass,
    reflectionProbe,
  }: DrawMeshesOptions) {
    const options = {
      frameIndex: this.frameIndex,
      outputs,
      // Two different things, and conflating them hides one: whether the
      // attachment is multisampled — which decides coverage-based alpha
      // testing — and whether the scene is tone mapped for a reversible
      // resolve, which is an opt-in on top of it.
      multisampled: msaa,
      msaa: this.reversibleToneMap && msaa,
      textures,
      reflectionProbe,
      shadowScope,
    };

    const draw = (
      method: RendererStage,
      entities: Entity[],
      passOptions: RendererPassOptions,
    ) => {
      for (let i = 0; i < renderers.length; i++) {
        renderers[i]![method]?.(renderView, entities, passOptions);
      }
    };

    if (shadowMappingLight) {
      return draw("renderShadow", entitiesInView, {
        ...options,
        shadowMappingLight,
        lightShadow,
      });
    }

    const visible = this.cullEntities(entitiesInView, renderView.camera);

    if (prePass) {
      return draw("renderPrePass", visible, {
        outputs,
        // Decides whether a cutout resolves as coverage, so it has to reach the
        // pass that lays the depth down, not just the one that shades it.
        multisampled: msaa,
        frameIndex: this.frameIndex,
      });
    }

    if (transparent) return draw("renderTransparent", visible, options);

    draw("renderOpaque", visible, { ...options, transmitted, cullMode });
    if (!transmitted) draw("renderBackground", entitiesInView, options);
  },

  load(entities: Entity[]) {
    let pending: Promise<unknown>[] | undefined;
    for (const entity of entities) {
      if (entity.camera) pending = this.loadPostProcessing(entity, pending);
    }
    return pending && Promise.allSettled(pending);
  },

  update(entities: Entity[], options: RenderPipelineUpdateOptions = {}) {
    const {
      time = 0,
      frameIndex = 0,
      renderers = [],
      display = DEFAULT_DISPLAY,
    } = options;

    this.time = time;
    this.frameIndex = frameIndex;

    // Without a view, the first camera in the scene draws to the whole canvas.
    const renderView =
      options.renderView ??
      (() => {
        const entity = entities.find((entity) => entity.camera)!;
        return {
          cameraEntity: entity,
          camera: entity.camera!,
          viewport: getDefaultViewport(ctx),
        };
      })();

    const { camera } = renderView;
    const { cameraEntity } = renderView;
    const width = renderView.viewport[2];
    const height = renderView.viewport[3];
    const { postProcessing } = cameraEntity;
    const viewId = cameraEntity.id;

    const frame: FrameContext = {
      ctx,
      frameGraph,
      time,
      frameIndex,
      samplers: this.samplers,
    };

    // The pipeline's own, what enabled effects sample, and what the
    // "colorAttachments" stage adds before anything is allocated.
    const colorAttachments = new Set<string>(this.colorAttachments);
    for (const name of this.postProcessingColorAttachments(cameraEntity)) {
      colorAttachments.add(name);
    }
    frameGraph.stage("colorAttachments", {
      ...frame,
      colorAttachments,
      renderView,
    });
    const sceneRequested = colorAttachments.delete(SCENE_IMAGE);

    // TAA supersedes MSAA: its history is single-sample and WebGPU can't load
    // it back into a multisampled attachment.
    const useTAA = !!postProcessing?.taa;

    // WebGPU only guarantees 1 and 4; anything else fails texture creation and
    // then cascades through every pipeline and bind group built against it.
    const requestedSampleCount =
      (useTAA ? 1 : postProcessing?.msaa?.sampleCount) ?? 1;
    const sampleCount = requestedSampleCount > 1 ? MSAA_SAMPLE_COUNT : 1;
    const msaa = sampleCount > 1;

    const renderPassView: CameraRenderView = {
      ...renderView,
      viewport: [0, 0, width, height],
    };
    const textures = new RenderTextures(frameGraph, renderPassView);

    if (requestedSampleCount > 1 && requestedSampleCount !== sampleCount) {
      textures.report(
        `msaa.sampleCount ${requestedSampleCount} is not a supported sample count — using ${sampleCount}.`,
      );
    }

    if (useTAA && (postProcessing?.msaa?.sampleCount ?? 0) > 1) {
      textures.report(
        'both "taa" and "msaa" are enabled. Temporal antialiasing supersedes multisampling — rendering single-sample.',
      );
    }

    // Ordered by `SCENE_OUTPUT_MEMBERS`: shaders number `@location`s from it,
    // and a location selects the attachment at the same index.
    const sceneOutputs = SCENE_OUTPUT_MEMBERS.map(({ name }) => name);
    const attachmentNames = [
      "color",
      ...sceneOutputs.filter((name) => colorAttachments.has(name)),
      // Added at the "colorAttachments" stage: an external renderer numbers its
      // own.
      ...colorAttachments.difference(
        new Set(["color", "depth", ...sceneOutputs]),
      ),
    ];

    const attachmentTextures: Record<string, ResourceHandle> = {};
    const msaaAttachmentTextures: Record<string, ResourceHandle> = {};
    for (const name of attachmentNames) {
      const descriptor = {
        width,
        height,
        format: this.colorAttachmentFormats[name] ?? this.colorFormat,
      };
      attachmentTextures[name] = frameGraph.createTexture({
        label: `renderPipeline.${name}.${viewId}`,
        ...descriptor,
      });
      textures.set(name, attachmentTextures[name]);

      if (msaa) {
        msaaAttachmentTextures[name] = frameGraph.createTexture({
          label: `renderPipeline.${name}MSAA.${viewId}`,
          ...descriptor,
          sampleCount,
        });
      }
    }

    // WebGPU has no depth resolve target: under MSAA this stays multisampled.
    let depthTexture: ResourceHandle | undefined;
    if (colorAttachments.has("depth")) {
      depthTexture = frameGraph.createTexture({
        label: `renderPipelineDepth${msaa ? "MSAA" : ""}.${viewId}`,
        width,
        height,
        format: this.depthFormat,
        ...(msaa && { sampleCount }),
      });
      textures.set("depth", depthTexture);
    }

    frameGraph.blackboard.set(`renderTextures.${viewId}`, textures);

    // Resolved per pass so a mid-scene republish is drawn into. Not under MSAA:
    // a single-sample image can't be loaded back into the multisampled one.
    const colorAttachment = (name: string): ColorAttachmentDeclaration => {
      const attachmentTexture = attachmentTextures[name]!;
      const published = textures.get(name) ?? attachmentTexture;
      if (!msaa) return { texture: published };

      if (published !== attachmentTexture) {
        textures.report(
          `"${name}" was republished as ${textures.explain(published)} while the scene passes were still drawing, which MSAA cannot pick up. Move the pass to a stage after them, or turn MSAA off.`,
        );
      }
      return {
        texture: msaaAttachmentTextures[name]!,
        resolveTarget: attachmentTexture,
      };
    };
    const depthStencilAttachment = (): DepthStencilAttachmentDeclaration => ({
      texture: depthTexture!,
    });

    // Single-sample depth for readers under MSAA, declared where depth is first
    // complete.
    const declareDepthResolve = () => {
      if (!msaa || !depthTexture || !this.depthResolve) return;

      const resolved = frameGraph.createTexture({
        label: `renderPipelineDepthResolved.${viewId}`,
        width,
        height,
        format: this.depthFormat,
      });

      this.addRenderPass(
        { renderView: renderPassView, textures },
        {
          name: "depthResolve",
          shader: msaaDepthResolveShader,
          uniforms: { uDepthTexture: depthTexture },
          colorAttachments: [],
          // The multisampled original stays reachable for readers accepting
          // it.
          depthStencilAttachment: {
            texture: resolved,
            depthClearValue: 0,
            publish: "depth",
          },
          // Writes @builtin(frag_depth) over the whole target, so the test only
          // has to let every fragment through.
          depthWriteEnabled: true,
          depthCompare: "always",
        },
      );
    };

    const layer = cameraEntity._layer;

    const context: RenderViewContext = {
      ...frame,
      renderView: renderPassView,
      textures,
      displayOutput: resolveDisplayOutput(ctx, display),
      sceneRequested,
      addRenderPass: (options) =>
        this.addRenderPass({ renderView: renderPassView, textures }, options),
      addComputePass: (options) =>
        this.addComputePass({ renderView: renderPassView, textures }, options),
    };

    // Callbacks run before the effects anchored there, so effects see what they
    // published.
    const effectsByStage = this.postProcessingEffectsByStage(cameraEntity);

    const enterStage = (
      name: Exclude<keyof RenderPipelineStages, "colorAttachments">,
    ) => {
      frameGraph.stage(name, context);
      this.renderPostProcessing(name, context, effectsByStage.get(name));
      // What is left at the end names a stage never entered.
      effectsByStage.delete(name);
    };

    enterStage("lights");

    // An entity without a layer belongs to every view; a camera with one sees
    // only those plus its own.
    const entitiesInView = entities.filter(
      layer
        ? (entity) => !entity._layer || entity._layer === layer
        : (entity) => !entity._layer,
    );

    // Declared once per frame and shared by every camera looking at the same
    // layer, since a shadow map depends on the light and the scene only.
    const { shadowMaps } = this.declareShadowMaps(
      entitiesInView,
      renderers,
      layer,
    );

    // What the scene passes light with, resolved once per view rather than once
    // per renderer per pass. Importing is interned per frame, so these are the
    // same nodes the skybox and probe systems wrote when they declared their
    // bakes — which is what turns them into read edges on the passes below.
    const environmentReads: ResourceHandle[] = [];
    let reflectionProbe;
    for (const entity of entitiesInView) {
      const envMap = entity.skybox && getSkyboxEnvMap(entity.skybox);
      if (envMap) {
        environmentReads.push(
          frameGraph.importTexture(envMap, `skyboxEnvMap.${entity.id}`),
        );
      }

      // Only the probe the renderers pick: the first in view, as they read it.
      if (entity._reflectionProbe && !reflectionProbe) {
        reflectionProbe = entity._reflectionProbe;
        environmentReads.push(
          frameGraph.importTexture(
            reflectionProbe.specularTexture,
            `reflectionProbeSpecular.${entity.id}`,
          ),
          frameGraph.importBuffer(
            reflectionProbe.irradianceCoefficients,
            `reflectionProbeIrradiance.${entity.id}`,
          ),
        );
      }
    }

    const drawMeshOptions = {
      renderers,
      renderView,
      msaa,
      entitiesInView,
      shadowScope: layer ?? "",
      transparent: false,
      transmitted: false,
      reflectionProbe,
    };

    // `outputs` is both the attachment list and what shaders number their
    // `@location`s from. Renderer `inputs` resolve here to become read edges.
    const scenePass = (
      name: string,
      passOptions: Omit<DrawMeshesOptions, "outputs" | "textures">,
      {
        outputs = {
          color: attachmentTextures.color!,
          ...(attachmentTextures.responsive && {
            responsive: attachmentTextures.responsive,
          }),
        },
        clearValue,
        depthClearValue,
      }: {
        outputs?: Record<string, ResourceHandle>;
        clearValue?: number[];
        depthClearValue?: number;
      } = {},
    ) => {
      const inputs: Record<string, ResourceHandle | TextureViewHandle> = {};
      for (const renderer of renderers) {
        for (const input of renderer.inputs?.(passOptions) ?? []) {
          const handle = textures.get(input);
          if (handle) inputs[input] = handle;
        }
      }

      frameGraph.addPass({
        name: `${name}.${viewId}`,
        colorAttachments: Object.keys(outputs).map((output, index) => ({
          ...colorAttachment(output),
          ...(index === 0 && clearValue && { clearValue }),
        })),
        ...(depthTexture && {
          depthStencilAttachment: {
            ...depthStencilAttachment(),
            ...(depthClearValue !== undefined && { depthClearValue }),
          },
        }),
        reads: [
          ...shadowMaps,
          ...environmentReads,
          ...Object.values(inputs).map(toResourceHandle),
        ],
        renderView: renderPassView,
        execute: ({ resolveTexture }) => {
          this.drawMeshes({
            ...passOptions,
            outputs,
            textures: mapValues(inputs, resolveTexture),
          });
        },
      });
    };

    // An effect at "prePass" needs geometry drawn first. TAA doesn't: the main
    // pass writes depth and motion vectors either way.
    const usePrePass =
      (this.depthPrePass || effectsByStage.has("prePass")) && !!depthTexture;

    // The one attachment a pre-pass can write, and only when the frame has one
    // to write into. What the main pass then leaves out of its own outputs.
    const prePassOutputs =
      usePrePass && attachmentTextures.normal
        ? { normal: attachmentTextures.normal }
        : {};
    const prePassNormal = !!prePassOutputs.normal;

    const mainOutputs = prePassNormal
      ? Object.fromEntries(
          Object.entries(attachmentTextures).filter(
            ([name]) => name !== "normal",
          ),
        )
      : attachmentTextures;

    if (usePrePass) {
      frameGraph.addPass({
        name: `depthPrePass.${viewId}`,
        colorAttachments: prePassNormal ? [colorAttachment("normal")] : [],
        depthStencilAttachment: {
          ...depthStencilAttachment(),
          depthClearValue: 0,
        },
        renderView: renderPassView,
        execute: () => {
          this.drawMeshes({
            ...drawMeshOptions,
            prePass: true,
            outputs: prePassOutputs,
          });
        },
      });

      declareDepthResolve();

      enterStage("prePass");
    }

    enterStage("opaque");

    scenePass("opaque", drawMeshOptions, {
      outputs: mainOutputs,
      clearValue: toLinear(camera.backgroundColor),
      // The pre-pass already cleared it; loading what it wrote is what lets the
      // depth test reject before the fragment shader runs.
      ...(!usePrePass && { depthClearValue: 0 }),
    });

    // Without a pre-pass this is the first point depth is complete.
    if (!usePrePass) declareDepthResolve();

    // Sorted once: the transparent and transmission passes draw in list order.
    const sorted = this.sortEntities(
      this.cullEntities(entitiesInView, camera).filter(
        (entity) => entity.material?.blend || entity.material?.transmission,
      ),
      camera,
    );
    const transmission = getTransmissionLayers(sorted, this.transmissionLayers);

    // Lights, probes and the rest, which the renderers filter out of the draws.
    const sortedSet = new Set(sorted);
    const others = entitiesInView.filter((entity) => !sortedSet.has(entity));
    const getPassEntities = (group: Entity[]) => [...others, ...group];

    enterStage("transparent");

    if (transmission.transparents.length) {
      scenePass("transparent", {
        ...drawMeshOptions,
        transparent: true,
        entitiesInView: getPassEntities(transmission.transparents),
      });
    }

    enterStage("transmission");

    if (transmission.layers.length) {
      const mipLevelCount = 1 + Math.floor(Math.log2(Math.max(width, height)));

      const grabPass = (name: string) => {
        // Single-sample only: under MSAA without a depth resolve, refraction
        // blurs as if the background were distant.
        const depth = textures.get("depth");

        const defines = new Set<string>();
        if (depth) defines.add("USE_DEPTH");
        if (camera.projection === "orthographic") defines.add("ORTHOGRAPHIC");

        const [grab] = context.addRenderPass({
          name,
          shader: grabPassShader,
          defines,
          uniforms: {
            uTexture: textures.get("color")!,
            ...(depth && { uDepthTexture: depth }),
          },
          colorAttachments: [
            {
              texture: { format: this.colorFormat, mipLevelCount },
              // Republished per grab, so the pass declared next picks up the
              // image as of that point rather than the one the previous grab
              // left behind.
              publish: "transmission.grab",
            },
          ],
        });

        declareGaussianPyramid(context, toResourceHandle(grab!), name);
      };

      transmission.layers.forEach(({ transmitted, transparents }, index) => {
        const suffix = index ? `[${index}]` : "";
        const layerOptions = {
          ...drawMeshOptions,
          transmitted: true,
          entitiesInView: getPassEntities(transmitted),
        };
        const hasBackTransmitted = transmitted.some(
          (entity) => entity.material!.cullMode === "none",
        );

        grabPass(`grab${suffix}`);

        // Back faces first, against their own grab: a double-sided transmissive
        // surface refracts what is behind it, which includes its own far side.
        if (hasBackTransmitted) {
          scenePass(`transmissionBack${suffix}`, {
            ...layerOptions,
            cullMode: "front",
          });
          grabPass(`grabTransmissionBack${suffix}`);
        }

        scenePass(`transmissionFront${suffix}`, {
          ...layerOptions,
          ...(hasBackTransmitted && { cullMode: "back" }),
        });

        if (transparents.length) {
          scenePass(`transparent[${index + 1}]`, {
            ...drawMeshOptions,
            transparent: true,
            entitiesInView: getPassEntities(transparents),
          });
        }
      });
    }

    // if (this.reversibleToneMap && msaa) {
    //   const inverseToneMapped = frameGraph.createTexture({
    //     label: `inverseToneMapColor_${viewId}`,
    //     width,
    //     height,
    //     format: this.colorFormat,
    //   });

    //   frameGraph.addPass({
    //     name: `InverseToneMapPass_${viewId}`,
    //     colorAttachments: [{ texture: inverseToneMapped }],
    //     uniforms: { uTexture: textures.get("color")! },
    //     renderView: renderPassView,
    //     execute: ({ uniforms }) => {
    //       submit(ctx, {
    //         label: "drawInverseToneMapFullScreenTriangle",
    //         attributes: this.fullscreen.triangle.attributes,
    //         count: this.fullscreen.triangle.count,
    //         pipeline: this.descriptors.reversibleToneMap.pipelineDesc,
    //         uniforms,
    //       });
    //     },
    //   });
    //   textures.set("color", inverseToneMapped);
    // }
    enterStage("postProcessing");

    if (sceneRequested && !textures.displayReferred) {
      textures.set(SCENE_IMAGE, textures.get("color")!);
    }

    enterStage("blit");

    // Only "prePass" can be skipped. "colorAttachments" is entered before the
    // register exists.
    for (const [name, effects] of effectsByStage) {
      const effectNames = effects
        .map((effect) => `"${effect.name}"`)
        .join(", ");
      textures.report(
        `${effectNames} declared at the "${name}" stage, which this frame never entered, so nothing was drawn for them.`,
      );
    }

    const color = textures.require("color")!;

    if (renderView.camera.blit !== false) {
      // Pointing the presented image at an intermediate leaves everything that
      // only fed the original output unreferenced, so the graph culls it.
      // `debugRender` can name anything, "depth" included: report and fall
      // back rather than fail validation.
      const presented =
        (this.debugRender &&
          textures.require(this.debugRender, { filterableFloat: true })) ||
        color;

      // A debug view is shown as stored.
      let gamut = getCanvasGamut(ctx);
      if (presented === color) {
        gamut = textures.displayReferred ? context.displayOutput.gamut : "srgb";
      }

      const label = `blit.${viewId}`;
      frameGraph.addPass({
        name: label,
        // No color handles: the canvas is the target.
        uniforms: {
          uTexture: presented,
          uTextureSampler: this.samplers.linear,
        },
        renderView,
        // Its whole point is a side effect on the swapchain, which the graph
        // has no resource for.
        neverCull: true,
        execute: ({ uniforms }) => {
          this.drawFullscreen({
            label,
            pipeline: this.getBlitPipeline(gamut),
            uniforms,
            viewport: renderView.viewport,
          });
        },
      });
    }

    // Latest version of each name, as readers in the frame saw it. Keeps the
    // depth resolve from being culled under MSAA. A published view hands back
    // its texture: see `PassStorageTexture` for the `-srgb` case.
    const outputTextures: Record<string, ResourceHandle> = mapValues(
      {
        ...mapValues(
          attachmentTextures,
          (handle, name) => textures.get(name) ?? handle,
        ),
        color,
        ...(depthTexture && { depth: textures.get("depth") ?? depthTexture }),
      },
      toResourceHandle,
    );
    for (const handle of Object.values(outputTextures)) {
      frameGraph.exportTexture(handle);
    }
    return outputTextures;
  },

  dispose(entities?: Entity[]) {
    for (const entity of entities ?? []) {
      if (entity.material) {
        for (const property of Object.values(entity.material)) {
          if (isGpuTexture(property)) property.dispose();
        }
      }
    }

    // Descriptors, not GPU objects: pex-gpu holds the compiled pipelines in a
    // WeakMap keyed by these, so releasing them is what lets those go.
    this.passPipelines.clear();
  },
});
