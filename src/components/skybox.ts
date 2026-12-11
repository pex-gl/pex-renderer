import type { Vec3 } from "pex-math";
import type { GpuTexture } from "pex-gpu";

export interface SkyboxComponentOptions {
  sunPosition?: Vec3;
  envMap?: GpuTexture;
  /**
   * Background blur amount, 0 (sharp) to 1 (fully blurred). Sampled from a
   * paired reflectionProbe entity's prefiltered specular cubemap; ignored with
   * a warning if no reflectionProbe is present.
   */
  backgroundBlur?: number;
  /**
   * What calibrates the environment into the luminance (cd/m²) the rest of the
   * lighting is in. Independent of the camera's exposure, which is applied to
   * the result. What it _means_ depends on whether the source's own scale is
   * knowable, and the two cases genuinely differ.
   *
   * For the analytic sky it is **lux**: the irradiance at the reference
   * configuration — sun at zenith, default turbidity — which is measurable
   * because the sky is generated here. The model scales down from there as the
   * sun drops, so a sunset stays a sunset.
   *
   * For an `envMap` it is a **plain multiplier**: a scale applied so that the
   * result comes out in lux, with the lux yours to arrange. A `.hdr` carries no
   * absolute scale, so no number here can claim one — expect to retune it per
   * file. The default suits a map of roughly a third mean radiance, typical of
   * the format.
   *
   * Either way it excludes the sun: the sun disc is far beyond what a half
   * float environment can hold, and belongs to a directional light.
   */
  intensity?: number;
  /**
   * `intensity` resolved against the source's own reference. Added by the
   * skybox system.
   */
  _luminanceScale?: number;
  turbidity?: number;
  rayleigh?: number;
  mieCoefficient?: number;
  mieDirectionalG?: number;
  // Runtime, added by the skybox system.
  dirty?: boolean;
  _skyTexture?: GpuTexture;
  /** A sky bake this frame has not run yet; the reflection probe follows it. */
  _skyTextureChanged?: boolean;
}

/** The options, with the factory defaults applied. */
export type SkyboxComponent = SkyboxComponentOptions &
  Required<
    Pick<
      SkyboxComponentOptions,
      | "backgroundBlur"
      | "intensity"
      | "turbidity"
      | "rayleigh"
      | "mieCoefficient"
      | "mieDirectionalG"
    >
  >;

/**
 * The environment: an analytic sky or an envMap, drawn as background and
 * lighting the scene.
 */
export default (options?: SkyboxComponentOptions): SkyboxComponent => ({
  // Shared
  backgroundBlur: 0,
  // Irradiance the environment produces, in lux — what calibrates it into the
  // luminance (cd/m²) the rest of the lighting is in. Daylight without its sun,
  // which is what an environment carries here.
  intensity: 30_000,
  // Sky
  turbidity: 10,
  rayleigh: 2,
  mieCoefficient: 0.005,
  mieDirectionalG: 0.8,
  // sunPosition,
  // Environment map
  // envMap,
  ...options,
});
