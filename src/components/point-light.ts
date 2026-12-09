import type { LightShadowInternals } from "../systems/light.js";
import type { Color } from "../types.js";

export interface PointLightComponentOptions extends LightShadowInternals {
  color?: Color;
  /**
   * Luminous power in lumens, radiated equally in every direction: the light
   * system divides by 4π to get the luminous intensity the shader integrates. A
   * 75 W incandescent bulb is around 1000 lm.
   *
   * `KHR_lights_punctual` measures point lights in candela instead; the glTF
   * loader converts.
   */
  intensity?: number;
  /**
   * Distance at which the light stops contributing, in meters. Infinite by
   * default, matching glTF — the cutoff bounds the light's shadow map and
   * culling work, it is not what makes it fall off.
   */
  range?: number;
  /** 1/`range`², or 0 when infinite. Added by the light system. */
  _invSqrFalloff?: number;
  /**
   * Shadow-map bias as a fraction of the light's far plane, applied to the
   * depth compare. Point lights write radial distance to `frag_depth`, which
   * the rasterizer's `depthBias` does not apply to — hence a different term
   * from the one every other light takes.
   */
  depthBiasNormalized?: number;
  bulbRadius?: number;
  castShadows?: boolean;
  shadowMapSize?: number;
}

/** The options, with the factory defaults applied. */
export type PointLightComponent = PointLightComponentOptions &
  Required<
    Pick<
      PointLightComponentOptions,
      | "color"
      | "intensity"
      | "range"
      | "depthBiasNormalized"
      | "bulbRadius"
      | "castShadows"
      | "shadowMapSize"
    >
  >;

/** Light radiating equally in every direction from the entity's position. */
export default (options?: PointLightComponentOptions): PointLightComponent => ({
  color: [1, 1, 1, 1],
  // Luminous power (lm), about a 75 W incandescent bulb. Reads as almost
  // nothing against the default sun; an interior wants the camera stopped down
  // to match, the way a real one would be.
  intensity: 1000,
  // Infinite, matching KHR_lights_punctual: the cutoff is an optimisation, not
  // a look, and inverse-square already ends the light's reach.
  range: Infinity,
  // A point light writes radial distance to frag_depth, which the rasterizer's
  // depth bias does not apply to, so the bias is a fraction of the light's far
  // plane applied to the compare instead — and so scales with scene size.
  depthBiasNormalized: 0.005,
  bulbRadius: 1,
  castShadows: true,
  shadowMapSize: 2048,
  ...options,
});
