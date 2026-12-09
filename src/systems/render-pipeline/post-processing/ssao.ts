import {
  bilateralBlurShader,
  DEPTH_MIP_LEVELS,
  depthPyramidShader,
  gtaoDenoiseShader,
  gtaoShader,
  saoShader,
} from "../../../shaders/post-processing/ssao.js";

import type { Mat4 } from "pex-math";
import type {
  ResourceHandle,
  TextureViewHandle,
} from "../../../frame-graph/types.js";
import type { PostProcessingEffect } from "../post-processing.js";
import type { RenderViewContext } from "../render-pipeline.js";

/** Pixels one workgroup covers: 8x8 threads, each handling a 2x2 block. */
const DEPTH_PYRAMID_TILE = 16;
/** Disables the denoise more elegantly than zeroing every edge would. */
const GTAO_DENOISE_DISABLED_BETA = 1e4;

/**
 * What both estimators need beyond the effect's own context.
 *
 * @internal
 */
export interface EstimatorScope extends RenderViewContext {
  /** The scene's depth buffer, as the pre-pass left it. */
  depth: ResourceHandle | TextureViewHandle;
  /** View-space normals, encoded to [0, 1]. */
  normal: ResourceHandle | TextureViewHandle;
}

/** Everything both estimators derive from the camera and the viewport. */
function getEstimatorScope({ renderView }: EstimatorScope) {
  const { camera, viewport } = renderView;
  const [width, height] = [viewport[2], viewport[3]];
  return {
    camera,
    component: renderView.cameraEntity.postProcessing!.ssao!,
    width,
    height,
    viewportSize: [width, height],
    viewportPixelSize: [1 / width, 1 / height],
  };
}

/**
 * The projection terms both estimators rebuild a view position from, read from
 * the matrix so zoom and an offset frustum (`camera.view`) are accounted for.
 *
 * The references assume a perspective projection. Clip w is the view depth
 * there and 1 under an orthographic one, and an off-axis frustum carries its
 * offset in P20/P21 under the former and P30/P31 under the latter: the other
 * pair is zero, so their difference serves both.
 */
function getProjectionTerms(projection: Mat4) {
  return {
    p00: projection[0]!,
    p11: projection[5]!,
    offsetX: projection[8]! - projection[12]!,
    offsetY: projection[9]! - projection[13]!,
    clipW: [-projection[11]!, projection[15]!],
  };
}

/**
 * What the reduction needs, whichever filter it runs. A type rather than an
 * interface so it packs as a uniform block like the estimators' own params.
 *
 * @internal
 */
export type DepthPyramidParams = {
  inverseProjectionMatrix: Mat4;
  effectRadius: number;
  falloffRange: number;
};

/**
 * The linear view-space depth pyramid both estimators sample, in one dispatch.
 *
 * SAO takes rotated grid subsampling — McGuire12 table 1 compares five filters
 * and finds it the only one whose levels hold values that were in the scene —
 * where GTAO takes the closest-biased mean its falloff parameters are tuned
 * against.
 */
function declareDepthPyramid(
  scope: EstimatorScope,
  params: DepthPyramidParams,
  rotatedGrid = false,
) {
  const { renderView, frameGraph, addComputePass, depth } = scope;
  const { width, height } = getEstimatorScope(scope);

  // r32uint holding bitcast floats — see the chunk's depthPyramidLoad for why
  // the pyramid is neither r16float nor r32float.
  const depthMips = frameGraph.createTexture({
    label: `ssao.depthMips.${renderView.cameraEntity.id}`,
    width,
    height,
    format: "r32uint",
    mipLevelCount: DEPTH_MIP_LEVELS,
  });

  addComputePass({
    name: "ssao.prefilterDepths",
    compute: depthPyramidShader,
    dispatch: [
      Math.ceil(width / DEPTH_PYRAMID_TILE),
      Math.ceil(height / DEPTH_PYRAMID_TILE),
    ],
    constants: { DEPTH_PYRAMID_ROTATED_GRID: rotatedGrid },
    uniforms: { uDepthPyramid: params, uDepthTexture: depth },
    // One binding per level: a storage texture view is a single mip, and the
    // dispatch writes them all.
    storageTextures: Array.from({ length: DEPTH_MIP_LEVELS }, (_, level) => ({
      binding: `uDepthMip${level}`,
      texture: frameGraph.getTextureView(depthMips, { baseMipLevel: level }),
    })),
  });

  return depthMips;
}

/**
 * Ground Truth Ambient Occlusion, after XeGTAO: prefilter the depth buffer into
 * a linear view-space pyramid, estimate against it, denoise.
 */
function declareGTAO(scope: EstimatorScope) {
  const { renderView, frameIndex, addRenderPass, normal } = scope;
  const cameraEntity = renderView.cameraEntity;
  const { camera, component, width, height, viewportSize, viewportPixelSize } =
    getEstimatorScope(scope);

  const bentNormals = !!component.bentNormals;
  const denoisePasses = component.denoisePasses!;

  // The projection in the one form the estimator needs it: a view position is
  // (ndcToViewMul * uv + ndcToViewAdd) * clip w. The vertical terms are negated
  // because a screen coordinate's V points down where view space's Y points up.
  const { p00, p11, offsetX, offsetY, clipW } = getProjectionTerms(
    camera.projectionMatrix!,
  );
  const ndcToViewMul = [2 / p00, -2 / p11];

  const params = {
    ndcToViewMul,
    ndcToViewAdd: [(offsetX - 1) / p00, (1 + offsetY) / p11],
    ndcToViewMulByPixelSize: [
      ndcToViewMul[0]! / width,
      ndcToViewMul[1]! / height,
    ],
    viewportSize,
    viewportPixelSize,
    clipW,
    effectRadius: component.radius!,
    radiusMultiplier: component.radiusMultiplier!,
    effectFalloffRange: component.falloffRange!,
    sampleDistributionPower: component.sampleDistributionPower!,
    thinOccluderCompensation: component.thinOccluderCompensation!,
    finalValuePower: component.finalValuePower!,
    mix: component.mix!,
    depthMipSamplingOffset: component.depthMipSamplingOffset!,
    denoiseBlurBeta: denoisePasses
      ? component.denoiseBlurBeta!
      : GTAO_DENOISE_DISABLED_BETA,
    brightness: component.brightness!,
    contrast: component.contrast!,
    // Rotates the slice azimuths per frame, which is what lets a temporal
    // filter average out the error between them — the reference's own
    // "frameIndex % 64 if using TAA or 0 otherwise". Held at 0 without one:
    // decorrelating the noise with nothing to accumulate it turns a static
    // pattern into a flickering one, which reads worse.
    noiseIndex: cameraEntity.postProcessing?.taa ? frameIndex % 64 : 0,
  };

  const depthMips = declareDepthPyramid(scope, {
    inverseProjectionMatrix: camera._inverseProjectionMatrix!,
    // The filter's falloff is expressed against the radius the estimator
    // actually gathers over, which is the tuned one.
    effectRadius: component.radius! * component.radiusMultiplier!,
    falloffRange: component.falloffRange!,
  });

  // Visibility alone fits one channel. The bent normal takes the other three,
  // which is also what tells a reader they are there to be decoded.
  const format: GPUTextureFormat = bentNormals ? "rgba8unorm" : "r8unorm";

  // The last pass publishes the buffer everything downstream asks for. A
  // second name for the same texture only when its remaining channels carry a
  // bent normal — the only thing that tells a reader they can be decoded. See
  // the standard renderer's inputs().
  const published = bentNormals
    ? ["ssao.main", "ssao.bentNormal"]
    : ["ssao.main"];

  const [estimate, edges] = addRenderPass({
    name: "ssao.main",
    shader: gtaoShader,
    ...(denoisePasses && { defines: new Set(["USE_GTAO_EDGES"]) }),
    constants: {
      GTAO_NUM_SLICES: component.slices!,
      GTAO_NUM_STEPS_PER_SLICE: component.stepsPerSlice!,
      USE_GTAO_BENT_NORMALS: bentNormals,
      // Nothing follows to restore the packing scale, so the estimator applies
      // it itself.
      GTAO_FINAL_APPLY: !denoisePasses,
    },
    uniforms: {
      uGTAO: params,
      uDepthTexture: depthMips,
      uNormalTexture: normal,
    },
    colorAttachments: [
      { texture: { format }, publish: denoisePasses ? undefined : published },
      ...(denoisePasses
        ? [
            {
              texture: { format: "rgba8unorm" as const },
              publish: "ssao.edges",
            },
          ]
        : []),
    ],
  });

  // The passes alternate between two textures rather than filtering one in
  // place: a pass may not read and write the same handle.
  let ao = estimate!;
  let spare: ResourceHandle | TextureViewHandle | undefined;
  for (let index = 0; index < denoisePasses; index++) {
    const source = ao;
    const last = index === denoisePasses - 1;

    [ao] = addRenderPass({
      name: `ssao.denoise[${index}]`,
      shader: gtaoDenoiseShader,
      constants: {
        USE_GTAO_BENT_NORMALS: bentNormals,
        GTAO_FINAL_APPLY: last,
      },
      uniforms: {
        uGTAO: params,
        uAOTexture: source,
        uEdgesTexture: edges!,
      },
      colorAttachments: [
        {
          texture: spare ?? { format },
          publish: [`ssao.denoise[${index}]`, ...(last ? published : [])],
        },
      ],
    }) as [ResourceHandle | TextureViewHandle];
    spare = source;
  }
}

/** Scalable Ambient Obscurance: one estimator pass and a separable blur. */
function declareSAO(scope: EstimatorScope) {
  const { samplers, addRenderPass, depth, normal } = scope;
  const { camera, component, width, height } = getEstimatorScope(scope);

  const depthMips = declareDepthPyramid(
    scope,
    // Rotated grid subsampling picks a depth rather than combining four, so the
    // filter's falloff terms go unread.
    {
      inverseProjectionMatrix: camera._inverseProjectionMatrix!,
      effectRadius: 0,
      falloffRange: 0,
    },
    true,
  );

  // Taken from the projection matrix rather than the field of view, after the
  // reference: an offset frustum (`camera.view`) or a jittered projection is a
  // different matrix but the same fov, and reconstructing through the fov would
  // put every sample on a surface the scene does not have.
  const { p00, p11, offsetX, offsetY, clipW } = getProjectionTerms(
    camera.projectionMatrix!,
  );

  const params = {
    projInfo: [
      2 / (width * p00),
      -2 / (height * p11),
      (offsetX - 1) / p00,
      (1 + offsetY) / p11,
    ],
    clipW,
    projScale: 0.5 * height * p11,
    intensity: component.intensity!,
    radius: component.radius!,
    bias: component.bias!,
    brightness: component.brightness!,
    contrast: component.contrast!,
  };

  const format: GPUTextureFormat = "r8unorm";

  const [ao] = addRenderPass({
    name: "ssao.main",
    shader: saoShader,
    constants: {
      SAO_NUM_SAMPLES: component.saoSamples!,
      SAO_NUM_SPIRAL_TURNS: component.spiralTurns!,
    },
    uniforms: {
      uSAO: params,
      uDepthTexture: depthMips,
      uNormalTexture: normal,
    },
    colorAttachments: [
      {
        texture: { format },
        clearValue: [0, 0, 0, 1],
        publish: "ssao.main",
      },
    ],
  });

  // A negative radius turns the blur off, leaving the raw estimate.
  if (component.blurRadius! < 0) return;
  const blur = (axis: number[]) => ({
    uBlur: {
      axis,
      radius: component.blurRadius!,
      inverseProjectionMatrix: camera._inverseProjectionMatrix!,
      sharpness: component.blurSharpness!,
    },
    uDepthTexture: depth,
    uDepthTextureSampler: samplers.nearest,
  });

  const [horizontal] = addRenderPass({
    name: "ssao.blurHorizontal",
    shader: bilateralBlurShader,
    uniforms: {
      uTexture: ao!,
      uTextureSampler: samplers.linear,
      ...blur([1, 0]),
    },
    colorAttachments: [
      {
        texture: { format },
        clearValue: [0, 0, 0, 1],
        publish: "ssao.blurHorizontal",
      },
    ],
  });

  // Back into the estimate: the write lands after the read that produced the
  // horizontal pass, so the graph orders them and nothing downstream sees the
  // unblurred image — including "ssao.main", which the estimator pass already
  // published as this texture.
  addRenderPass({
    name: "ssao.blurVertical",
    shader: bilateralBlurShader,
    uniforms: {
      uTexture: horizontal!,
      uTextureSampler: samplers.linear,
      ...blur([0, 1]),
    },
    colorAttachments: [{ texture: ao!, publish: "ssao.blurVertical" }],
  });
}

/**
 * Screen-space ambient occlusion.
 *
 * Declared at the pre-pass stage, so the visibility buffer exists before
 * anything is shaded and the standard shader folds it into the indirect term
 * rather than multiplying it over the result. That is the only way it is
 * applied: with occlusion a lighting input, there is nothing left for a
 * post-hoc mix to do.
 *
 * The result is published as `ssao.main` — visibility in `.x`, and under GTAO's
 * `bentNormals` the average unoccluded direction in `.yzw`, republished as
 * `ssao.bentNormal` because only the producer knows those channels are there.
 */
const ssao: PostProcessingEffect = {
  name: "ssao",
  colorAttachments: ["normal"],
  declare(context) {
    // Both estimators reconstruct view-space position from depth and read the
    // view-space normal target.
    const depth = context.textures.get("depth");
    const normal = context.textures.get("normal");
    if (!depth || !normal) return;

    const scope: EstimatorScope = { ...context, depth, normal };

    if (context.renderView.cameraEntity.postProcessing!.ssao!.type === "gtao") {
      declareGTAO(scope);
    } else {
      declareSAO(scope);
    }
  },
};

export default ssao;
