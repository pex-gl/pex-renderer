import {
  motionBlurTileMaxXShader,
  motionBlurTileMaxYShader,
  motionBlurNeighborMaxShader,
  motionBlurShader,
} from "../../../shaders/post-processing/motion-blur.js";

import type { PostProcessingEffect } from "../post-processing.js";

/** Velocity, and the tiles reduced from it, are signed and want the range. */
const VELOCITY_FORMAT = "rg16float" as GPUTextureFormat;

/**
 * Motion blur.
 *
 * McGuire et al.'s tile framework with Guertin et al.'s 2014 reconstruction
 * filter: the velocity buffer is reduced to a grid of dominant motions, each
 * tile widened to include the motions that could reach it, and every pixel then
 * gathers colour along those motions.
 *
 * Runs after the temporal resolve and depth of field, before bloom, on the
 * linear image. After the resolve because blurring a jittered frame would smear
 * the jitter along with everything else, and the accumulated image is what
 * should be smeared; after depth of field because that one needs the image to
 * still match the depth buffer and this is what breaks that; before bloom
 * because a streak that ends bright should glare.
 *
 * A thin bright line smeared over its streak is divided by the streak's length,
 * which can take it under the bloom threshold — the glare then thins out with
 * speed rather than streaking. That is what every engine putting bloom last
 * does; `bloom.softKnee` is what keeps it a fade rather than a cliff.
 */
const motionBlur: PostProcessingEffect = {
  name: "motionBlur",
  // The same buffer temporal antialiasing reads, and the reason this could be
  // built at all: what moved, per pixel, from the geometry that moved it.
  colorAttachments: ["velocity"],
  declare({ renderView, samplers, textures, addRenderPass }) {
    const camera = renderView.camera;
    const component = renderView.cameraEntity.postProcessing!.motionBlur!;

    // Both are structural: without motion there is nothing to smear along, and
    // the filter weights every sample by how the depths compare.
    const velocity = textures.get("velocity");
    const depth = textures.get("depth");
    if (!velocity || !depth) return;

    const intensity = component.intensity ?? 1;
    if (intensity <= 0) return;

    const width = renderView.viewport[2];
    const height = renderView.viewport[3];
    const tileSize = Math.max(1, Math.trunc(component.tileSize ?? 40));
    const tilesX = Math.ceil(width / tileSize);
    const tilesY = Math.ceil(height / tileSize);

    const constants = { MOTION_BLUR_TILE_SIZE: tileSize };
    const uMotionBlur = {
      viewportSize: [width, height],
      texelSize: [1 / width, 1 / height],
      tileSize,
      intensity,
      centerWeightBias: component.centerWeightBias ?? 40,
      directionBlend: component.directionBlend ?? 1.5,
      jitterScale: component.jitterScale ?? 27,
      tileBlend: component.tileBlend ?? 1,
      inverseProjectionMatrix: camera._inverseProjectionMatrix!,
    };

    // Separable, so each invocation reads a row of a tile rather than all of
    // it: one pass of tileSize² reads would leave most of the machine idle.
    const [rows] = addRenderPass({
      name: "motionBlur.tileMaxX",
      shader: motionBlurTileMaxXShader,
      constants,
      uniforms: {
        uTexture: velocity,
        uTextureSampler: samplers.linear,
        uMotionBlur,
      },
      colorAttachments: [
        {
          texture: { size: [tilesX, height], format: VELOCITY_FORMAT },
          publish: "motionBlur.tileMaxX",
        },
      ],
    });

    const [tiles] = addRenderPass({
      name: "motionBlur.tileMaxY",
      shader: motionBlurTileMaxYShader,
      constants,
      uniforms: { uTexture: rows!, uTextureSampler: samplers.linear },
      colorAttachments: [
        {
          texture: { size: [tilesX, tilesY], format: VELOCITY_FORMAT },
          publish: "motionBlur.tileMaxY",
        },
      ],
    });

    const [neighborMax] = addRenderPass({
      name: "motionBlur.neighborMax",
      shader: motionBlurNeighborMaxShader,
      uniforms: { uTexture: tiles!, uTextureSampler: samplers.linear },
      colorAttachments: [
        {
          texture: { size: [tilesX, tilesY], format: VELOCITY_FORMAT },
          publish: "motionBlur.neighborMax",
        },
      ],
    });

    addRenderPass({
      name: "motionBlur.main",
      shader: motionBlurShader,
      constants: { MOTION_BLUR_SAMPLES: component.samples ?? 35 },
      uniforms: {
        uTexture: textures.get("color")!,
        uTextureSampler: samplers.linear,
        uMotionBlur,
        uVelocityTexture: velocity,
        // Point-sampled: a motion vector interpolated across a silhouette
        // describes neither of the surfaces that meet there.
        uVelocityTextureSampler: samplers.nearest,
        uNeighborMaxTexture: neighborMax!,
        uNeighborMaxTextureSampler: samplers.nearest,
        uDepthTexture: depth,
        uDepthTextureSampler: samplers.nearest,
      },
      colorAttachments: [
        { texture: {}, publish: ["motionBlur.main", "color"] },
      ],
    });
  },
};

export default motionBlur;
