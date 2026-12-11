import {
  taaShader,
  taaSharpenShader,
  taaDepthHistoryShader,
} from "../../../shaders/post-processing/taa.js";
import { createHistoryPair, createHistoryTracker } from "./history.js";

import type { PostProcessingEffect } from "../post-processing.js";

const isHistoryValid = createHistoryTracker();

/** Each input is only tested for presence. */
const getResolveDefines = (
  velocity: unknown,
  previousDepth: unknown,
  responsive: unknown,
  emissive: unknown,
) =>
  new Set([
    ...(velocity ? ["USE_TAA_VELOCITY"] : []),
    ...(previousDepth ? ["USE_TAA_DISOCCLUSION"] : []),
    ...(responsive ? ["USE_TAA_RESPONSIVE"] : []),
    ...(emissive ? ["USE_TAA_EMISSIVE"] : []),
  ]);

/**
 * Temporal antialiasing.
 *
 * One resolve pass blending the jittered current frame into an accumulated
 * history, reprojected through this frame's depth. Declared first in the
 * post-processing stage so everything after it — bloom, depth of field, the
 * tonemap — works on a stable image.
 *
 * Two histories alternating by frame parity, because a pass may not read and
 * write one handle. Both are persistent: their contents have to survive to the
 * next frame, which is the one thing the pool's per-frame recycling would
 * otherwise take away.
 */
const taa: PostProcessingEffect = {
  name: "taa",
  // Reprojection needs to know where each surface was, and only geometry can
  // say that for anything that moved on its own — plus, from the same geometry,
  // which surfaces it could not answer for at all.
  colorAttachments: ["velocity", "responsive"],
  declare({
    frameGraph,
    frameIndex,
    renderView,
    samplers,
    textures,
    addRenderPass,
  }) {
    const { cameraEntity, camera } = renderView;
    const component = cameraEntity.postProcessing!.taa!;

    // Reprojection is the whole mechanism, and it reads depth.
    const depth = textures.get("depth");
    if (!depth) return;

    // Set by the engine only while this effect is on, so its absence means the
    // frame was rendered unjittered and there is nothing to accumulate.
    if (!camera._previousViewProjectionMatrix || !camera._jitter) return;

    if (cameraEntity.postProcessing!.smaa) {
      textures.report(
        'both "taa" and "smaa" are enabled. Temporal antialiasing supersedes it — resolving temporally and leaving smaa to blur the result.',
      );
    }

    const viewId = cameraEntity.id;
    const width = renderView.viewport[2];
    const height = renderView.viewport[3];

    const parity = frameIndex % 2;
    const descriptor = {
      width,
      height,
      format: "rgba16float" as GPUTextureFormat,
    };
    const histories = createHistoryPair(
      frameGraph,
      "taa.history",
      viewId,
      descriptor,
    );
    const historyValid = isHistoryValid(cameraEntity, frameIndex, descriptor);

    // Published whenever the scene pass ran with it; without it the resolve
    // falls back to camera reprojection from depth, which is exact for a static
    // scene and drags anything that moved on its own.
    const velocity = textures.get("velocity");

    // One texture read and written in the same frame, which the graph orders
    // for us: the resolve reads what the last frame recorded, and the pass
    // declared after it overwrites that with this frame's. A second output on
    // the resolve would have needed two textures alternating instead.
    const { disocclusionTolerance } = component;
    const previousDepth =
      disocclusionTolerance > 0
        ? frameGraph.createTexture({
            label: `taa.depthHistory.${viewId}`,
            width,
            height,
            // Half floats hold three decimal digits, where the test tolerates
            // whole percents. Their range is the taa chunk's to clamp to.
            format: "r16float",
            persistent: true,
          })
        : undefined;

    const responsive = textures.get("responsive");

    // Resolved alongside the colour image, because it is the same jittered
    // raster: bloom samples it at full resolution and adds the result on top of
    // an image that is already stable, so an unresolved emissive buffer puts
    // the jitter back into the frame it was just taken out of.
    //
    // Its own history pair, since the two accumulate different images — sharing
    // the pass only shares the reprojection, which is what they do agree on.
    const emissive = textures.get("emissive");
    const emissiveHistories =
      emissive &&
      createHistoryPair(frameGraph, "taa.emissiveHistory", viewId, descriptor);

    const defines = getResolveDefines(
      velocity,
      previousDepth,
      responsive,
      emissive,
    );

    // Undoes this frame's raster offset when reading depth or motion vectors.
    // NDC to UV, hence the sign flip on Y — the same conversion motion vectors
    // use (see FRAGMENT_VELOCITY), and the same offset depth of field applies.
    const depthOffset = [camera._jitter[0]! * 0.5, camera._jitter[1]! * -0.5];

    const params = {
      inverseViewProjectionMatrix: camera._inverseViewProjectionMatrix!,
      previousViewProjectionMatrix: camera._previousViewProjectionMatrix,
      inverseProjectionMatrix: camera._inverseProjectionMatrix!,
      previousViewMatrix: camera._previousViewMatrix!,
      texelSize: [1 / width, 1 / height],
      depthOffset,
      blendFactor: component.blendFactor,
      varianceGamma: component.varianceGamma,
      historyValid: historyValid ? 1 : 0,
      disocclusionTolerance,
    };

    const resolveUniforms = {
      uTexture: textures.get("color")!,
      uTextureSampler: samplers.linear,
      uTAA: params,
      uHistoryTexture: histories[1 - parity]!,
      uHistoryTextureSampler: samplers.linear,
      uDepthTexture: depth,
      uDepthTextureSampler: samplers.nearest,
      ...(velocity && {
        uVelocityTexture: velocity,
        // Point-sampled: interpolating motion vectors across a silhouette
        // averages two surfaces that went different ways.
        uVelocityTextureSampler: samplers.nearest,
      }),
      ...(previousDepth && {
        uPreviousDepthTexture: previousDepth,
        uPreviousDepthTextureSampler: samplers.nearest,
      }),
      ...(responsive && {
        uResponsiveTexture: responsive,
        uResponsiveTextureSampler: samplers.nearest,
      }),
    };

    // Its own pass into its own texture, ahead of the resolve and reading
    // exactly what the resolve is about to read — the same history, the same
    // unresolved image. Folding it into the resolve instead would paint the
    // history with the debug colours and then measure the history against a
    // frame it no longer resembles, which reports "clipped" everywhere whatever
    // is actually happening.
    if (component.debug) {
      const debugDefines = new Set(defines);
      debugDefines.delete("USE_TAA_EMISSIVE");

      addRenderPass({
        name: "taa.debug",
        shader: taaShader,
        defines: debugDefines,
        constants: { USE_TAA_DEBUG: true },
        uniforms: resolveUniforms,
        colorAttachments: [{ texture: {}, publish: "taa.debug" }],
      });
    }

    addRenderPass({
      name: "taa.main",
      shader: taaShader,
      defines,
      uniforms: {
        ...resolveUniforms,
        ...(emissiveHistories && {
          uEmissiveTexture: emissive,
          uEmissiveTextureSampler: samplers.linear,
          uEmissiveHistoryTexture: emissiveHistories[1 - parity]!,
          uEmissiveHistoryTextureSampler: samplers.linear,
        }),
      },
      // Writing straight into the history is what makes this one pass rather
      // than a resolve plus a copy: it is both the accumulator and the image
      // everything downstream reads.
      colorAttachments: [
        { texture: histories[parity]!, publish: ["taa.main", "color"] },
        // As "emissive" too: bloom asks for the frame's emissive buffer and has
        // no business knowing whether a temporal filter ran.
        ...(emissiveHistories
          ? [
              {
                texture: emissiveHistories[parity]!,
                publish: ["taa.emissive", "emissive"],
              },
            ]
          : []),
      ],
    });

    // After the resolve has read it, which is the whole reason one texture is
    // enough. Records depth against this frame's view, since that is what the
    // next frame will be testing against.
    if (previousDepth) {
      addRenderPass({
        name: "taa.depthHistory",
        shader: taaDepthHistoryShader,
        uniforms: {
          uTAA: params,
          uDepthTexture: depth,
          uDepthTextureSampler: samplers.nearest,
        },
        colorAttachments: [
          { texture: previousDepth, publish: "taa.depthHistory" },
        ],
      });
    }

    // After the resolve and reading what it published, so the history keeps the
    // unsharpened image: sharpening what is then sharpened again next frame
    // compounds without bound. Skipped entirely at zero, which is what makes it
    // free rather than merely cheap.
    const { sharpness } = component;
    if (sharpness > 0) {
      addRenderPass({
        name: "taa.sharpen",
        shader: taaSharpenShader,
        uniforms: {
          uTexture: textures.get("color")!,
          uTextureSampler: samplers.linear,
          uSharpen: { sharpness },
        },
        colorAttachments: [{ texture: {}, publish: ["taa.sharpen", "color"] }],
      });
    }
  },
};

export default taa;
