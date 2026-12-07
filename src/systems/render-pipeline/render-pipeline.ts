import { submit, createSampler, isGpuTexture } from "pex-gpu";
import { toLinear } from "pex-color";

import shadowMappingPipelineMethods from "./shadow-mapping.js";
import postProcessingPipelineMethods, {
  POST_PROCESSING_STAGES,
} from "./post-processing.js";
import cullingPipelineMethods from "./culling.js";
import sortingPipelineMethods, { getTransmissionLayers } from "./sorting.js";
import createFullscreenGeometry from "../../fullscreen-geometry.js";
import { SCENE_OUTPUT_MEMBERS } from "../../shaders/wgsl.js";
import { blitShader } from "../../shaders/blit.js";
import { grabPassShader } from "../../shaders/grab-pass.js";
import { depthResolveShader } from "../../shaders/depth-resolve.js";
import {
  GAUSSIAN_PYRAMID_RADIUS,
  GAUSSIAN_PYRAMID_SIGMA,
  gaussianBlurShader,
} from "../../shaders/gaussian-pyramid.js";
import { isTextureDescriptor } from "../../frame-graph/state.js";
import { RenderTextures } from "./render-textures.js";
import { getDefaultViewport, getSkyboxEnvMap, mapValues } from "../../utils.js";

import type { RenderCommand, RenderPipeline } from "pex-gpu";
import type {
  DrawMeshesOptions,
  Entity,
  FrameContext,
  RendererPassOptions,
  RendererStage,
  RenderPipelineStages,
  RenderPipelineUpdateOptions,
  CameraRenderView,
  RenderViewContext,
  SystemOptions,
} from "../../types.js";
import type {
  ColorAttachmentDeclaration,
  DepthStencilAttachmentDeclaration,
  ResourceHandle,
} from "../../frame-graph/index.js";

const BLIT_WGSL = blitShader();
const BLIT_PREMULTIPLIED_WGSL = blitShader(
  new Set(["USE_PREMULTIPLIED_ALPHA"]),
);

const levelSize = (size: number, level: number) => Math.max(1, size >> level);

const BLUR_X = {
  axis: [1, 0],
  sigma: GAUSSIAN_PYRAMID_SIGMA,
  radius: GAUSSIAN_PYRAMID_RADIUS,
};
const BLUR_Y = { ...BLUR_X, axis: [0, 1] };

/**
 * Fill levels 1+ of `texture` from level 0 with a Gaussian pyramid: each level
 * is level N-1 blurred along x, then along y, downsampling as it goes. Unlike a
 * box mip chain, a level does not snap to a 2^N grid, so it doesn't look blocky
 * or shimmer as its content moves.
 *
 * `name` prefixes the pass names, which must be unique within the frame.
 *
 * Reference: Filament `PostProcessManager::generateGaussianMipmap`
 * https://github.com/google/filament/blob/main/filament/src/PostProcessManager.cpp
 */
const declareGaussianPyramid = (
  { frameGraph, samplers, addRenderPass }: RenderViewContext,
  texture: ResourceHandle,
  name: string,
): void => {
  const descriptor = frameGraph.describe(texture);
  if (!descriptor || !isTextureDescriptor(descriptor)) return;

  // pex-gpu's default, so the scratch matches what `texture` was allocated as.
  const {
    width,
    height,
    format = "rgba8unorm",
    mipLevelCount = 1,
  } = descriptor;

  for (let level = 1; level < mipLevelCount; level++) {
    // Scratch at the destination's width: the x pass downsamples x only.
    const [blurredX] = addRenderPass({
      name: `${name}.blurX[${level}]`,
      shader: gaussianBlurShader,
      uniforms: {
        uTexture: frameGraph.getTextureView(texture, {
          baseMipLevel: level - 1,
        }),
        uTextureSampler: samplers.linear,
        uGaussianBlur: BLUR_X,
      },
      colorAttachments: [
        {
          texture: {
            size: [levelSize(width, level), levelSize(height, level - 1)],
            format,
          },
        },
      ],
    });

    addRenderPass({
      name: `${name}.blurY[${level}]`,
      shader: gaussianBlurShader,
      uniforms: {
        uTexture: blurredX!,
        uTextureSampler: samplers.linear,
        uGaussianBlur: BLUR_Y,
      },
      colorAttachments: [
        {
          texture: frameGraph.getTextureView(texture, { baseMipLevel: level }),
        },
      ],
    });
  }
};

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
 * Render pipeline system
 *
 * Adds:
 *
 * - "_shadows" to light components: one LightShadow per camera layer, holding the
 *   fitted frustum, the bucket slot the shader samples and the map
 */
export default ({ ctx, frameGraph }: SystemOptions) => ({
  type: "render-pipeline-system",
  time: 0,
  frameIndex: 0,
  debug: false,
  debugRender: "",
  reversibleToneMap: false,

  fullscreen: createFullscreenGeometry(ctx),

  samplers: {
    linear: createSampler(ctx, { filter: "linear" }),
    nearest: createSampler(ctx, { filter: "nearest" }),
    linearRepeat: createSampler(ctx, {
      filter: "linear",
      addressMode: "repeat",
    }),
  },
  premultipliedAlpha: ctx.alphaMode === "premultiplied",

  blitPipeline: {
    shader: BLIT_WGSL,
    depthWriteEnabled: false,
  },
  blitPremultipliedPipeline: {
    shader: BLIT_PREMULTIPLIED_WGSL,
    depthWriteEnabled: false,
  },
  grabPipelines: new Map<number, RenderPipeline>(),

  getGrabPipeline(useDepth: boolean, orthographic: boolean) {
    const key = Number(useDepth) | (Number(orthographic) << 1);
    return this.grabPipelines.getOrInsertComputed(key, () => {
      const defines = new Set<string>();
      if (useDepth) defines.add("USE_DEPTH");
      if (orthographic) defines.add("ORTHOGRAPHIC");
      return {
        shader: grabPassShader(defines),
        depthWriteEnabled: false,
      };
    });
  },
  /**
   * Resolve the depth buffer under MSAA so it can be sampled. Off, depth
   * readers sit out the frame.
   */
  // TODO(dmnsgn): default to true once the MSAA scene pass GPU hang is fixed.
  depthResolve: false,
  depthResolvePipelines: new Map<number, RenderPipeline>(),

  /** One variant per MSAA level, since the sample loop is unrolled per count. */
  getDepthResolvePipeline(sampleCount: number) {
    return this.depthResolvePipelines.getOrInsertComputed(sampleCount, () => {
      return {
        shader: depthResolveShader(sampleCount),
        // Writes @builtin(frag_depth) over the whole target, so the test only
        // has to let every fragment through.
        depthWriteEnabled: true,
        depthCompare: "always" as GPUCompareFunction,
      };
    });
  },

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
  colorFormat: "rgba16float" as GPUTextureFormat,
  /** Float, so reversed-Z has precision near 0. */
  depthFormat: "depth32float" as GPUTextureFormat,
  /** Attachments not holding colour. Motion vectors are signed, so not UNORM. */
  colorAttachmentFormats: {
    velocity: "rg16float",
    responsive: "r8unorm",
  } as Record<string, GPUTextureFormat>,

  ...shadowMappingPipelineMethods({ frameGraph }),
  ...postProcessingPipelineMethods({ ctx, frameGraph }),
  ...cullingPipelineMethods(),
  ...sortingPipelineMethods(),

  /** The fullscreen triangle, drawn by whatever the command asks for. */
  drawFullscreen(command: RenderCommand) {
    submit(ctx, {
      attributes: this.fullscreen.triangle.attributes,
      count: this.fullscreen.triangle.count,
      ...command,
    });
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
    const { time = 0, frameIndex = 0, renderers = [] } = options;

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
    const postProcessing = cameraEntity.postProcessing;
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

    // TAA supersedes MSAA: its history is single-sample and WebGPU can't load
    // it back into a multisampled attachment.
    const useTAA = !!postProcessing?.taa;

    // WebGPU only guarantees 1 and 4; anything else fails texture creation and
    // then cascades through every pipeline and bind group built against it.
    const requestedSampleCount =
      (useTAA ? 1 : postProcessing?.msaa?.sampleCount) ?? 1;
    const sampleCount = requestedSampleCount > 1 ? 4 : 1;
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
    const colorOutputs = [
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
    for (const name of colorOutputs) {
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
      const published = textures.get(name) ?? attachmentTextures[name]!;
      if (!msaa) return { texture: published };

      if (published !== attachmentTextures[name]) {
        textures.report(
          `"${name}" was republished as ${textures.explain(published)} while the scene passes were still drawing, which MSAA cannot pick up. Move the pass to a stage after them, or turn MSAA off.`,
        );
      }
      return {
        texture: msaaAttachmentTextures[name]!,
        resolveTarget: attachmentTextures[name]!,
      };
    };
    const depthStencilAttachment = (): DepthStencilAttachmentDeclaration => ({
      texture: depthTexture!,
    });

    // Single-sample depth for readers under MSAA, declared where depth is first
    // complete.
    const declareDepthResolve = () => {
      if (!msaa || !depthTexture || !this.depthResolve) return;

      const label = `depthResolve.${viewId}`;
      const resolved = frameGraph.createTexture({
        label: `renderPipelineDepthResolved.${viewId}`,
        width,
        height,
        format: this.depthFormat,
      });
      const pipeline = this.getDepthResolvePipeline(sampleCount);

      frameGraph.addPass({
        name: label,
        depthStencilAttachment: { texture: resolved, depthClearValue: 0 },
        uniforms: { uDepthTexture: depthTexture },
        renderView: renderPassView,
        execute: ({ uniforms }) => {
          this.drawFullscreen({ label, pipeline, uniforms });
        },
      });

      // The multisampled original stays reachable for readers accepting it.
      textures.set("depth", resolved);
    };

    const layer = cameraEntity._layer;

    const context: RenderViewContext = {
      ...frame,
      renderView: renderPassView,
      textures,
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
      const inputs: Record<string, ResourceHandle> = {};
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
        reads: [...shadowMaps, ...environmentReads, ...Object.values(inputs)],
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
      clearValue: toLinear(camera.backgroundColor ?? [0, 0, 0, 1]),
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
        const label = `${name}.${viewId}`;
        const grab = frameGraph.createTexture({
          label,
          width,
          height,
          format: this.colorFormat,
          mipLevelCount,
        });

        // Single-sample only: under MSAA without a depth resolve, refraction
        // blurs as if the background were distant.
        const depth = textures.get("depth");

        frameGraph.addPass({
          name: label,
          colorAttachments: [{ texture: grab }],
          uniforms: {
            uTexture: textures.get("color")!,
            ...(depth && { uDepthTexture: depth }),
          },
          renderView: renderPassView,
          execute: ({ uniforms }) => {
            this.drawFullscreen({
              label,
              pipeline: this.getGrabPipeline(
                !!depth,
                camera.projection === "orthographic",
              ),
              uniforms,
            });
          },
        });

        declareGaussianPyramid(context, grab, name);

        // Republished per grab, so the pass declared next picks up the image as
        // of that point rather than the one the previous grab left behind.
        textures.set("transmission.grab", grab);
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
            pipeline: this.premultipliedAlpha
              ? this.blitPremultipliedPipeline
              : this.blitPipeline,
            uniforms,
            viewport: renderView.viewport,
          });
        },
      });
    }

    // Latest version of each name, as readers in the frame saw it. Keeps the
    // depth resolve from being culled under MSAA.
    const outputTextures: Record<string, ResourceHandle> = {
      ...mapValues(
        attachmentTextures,
        (handle, name) => textures.get(name) ?? handle,
      ),
      color,
      ...(depthTexture && { depth: textures.get("depth") ?? depthTexture }),
    };
    for (const handle of Object.values(outputTextures)) {
      frameGraph.exportTexture(handle);
    }
    return outputTextures;
  },

  dispose(entities: Entity[]) {
    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i]!;
      if (entity.material) {
        for (const property of Object.values(entity.material)) {
          if (isGpuTexture(property)) property.dispose();
        }
      }
    }

    // Descriptors, not GPU objects: pex-gpu holds the compiled pipelines in a
    // WeakMap keyed by these, so releasing them is what lets those go.
    this.passPipelines.clear();
    this.depthResolvePipelines.clear();
  },
});
