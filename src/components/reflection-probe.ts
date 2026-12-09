import type { ExternalImageSource } from "pex-gpu";
import type { Quat } from "pex-math";

/**
 * Pre-baked image-based lighting data (e.g. from a glTF
 * `EXT_lights_image_based` light) that bypasses the reflection-probe system's
 * compute-shader bake pipeline entirely: the specular mips and SH coefficients
 * are uploaded as-is.
 */
export interface ReflectionProbePrebakedData {
  /**
   * `[mip][face]` image sources for the specular cubemap, mip 0 first. Face
   * order matches WebGPU cube array layers (+X, -X, +Y, -Y, +Z, -Z). The mip
   * count becomes the probe's `roughnessLevels` — no resampling to a fixed
   * chain is needed.
   */
  specularImages: ExternalImageSource[][];
  /** Mip 0 face size in pixels. */
  specularImageSize: number;
  /** 9 L2 spherical harmonics coefficients, each `[r, g, b]`. */
  irradianceCoefficients: number[][];
  /** Seeds the probe entity's transform rotation on load. */
  rotation?: Quat;
  /** Multiplier applied to the probe's indirect diffuse + specular output. */
  intensity?: number;
}

export interface ReflectionProbeComponentOptions {
  /** Set to force a rebake of the probe on the next update. */
  dirty?: boolean;
  /** Pre-baked IBL data; when set, bypasses the compute-shader bake pipeline. */
  data?: ReflectionProbePrebakedData;
}

/** Image-based lighting baked from the skybox, or loaded pre-baked. */
export default (
  options?: ReflectionProbeComponentOptions,
): ReflectionProbeComponentOptions => ({
  ...options,
});
