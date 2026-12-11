import { createTexture } from "pex-gpu";
import { loadImage } from "pex-io";
import { smaa as SMAA } from "pex-shaders";

import {
  smaaBlendShader,
  smaaEdgesShader,
  smaaResolveShader,
  smaaWeightsShader,
} from "../../../shaders/post-processing/smaa.js";
import { NAMESPACE } from "../../../utils.js";
import { resolvePassFormat } from "../render-textures.js";
import { createHistoryPair, createHistoryTracker } from "./history.js";
import type { GpuContext, GpuTexture } from "pex-gpu";
import type { Vec2 } from "pex-math";
import type { PostProcessingEffect } from "../post-processing.js";
import type { RenderViewContext } from "../render-pipeline.js";
import type { RenderPassOptions } from "../render-view-passes.js";
import type {
  ResourceHandle,
  TextureViewHandle,
} from "../../../frame-graph/types.js";
import type { SMAAComponent } from "../../../components/post-processing.js";
import type { Entity } from "../../../entity.js";

// `quality` indexes the reference's presets. Low and medium drop diagonal and
// corner detection outright, which is most of what makes them cheap.
const QUALITIES = ["low", "medium", "high", "ultra"] as const;

const EDGES_DEFINE: Record<string, string> = {
  color: "SMAA_EDGES_COLOR",
  depth: "SMAA_EDGES_DEPTH",
};

/**
 * Area texture rows matching each of the camera's T2x jitter samples, in the
 * same order (see `SMAA_T2X_JITTER_SAMPLES`).
 */
const T2X_SUBSAMPLE_INDICES = [
  [1, 1, 1, 0],
  [2, 2, 2, 0],
];
const NO_SUBSAMPLE_INDICES = [0, 0, 0, 0];

/**
 * The precomputed area and search lookups: fixed data, one pair per context.
 *
 * @internal
 */
export interface SMAALookups {
  area?: GpuTexture;
  search?: GpuTexture;
  loading?: Promise<void> | undefined;
}
const lookups = new WeakMap<GpuContext, SMAALookups>();

function getLookups(ctx: GpuContext): SMAALookups {
  let entry = lookups.get(ctx);
  if (entry) return entry;

  entry = {};
  lookups.set(ctx, entry);

  const loaded = entry;
  entry.loading = (async () => {
    try {
      const [area, search] = await Promise.all([
        loadImage(SMAA.SMAATextures.area),
        loadImage(SMAA.SMAATextures.search),
      ]);
      // Uploaded as is: the lookups are stored in the reference's top-left
      // orientation, which WebGPU shares.
      loaded.area = createTexture(ctx, {
        label: "smaaAreaTexture",
        data: area,
        format: "rgba8unorm",
      });
      loaded.search = createTexture(ctx, {
        label: "smaaSearchTexture",
        data: search,
        format: "rgba8unorm",
      });
    } catch (error) {
      console.error(
        NAMESPACE,
        "post-processing",
        "smaa lookup textures failed to load",
        error,
      );
    } finally {
      loaded.loading = undefined;
    }
  })();

  return entry;
}

const isHistoryValid = createHistoryTracker();
// Its own: the scene image can be requested after the first frame.
const isSceneHistoryValid = createHistoryTracker();

/** Reprojection reads the motion vectors the main pass writes. */
const usesReprojection = (cameraEntity: Entity) => {
  const component = cameraEntity.postProcessing!.smaa!;
  return component.mode === "t2x" && !!component.reprojection;
};

/**
 * The camera jitters for T2x only while temporal antialiasing is off, which is
 * what running as 1x under it amounts to.
 */
const isTemporal = ({ camera, postProcessing }: Entity): boolean => {
  const jitter = camera!._jitter;
  return (
    postProcessing!.smaa!.mode === "t2x" &&
    !postProcessing!.taa &&
    !!jitter &&
    jitter[0] !== 0
  );
};

/** Which of the two samples this frame was rendered at. */
const getSubsampleIndices = (jitter: Vec2) =>
  T2X_SUBSAMPLE_INDICES[jitter[0]! > 0 ? 0 : 1]!;

/** Depth edges, or colour edges predicated on depth. */
const readsDepth = (component: SMAAComponent) =>
  component.edges === "depth" || !!component.predication;

const getPreset = (component: SMAAComponent) =>
  SMAA.PRESETS[QUALITIES[component.quality] ?? "high"];

function declareEdges({
  renderView,
  textures,
  samplers,
  addRenderPass,
}: RenderViewContext) {
  const component = renderView.cameraEntity.postProcessing!.smaa!;
  const color = textures.get("color");
  const depth = textures.get("depth");
  const usesDepth = component.edges === "depth";
  const predication = !usesDepth && !!component.predication;

  const [edges] = addRenderPass({
    name: "smaa.edges",
    shader: smaaEdgesShader,
    defines: new Set([
      ...(EDGES_DEFINE[component.edges]
        ? [EDGES_DEFINE[component.edges]!]
        : []),
      ...(predication ? ["USE_SMAA_PREDICATION"] : []),
    ]),
    constants: {
      ...getPreset(component).edges,
      SMAA_SRGB_INPUT: true,
      ...(predication && {
        SMAA_PREDICATION_THRESHOLD: component.predicationThreshold,
        SMAA_PREDICATION_SCALE: component.predicationScale,
        SMAA_PREDICATION_STRENGTH: component.predicationStrength,
      }),
    },
    uniforms: {
      // Depth edges sample no color. Point-sampled, as the reference reads
      // the edge detection input.
      ...(!usesDepth && {
        uTexture: color!,
        uTextureSampler: samplers.nearest,
      }),
      ...(readsDepth(component) && {
        uDepthTexture: depth!,
        uDepthTextureSampler: samplers.nearest,
      }),
    },
    colorAttachments: [
      {
        texture: { format: "rg8unorm" },
        clearValue: [0, 0, 0, 0],
        publish: "smaa.edges",
      },
    ],
  });
  return edges!;
}

/**
 * T2x: the blend into a history pair, then the resolve against the previous
 * frame's. `velocity` is set when the resolve reprojects.
 */
function declareTemporalResolve(
  {
    frameGraph,
    frameIndex,
    renderView,
    textures,
    samplers,
    addRenderPass,
  }: RenderViewContext,
  blend: Required<
    Pick<RenderPassOptions, "defines" | "constants" | "uniforms">
  >,
  velocity: ResourceHandle | TextureViewHandle | undefined,
) {
  const { cameraEntity } = renderView;
  const component = cameraEntity.postProcessing!.smaa!;
  const color = textures.get("color");
  const scene = textures.get("scene");

  const width = renderView.viewport[2];
  const height = renderView.viewport[3];
  const parity = frameIndex % 2;
  const descriptor = {
    width,
    height,
    format: resolvePassFormat(textures, { replacesColor: true }),
  };
  const histories = createHistoryPair(
    frameGraph,
    "smaa.history",
    cameraEntity.id,
    descriptor,
  );
  const historyValid = isHistoryValid(cameraEntity, frameIndex, descriptor);

  const sceneDescriptor = {
    ...descriptor,
    format: "rgba16float" as GPUTextureFormat,
  };
  const sceneHistories =
    scene &&
    createHistoryPair(
      frameGraph,
      "smaa.sceneHistory",
      cameraEntity.id,
      sceneDescriptor,
    );
  const sceneHistoryValid =
    !!scene && isSceneHistoryValid(cameraEntity, frameIndex, sceneDescriptor);

  // This frame's blend, kept for the next frame to resolve against.
  const [current, currentScene] = addRenderPass({
    name: "smaa.blend",
    shader: smaaBlendShader,
    defines: blend.defines,
    constants: blend.constants,
    uniforms: blend.uniforms,
    colorAttachments: [
      { texture: histories[parity]!, publish: "smaa.blend" },
      ...(sceneHistories ? [{ texture: sceneHistories[parity]! }] : []),
    ],
  });

  // Without a usable history, resolving the frame with itself leaves it as
  // is.
  addRenderPass({
    name: "smaa.resolve",
    shader: smaaResolveShader,
    defines: blend.defines,
    constants: {
      ...blend.constants,
      SMAA_REPROJECTION_WEIGHT_SCALE: component.reprojectionWeightScale,
    },
    uniforms: {
      uTexture: current!,
      uTextureSampler: samplers.nearest,
      uHistoryTexture: historyValid ? histories[1 - parity]! : current!,
      ...(velocity && {
        uVelocityTexture: velocity,
        uVelocityTextureSampler: samplers.nearest,
        uColorTexture: color!,
      }),
      ...(sceneHistories && {
        uSceneTexture: currentScene!,
        uSceneHistoryTexture: sceneHistoryValid
          ? sceneHistories[1 - parity]!
          : currentScene!,
        ...(velocity && { uSceneColorTexture: scene }),
      }),
    },
    colorAttachments: [
      { texture: {}, publish: ["smaa.resolve", "color"] },
      ...(scene ? [{ texture: {}, publish: ["smaa.scene", "scene"] }] : []),
    ],
  });
}

/**
 * Subpixel morphological anti-aliasing, 1x or T2x.
 *
 * Three passes: detect edges, turn them into blending weights against the
 * precomputed area/search lookups, then blend. Runs on the display-referred
 * image, which is what its perceptual thresholds are tuned for.
 *
 * T2x renders each frame at one of two jittered sub-pixel positions (see the
 * camera system), picks the area texture rows matching it, and resolves the
 * blended frame with the previous one — reprojected through the velocity buffer
 * temporal antialiasing and motion blur also read.
 *
 * The intermediate textures hold data, not color, so they opt out of the
 * image's format. The histories keep it: the blend and the resolve mix colors,
 * which both an sRGB and a float format do in linear space.
 */
const smaa: PostProcessingEffect = {
  name: "smaa",
  load: (ctx) => getLookups(ctx).loading,
  colorAttachments: (cameraEntity) =>
    usesReprojection(cameraEntity) ? ["velocity"] : [],
  declare(context) {
    const {
      ctx,
      renderView,
      textures,
      samplers,
      displayOutput: { headroom },
      addRenderPass,
    } = context;
    // Skipped until the lookups have loaded rather than drawn with a
    // placeholder: one or two frames without anti-aliasing beats one with wrong
    // weights.
    const { area, search } = getLookups(ctx);
    if (!area || !search) return;

    const { cameraEntity, camera } = renderView;
    const component = cameraEntity.postProcessing!.smaa!;
    const depth = textures.get("depth");
    if (readsDepth(component) && !depth) return;

    // The image SMAA starts from, before any of its passes chains its own.
    const color = textures.get("color");
    const scene = textures.get("scene");

    const temporal = isTemporal(cameraEntity);
    const velocity = textures.get("velocity");
    const reprojection =
      temporal && usesReprojection(cameraEntity) && !!velocity;

    const edges = declareEdges(context);

    const subsampleIndices = temporal
      ? getSubsampleIndices(camera._jitter!)
      : NO_SUBSAMPLE_INDICES;

    const [weights] = addRenderPass({
      name: "smaa.weights",
      shader: smaaWeightsShader,
      constants: getPreset(component).weights,
      uniforms: {
        uSMAA: { subsampleIndices },
        uEdgesTexture: edges,
        uEdgesTextureSampler: samplers.linear,
        uAreaTexture: area,
        uAreaTextureSampler: samplers.linear,
        uSearchTexture: search,
        uSearchTextureSampler: samplers.linear,
      },
      colorAttachments: [
        {
          texture: { format: "rgba8unorm" },
          clearValue: [0, 0, 0, 0],
          publish: "smaa.weights",
        },
      ],
    });

    const blendDefines = new Set([
      ...(reprojection ? ["USE_SMAA_REPROJECTION"] : []),
      ...(scene ? ["USE_SCENE_OUTPUT"] : []),
    ]);
    const hdrConstants = { SMAA_HDR_INPUT: headroom > 1 || !!scene };
    const blendUniforms = {
      uTexture: color!,
      uTextureSampler: samplers.linear,
      uBlendTexture: weights!,
      uBlendTextureSampler: samplers.linear,
      // Linearly filtered, unlike other motion vector reads: the reference
      // antialiases velocity along with color, for the resolve.
      ...(reprojection && {
        uVelocityTexture: velocity,
        uVelocityTextureSampler: samplers.linear,
      }),
      ...(scene && { uSceneTexture: scene }),
    };

    if (!temporal) {
      addRenderPass({
        name: "smaa.blend",
        shader: smaaBlendShader,
        defines: blendDefines,
        constants: hdrConstants,
        uniforms: blendUniforms,
        colorAttachments: [
          {
            texture: {},
            clearValue: [0, 0, 0, 0],
            publish: ["smaa.blend", "color"],
          },
          ...(scene ? [{ texture: {}, publish: ["smaa.scene", "scene"] }] : []),
        ],
      });
      return;
    }

    declareTemporalResolve(
      context,
      {
        defines: blendDefines,
        constants: hdrConstants,
        uniforms: blendUniforms,
      },
      reprojection ? velocity : undefined,
    );
  },
};

export default smaa;
