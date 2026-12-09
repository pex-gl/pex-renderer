import type { Vec3 } from "pex-math";
import type { LightShadowInternals } from "../systems/light.js";
import type { Color } from "../types.js";

export interface AreaLightComponentOptions extends LightShadowInternals {
  color?: Color;
  /**
   * Luminous power in lumens, spread over the emitting surface — the world x
   * and y extent — to give the luminance the shader integrates. Scaling the
   * light up therefore dims it, since the same power covers more area. Halved
   * again when `doubleSided`.
   */
  intensity?: number;
  disk?: boolean;
  doubleSided?: boolean;
  /** Shadow-map rasterizer constant depth bias. */
  depthBias?: number;
  /**
   * Shadow-map rasterizer slope-scaled depth bias, the effective term on a
   * float depth map (raise to remove acne).
   */
  depthBiasSlopeScale?: number;
  /**
   * Upper bound on the applied depth bias to limit peter-panning (0 disables
   * the clamp).
   */
  depthBiasClamp?: number;
  /**
   * Soft-shadow (PCSS) light radius in world units (scaled by the light's world
   * extent): larger widens the penumbra.
   */
  bulbRadius?: number;
  castShadows?: boolean;
  shadowMapSize?: number;
  /** World-space half edges of the emitting surface. Added by the light system. */
  _halfExtentX?: Vec3;
  _halfExtentY?: Vec3;
}

/** The options, with the factory defaults applied. */
export type AreaLightComponent = AreaLightComponentOptions &
  Required<
    Pick<
      AreaLightComponentOptions,
      | "color"
      | "intensity"
      | "disk"
      | "doubleSided"
      | "depthBias"
      | "depthBiasSlopeScale"
      | "depthBiasClamp"
      | "bulbRadius"
      | "castShadows"
      | "shadowMapSize"
    >
  >;

/** A rectangle or disk emitting light from one side, or both. */
export default (options?: AreaLightComponentOptions): AreaLightComponent => ({
  color: [1, 1, 1, 1],
  // Luminous power (lm), spread over the emitting surface: scaling the light
  // up dims it, since the same power covers more area.
  intensity: 1000,
  disk: false,
  doubleSided: false,
  // Shadow-map rasterizer depth bias (see renderer/standard.ts getDepthPipeline).
  // The slope-scaled term is the effective one on a float depth map; raise it to
  // remove acne, clamp to avoid contact detachment (peter-panning).
  depthBias: 1,
  depthBiasSlopeScale: 2,
  depthBiasClamp: 0,
  bulbRadius: 1,
  castShadows: true,
  shadowMapSize: 2048,
  ...options,
});
