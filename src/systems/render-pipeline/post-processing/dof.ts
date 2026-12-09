import {
  dofCoCResolveShader,
  dofCompositeShader,
  dofDownsampleShader,
  dofFocusShader,
  dofGatherShader,
  dofPostFilterShader,
  dofPrefilterShader,
  dofTileDilateShader,
  dofTileMaxXShader,
  dofTileMaxYShader,
} from "../../../shaders/post-processing/dof.js";

import type { ResourceHandle } from "../../../frame-graph/types.js";
import type { PostProcessingEffect } from "../post-processing.js";
import type { Entity } from "../../../entity.js";

/**
 * Colour and the signed circle of confusion; the two fields; all half
 * resolution.
 */
const FIELD_FORMAT = "rgba16float" as GPUTextureFormat;

/**
 * A tile is the largest and smallest radius each field reaches inside it.
 *
 * The maxima bound each field's search. The minima say whether the tile
 * describes one surface or several, which is what decides how many rings the
 * gather spends there.
 */
const TILE_FORMAT = "rgba16float" as GPUTextureFormat;

/**
 * Tile size in half-resolution pixels, unless a large radius forces it up.
 *
 * Sets how coarsely the near field's gather radius is quantised: a larger tile
 * spends samples on pixels that did not need them, a smaller one costs more
 * dilation taps to reach the same radius.
 */
const MIN_TILE_SIZE = 8;

/**
 * How many tiles the dilation is allowed to reach, which bounds it at (2r +
 * 1)^2 taps. Growing the tiles instead is what keeps that square from following
 * the radius: a 5% radius at 1080p reaches four tiles of eight, but a 20% one
 * at 4K would reach twenty-seven, and the dilation would cost more than the
 * gather it exists to make cheap.
 *
 * The tile is sized against one less than this, because the reach is the radius
 * plus the extra tile the bilinear read needs — sizing against the whole budget
 * spends it before that tile is added and lands at `MAX_DILATE_RADIUS + 1`.
 */
const MAX_DILATE_RADIUS = 4;

/**
 * Below this there is no disc to speak of and the transition blur has it
 * covered.
 */
const MIN_COC_RADIUS = 0.5;

/**
 * Weight given to this frame when accumulating the circle of confusion.
 *
 * Its own constant rather than temporal antialiasing's: this averages a
 * sub-pixel coverage over the whole jitter sequence. The reciprocal is roughly
 * the frames it averages, against a sequence of eight.
 */
const COC_BLEND_FACTOR = 0.1;

/**
 * What the last frame left behind, so this one can tell whether the circle of
 * confusion history holds anything worth blending. Weak, so a discarded camera
 * does not pin an entry.
 *
 * @internal
 */
export interface CoCHistoryState {
  width: number;
  height: number;
  frameIndex: number;
}
const cocStates = new WeakMap<Entity, CoCHistoryState>();

/**
 * Depth of field.
 *
 * First of the image-space effects after the temporal resolve, because it reads
 * a circle of confusion per pixel from the depth buffer: motion blur smears the
 * image out of correspondence with that depth, and defocusing a streak by the
 * depth of whatever it passes over is wrong at every pixel of it. Before bloom
 * for the same reason — out-of-focus highlights should glare as the bokeh shows
 * them, not as the sharp image would.
 *
 * The gather is the only pass that costs anything, and it runs at a quarter of
 * the pixels. See the `depthOfField` chunk for why the work is split this way.
 */
const dof: PostProcessingEffect = {
  name: "dof",
  declare({
    frameGraph,
    frameIndex,
    renderView,
    textures,
    samplers,
    addRenderPass,
  }) {
    const depth = textures.get("depth");
    if (!depth) return;

    const { viewport } = renderView;
    const cameraEntity = renderView.cameraEntity;
    const camera = renderView.camera;
    const postProcessing = cameraEntity.postProcessing!;
    const component = postProcessing.dof!;
    const viewId = cameraEntity.id;

    const width = viewport[2];
    const height = viewport[3];
    const halfWidth = Math.max(1, Math.ceil(width / 2));
    const halfHeight = Math.max(1, Math.ceil(height / 2));
    const halfSize = [halfWidth, halfHeight];

    // Everything below measures in half-resolution pixels of radius, so the cap
    // converts once here: a fraction of viewport height, which is what keeps a
    // given setting blurring over the same fraction of the image at every
    // resolution.
    const maxCoCRadius = (component.maxCoCRadius ?? 0.05) * height * 0.5;
    if (maxCoCRadius < MIN_COC_RADIUS) return;

    const tilePixels = Math.max(
      MIN_TILE_SIZE,
      Math.ceil(maxCoCRadius / (MAX_DILATE_RADIUS - 1)),
    );
    const tilesX = Math.ceil(halfWidth / tilePixels);
    const tilesY = Math.ceil(halfHeight / tilePixels);
    const tileSize = [tilesX, tilesY];

    // At least one of each: the gather divides by the ring count and steps the
    // angle by the sample count, so zero is a division by zero that reaches the
    // tap offsets as NaN rather than as a missing effect.
    const nearRings = Math.max(1, Math.round(component.nearRings ?? 8));
    const farRings = Math.max(1, Math.round(component.farRings ?? 8));
    const samples = Math.max(1, Math.round(component.samples ?? 6));

    // The footprint one tap stands for, which sets how deep the chain has to
    // go. Rings are evenly spaced, so the level has to cover the larger of the
    // radial gap and the arc.
    //
    // At the cap, which is where the chain is deepest: the gather takes one
    // ring per pixel of radius until the cap binds, so the widest spacing it
    // can ever ask for is the one this radius produces. The smaller of the two
    // caps, since that is the field whose rings spread furthest apart.
    const ringCap = Math.min(nearRings, farRings);
    const spacing = Math.max(
      maxCoCRadius / ringCap,
      (2 * Math.PI * maxCoCRadius) / (ringCap * samples),
    );
    // One level past that spacing, bounded by what the half-resolution image
    // actually has. Derived rather than a constant: a chain shorter than it
    // needs puts the sample pattern back into the image.
    const mipLevelCount = Math.max(
      1,
      Math.min(
        1 + Math.floor(Math.log2(Math.max(1, Math.min(halfWidth, halfHeight)))),
        1 + Math.ceil(Math.log2(Math.max(spacing, 1))),
      ),
    );

    const physical = component.physical ?? true;
    const focusOnScreenPoint = !!component.focusOnScreenPoint;
    const chromaticAberration = component.chromaticAberration ?? 0;

    const defines = new Set(
      focusOnScreenPoint ? ["USE_FOCUS_ON_SCREEN_POINT"] : [],
    );

    // Packed by member name against DepthOfFieldParams, so a key that does not
    // exist there throws rather than shifting everything after it.
    const uDoFParams = {
      texelSize: [1 / width, 1 / height],
      halfTexelSize: [1 / halfWidth, 1 / halfHeight],
      screenPoint: component.screenPoint ?? [0.5, 0.5],
      // The tile grid is a whole number of tiles, so it covers `tilesX *
      // tilePixels >= halfWidth`. Addressing it with the image's own UV assumes
      // those are equal — true only when the width divides — and otherwise
      // drifts by up to a whole tile towards the far edge, which eats the slack
      // the dilation carries for the bilinear read and clips the near field's
      // reach there.
      tileScale: [
        halfWidth / (tilesX * tilePixels),
        halfHeight / (tilesY * tilePixels),
      ],
      inverseProjectionMatrix: camera._inverseProjectionMatrix!,
      // m -> mm, the unit the thin lens model works in.
      focusDistance: (component.focusDistance ?? 7) * 1000,

      focalLength: camera._focalLength!,
      fStop: camera.fStop!,
      // Sensor millimetres to half-resolution pixels of radius: one halving for
      // diameter to radius, one for the grid. The sensor height is the one the
      // camera system fitted to the viewport, so this follows sensorFit rather
      // than assuming the frame is filled.
      cocScale: (height * 0.25) / camera._sensorHeight!,
      focusScale: component.focusScale ?? 1,

      blurScale: (component.blurriness ?? 0.03) * height * 0.5,
      focusRange: (component.focusRange ?? 1) * 1000,
      // Zero would make the ramp a step at the edge of the in-focus zone, and
      // pow(0, 0) is 1 rather than 0.
      focusFalloff: Math.max(component.focusFalloff ?? 1, 1e-3),

      maxCoCRadius,
      chromaticAberration,
      luminanceThreshold: component.luminanceThreshold ?? 0.7,
      luminanceGain: component.luminanceGain ?? 0,
      luminanceKnee: component.luminanceKnee ?? 0.5,
      // The diaphragm is the camera's, not this effect's: the lens flare images
      // the same opening as its starburst.
      blades: postProcessing.blades ?? 0,
      bladeRotation: postProcessing.bladeRotation ?? 0,
      bladeCurvature: postProcessing.bladeCurvature ?? 0,
    };

    const depthUniforms = {
      uDepthTexture: depth,
      // Point sampled: a depth interpolated across a silhouette describes
      // neither of the surfaces that meet there.
      uDepthTextureSampler: samplers.nearest,
    };

    const [focus] = focusOnScreenPoint
      ? addRenderPass({
          name: "dof.focus",
          shader: dofFocusShader,
          uniforms: { uDoFParams, ...depthUniforms },
          colorAttachments: [
            { texture: { size: [1, 1] }, publish: "dof.focus" },
          ],
        })
      : [];

    const focusUniforms = focus && {
      uFocusTexture: focus,
      uFocusTextureSampler: samplers.nearest,
    };

    // Accumulated over the jitter sequence when there is one; see
    // `dofResolveCoC` for why it has to be. Nothing to resolve when the raster
    // is not jittered, and then this costs nothing at all.
    const jitter = camera._jitter;
    const resolveCoC =
      !!jitter &&
      (jitter[0] !== 0 || jitter[1] !== 0) &&
      !!camera._previousViewProjectionMatrix &&
      !!camera._inverseViewProjectionMatrix;

    let resolvedCoC;
    if (resolveCoC) {
      const cocDescriptor = {
        width,
        height,
        // One channel; half floats hold a radius in pixels far past the cap.
        format: "r16float" as GPUTextureFormat,
        persistent: true,
      };
      // Two, alternating by frame parity: a pass may not read and write one
      // handle, and both have to survive to the next frame.
      const parity = frameIndex % 2;
      const cocHistories = [
        frameGraph.createTexture({
          label: `dof.cocHistory0.${viewId}`,
          ...cocDescriptor,
        }),
        frameGraph.createTexture({
          label: `dof.cocHistory1.${viewId}`,
          ...cocDescriptor,
        }),
      ];

      const state = cocStates.get(cameraEntity);
      const historyValid =
        !camera._temporalReset &&
        state &&
        state.width === width &&
        state.height === height &&
        state.frameIndex === frameIndex - 1;
      cocStates.set(cameraEntity, { width, height, frameIndex });

      // Published only while something asked the scene pass for it; without it
      // the reprojection is the camera's alone.
      const velocity = textures.get("velocity");

      addRenderPass({
        name: "dof.cocResolve",
        shader: dofCoCResolveShader,
        defines: new Set([
          ...defines,
          ...(velocity ? ["USE_DOF_COC_VELOCITY"] : []),
        ]),
        constants: { USE_DOF_PHYSICAL: physical },
        uniforms: {
          uDoFParams,
          uTAA: {
            inverseViewProjectionMatrix: camera._inverseViewProjectionMatrix!,
            previousViewProjectionMatrix: camera._previousViewProjectionMatrix!,
            inverseProjectionMatrix: camera._inverseProjectionMatrix!,
            previousViewMatrix: camera._previousViewMatrix!,
            texelSize: [1 / width, 1 / height],
            // Undoes the raster's sub-pixel offset when reading what the scene
            // pass wrote. NDC to UV, hence the sign flip on Y.
            depthOffset: [jitter[0]! * 0.5, jitter[1]! * -0.5],
            blendFactor: COC_BLEND_FACTOR,
            varianceGamma: 0,
            historyValid: historyValid ? 1 : 0,
            disocclusionTolerance: 0,
          },
          ...depthUniforms,
          ...focusUniforms,
          uHistoryTexture: cocHistories[1 - parity]!,
          uHistoryTextureSampler: samplers.linear,
          ...(velocity && {
            uVelocityTexture: velocity,
            // Point sampled: interpolating motion vectors across a silhouette
            // averages two surfaces that went different ways.
            uVelocityTextureSampler: samplers.nearest,
          }),
        },
        colorAttachments: [
          { texture: cocHistories[parity]!, publish: "dof.cocResolve" },
        ],
      });

      resolvedCoC = cocHistories[parity]!;
    }

    // Point sampled: already at full resolution, and interpolating it would
    // round the silhouettes the resolve just settled.
    const cocUniforms = resolvedCoC
      ? { uCoCTexture: resolvedCoC, uCoCTextureSampler: samplers.nearest }
      : { ...depthUniforms, ...focusUniforms };
    const cocDefines = resolvedCoC ? ["USE_DOF_RESOLVED_COC"] : [];

    const [prefilter] = addRenderPass({
      name: "dof.prefilter",
      shader: dofPrefilterShader,
      defines: new Set([...defines, ...cocDefines]),
      constants: { USE_DOF_PHYSICAL: physical },
      uniforms: {
        uTexture: textures.get("color")!,
        uTextureSampler: samplers.linear,
        uDoFParams,
        ...cocUniforms,
      },
      colorAttachments: [
        {
          texture: { size: halfSize, format: FIELD_FORMAT, mipLevelCount },
          publish: "dof.prefilter",
        },
      ],
    }) as [ResourceHandle];

    // Filled here rather than by a generic reduction: a box filter averages the
    // circle of confusion in alpha along with the colour, and a coarse texel
    // straddling a silhouette then claims a radius between the two surfaces' —
    // which spreads the sharp one as far as the blurry one and smears content
    // past the edge it belongs to.
    for (let level = 1; level < mipLevelCount; level++) {
      addRenderPass({
        name: `dof.downsample[${level}]`,
        shader: dofDownsampleShader,
        // Not a read edge: the level below is a view of the texture this pass
        // writes, ordered by the write-after-write against the pass filling it.
        uniforms: {
          uTexture: frameGraph.getTextureView(prefilter, {
            baseMipLevel: level - 1,
          }),
          uTextureSampler: samplers.linear,
        },
        colorAttachments: [
          {
            texture: frameGraph.getTextureView(prefilter, {
              baseMipLevel: level,
            }),
            publish: `dof.downsample[${level}]`,
          },
        ],
      });
    }

    const tileConstants = {
      DOF_TILE_SIZE: tilePixels,
      // How many tiles a maximum-radius disc spans, and so how far the dilation
      // has to look to find one. One more than that, because the gather reads
      // this interpolated: the four tiles it blends are centred up to a tile
      // away from the pixel asking. It widens the region a large radius applies
      // to by one tile, and cannot raise the radius itself. Bounded at
      // MAX_DILATE_RADIUS by how the tile was sized above.
      DOF_TILE_DILATE_RADIUS: Math.ceil(maxCoCRadius / tilePixels) + 1,
    };

    const [rows] = addRenderPass({
      name: "dof.tileMaxX",
      shader: dofTileMaxXShader,
      constants: tileConstants,
      uniforms: { uTexture: prefilter, uTextureSampler: samplers.linear },
      colorAttachments: [
        {
          texture: { size: [tilesX, halfHeight], format: TILE_FORMAT },
          publish: "dof.tileMaxX",
        },
      ],
    });

    const [tiles] = addRenderPass({
      name: "dof.tileMaxY",
      shader: dofTileMaxYShader,
      constants: tileConstants,
      uniforms: { uTexture: rows!, uTextureSampler: samplers.linear },
      colorAttachments: [
        {
          texture: { size: tileSize, format: TILE_FORMAT },
          publish: "dof.tileMaxY",
        },
      ],
    });

    const [dilated] = addRenderPass({
      name: "dof.tileDilate",
      shader: dofTileDilateShader,
      constants: tileConstants,
      uniforms: { uTexture: tiles!, uTextureSampler: samplers.linear },
      colorAttachments: [
        {
          texture: { size: tileSize, format: TILE_FORMAT },
          publish: "dof.tileDilate",
        },
      ],
    });

    const [far, near] = addRenderPass({
      name: "dof.far",
      shader: dofGatherShader,
      constants: {
        DOF_NEAR_RINGS: nearRings,
        DOF_FAR_RINGS: farRings,
        DOF_SAMPLES: samples,
        DOF_MAX_MIP: mipLevelCount - 1,
        USE_DOF_RING_OCCLUSION: component.ringOcclusion ?? true,
      },
      uniforms: {
        uTexture: prefilter,
        uTextureSampler: samplers.linear,
        uDoFParams,
        // The same texture the chain input is bound to, for its alpha alone.
        // A tap's weight is an inverse disc area, singular for a small radius,
        // so a radius interpolated across a silhouette belongs to neither
        // surface and outweighs the real foreground beside it by orders of
        // magnitude. Colour keeps the filtered binding above: point sampling
        // that too would save the fetch and draw a bright texel of a coarse
        // level as a hard square.
        uCoCTexture: prefilter,
        uCoCTextureSampler: samplers.nearest,
        uTileTexture: dilated!,
        // Interpolated, so the near field's gather radius varies continuously
        // instead of stepping at tile borders.
        uTileTextureSampler: samplers.linear,
      },
      colorAttachments: [
        {
          texture: { size: halfSize, format: FIELD_FORMAT },
          publish: "dof.far",
        },
        {
          texture: { size: halfSize, format: FIELD_FORMAT },
          publish: "dof.near",
        },
      ],
    });

    let farField = far!;
    let nearField = near!;

    if (component.postFilter ?? true) {
      [farField, nearField] = addRenderPass({
        name: "dof.farBlur",
        shader: dofPostFilterShader,
        uniforms: {
          uTexture: far!,
          uTextureSampler: samplers.linear,
          uNearTexture: near!,
          // Point sampled, unlike the far field's tent beside it: the near
          // filter's nine taps have to be nine texels, and interpolating would
          // average a speck back in before the median could reject it.
          uNearTextureSampler: samplers.nearest,
        },
        colorAttachments: [
          {
            texture: { size: halfSize, format: FIELD_FORMAT },
            publish: "dof.farBlur",
          },
          {
            texture: { size: halfSize, format: FIELD_FORMAT },
            publish: "dof.nearBlur",
          },
        ],
      }) as [ResourceHandle, ResourceHandle];
    }

    addRenderPass({
      name: "dof.main",
      shader: dofCompositeShader,
      defines: new Set([
        ...defines,
        ...cocDefines,
        ...(component.debug ? ["USE_DOF_DEBUG"] : []),
      ]),
      constants: {
        USE_DOF_PHYSICAL: physical,
        USE_DOF_CHROMATIC_ABERRATION: chromaticAberration > 0,
        USE_DOF_TRANSITION_BLUR: component.transitionBlur ?? true,
      },
      uniforms: {
        uTexture: textures.get("color")!,
        uTextureSampler: samplers.linear,
        uDoFParams,
        ...cocUniforms,
        // Bilinear: both fields are half resolution, and the near one is
        // premultiplied so interpolating it is still a valid image.
        uFarTexture: farField,
        uFarTextureSampler: samplers.linear,
        uNearTexture: nearField,
        uNearTextureSampler: samplers.linear,
        ...(component.debug && {
          uTileTexture: dilated!,
          uTileTextureSampler: samplers.linear,
        }),
      },
      colorAttachments: [
        { texture: {}, publish: ["dof.main", "color"] },
        // Written alongside the image, not instead of it: the picker blits this
        // one directly, bypassing the tone map everything downstream applies.
        ...(component.debug
          ? [{ texture: { format: FIELD_FORMAT }, publish: "dof.debug" }]
          : []),
      ],
    });
  },
};

export default dof;
