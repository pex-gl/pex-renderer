import type { Color } from "../types.js";

export interface AmbientLightComponentOptions {
  color?: Color;
  /**
   * Luminance in cd/m², the same unit as image-based lighting: a stand-in for
   * an environment of uniform brightness rather than an extra lamp.
   */
  intensity?: number;
  /**
   * `intensity`, unconverted — the shaders take luminance. Added by the light
   * system.
   */
  _intensity?: number;
}

/** The options, with the factory defaults applied. */
export type AmbientLightComponent = AmbientLightComponentOptions &
  Required<Pick<AmbientLightComponentOptions, "color" | "intensity">>;

/**
 * Uniform light from every direction, in the luminance unit of image-based
 * lighting.
 */
export default (
  options?: AmbientLightComponentOptions,
): AmbientLightComponent => ({
  color: [1, 1, 1, 1],
  // Luminance (cd/m²), the unit image-based lighting uses: a stand-in for an
  // environment of uniform brightness, not an extra lamp.
  intensity: 1,
  ...options,
});
