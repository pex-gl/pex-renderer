import type { LightShadowInternals } from "../systems/light.js";
import type { Color } from "../types.js";

export interface DirectionalLightComponentOptions extends LightShadowInternals {
  color?: Color;
  /**
   * Illuminance in lux (lm/m²) on a surface facing the light — the unit
   * `KHR_lights_punctual` uses. Distance-independent: a directional light is
   * infinitely far away, so it does not fall off. Midday sun is around 100 000
   * lx, an overcast sky around 1000 lx.
   */
  intensity?: number;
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
   * Soft-shadow (PCSS) light size. A directional light is at infinity, so this
   * reads as an angular size relative to the shadow frustum: larger widens the
   * penumbra.
   */
  bulbRadius?: number;
  castShadows?: boolean;
  shadowMapSize?: number;
}

/** The options, with the factory defaults applied. */
export type DirectionalLightComponent = DirectionalLightComponentOptions &
  Required<
    Pick<
      DirectionalLightComponentOptions,
      | "color"
      | "intensity"
      | "depthBias"
      | "depthBiasSlopeScale"
      | "depthBiasClamp"
      | "bulbRadius"
      | "castShadows"
      | "shadowMapSize"
    >
  >;

/** Parallel light from infinitely far away, oriented by the entity's rotation. */
export default (
  options?: DirectionalLightComponentOptions,
): DirectionalLightComponent => ({
  color: [1, 1, 1, 1],
  // Illuminance (lx). A clear midday sun, which the camera's default exposure
  // is metered for.
  intensity: 100_000,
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
