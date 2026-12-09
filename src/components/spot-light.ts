import type { LightShadowInternals } from "../systems/light.js";
import type { Color } from "../types.js";

export interface SpotLightComponentOptions extends LightShadowInternals {
  color?: Color;
  /**
   * Luminous power in lumens; the light system converts it to the axial
   * luminous intensity the shader integrates, by `focusedSpot`.
   *
   * `KHR_lights_punctual` measures spot lights in candela instead; the glTF
   * loader converts.
   */
  intensity?: number;
  /** Outer cone half-angle in radians, past which the light contributes nothing. */
  outerConeAngle?: number;
  /** Cone half-angle in radians within which the light is at full intensity. */
  innerConeAngle?: number;
  /**
   * Concentrate the luminous power into the cone (Φ =
   * 2π(1−cos`outerConeAngle`)I) rather than spreading it over a hemisphere (Φ =
   * πI), so narrowing the beam brightens it the way a real fixture does. Off by
   * default, which decouples brightness from the cone angle.
   */
  focusedSpot?: boolean;
  /**
   * Distance at which the light stops contributing, in meters. Infinite by
   * default, matching glTF — the cutoff bounds the light's shadow map and
   * culling work, it is not what makes it fall off.
   */
  range?: number;
  /** 1/`range`², or 0 when infinite. Added by the light system. */
  _invSqrFalloff?: number;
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
  /** Soft-shadow (PCSS) light radius in world units: larger widens the penumbra. */
  bulbRadius?: number;
  castShadows?: boolean;
  shadowMapSize?: number;
}

/** The options, with the factory defaults applied. */
export type SpotLightComponent = SpotLightComponentOptions &
  Required<
    Pick<
      SpotLightComponentOptions,
      | "color"
      | "intensity"
      | "outerConeAngle"
      | "innerConeAngle"
      | "focusedSpot"
      | "range"
      | "depthBias"
      | "depthBiasSlopeScale"
      | "depthBiasClamp"
      | "bulbRadius"
      | "castShadows"
      | "shadowMapSize"
    >
  >;

/** A cone of light along the entity's forward direction. */
export default (options?: SpotLightComponentOptions): SpotLightComponent => ({
  color: [1, 1, 1, 1],
  // Luminous power (lm), about a 75 W incandescent bulb.
  intensity: 1000,
  outerConeAngle: Math.PI / 4,
  innerConeAngle: 0,
  // Concentrate the power into the cone rather than spreading it over a
  // hemisphere, so narrowing the beam brightens it the way a real fixture does.
  focusedSpot: false,
  // Infinite, matching KHR_lights_punctual: the cutoff is an optimisation, not
  // a look, and inverse-square already ends the light's reach.
  range: Infinity,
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
