import { shaders as SHADERS } from "pex-shaders";

import {
  createBindingAllocator,
  formatShader,
  textureSamplerDeclaration,
} from "./wgsl.js";
import { fullscreenVertex, passStruct } from "./post-processing/common.js";

/**
 * Taps either side of the centre, in source texels. Filament's 21-tap kernel:
 * 11 bilinear fetches per pass.
 *
 * Reference: Filament `PostProcessManager::prepareMipmapSSR`
 * https://github.com/google/filament/blob/main/filament/src/PostProcessManager.cpp
 */
export const GAUSSIAN_PYRAMID_RADIUS = 10;

/**
 * Standard deviation of each pass, in source texels: `6σ - 1` spans the kernel,
 * so it keeps its Gaussian shape. Readers mapping a blur width to a level
 * depend on it.
 */
export const GAUSSIAN_PYRAMID_SIGMA = (2 * GAUSSIAN_PYRAMID_RADIUS + 2) / 6;

/**
 * One axis of one Gaussian pyramid level. Downsamples as it blurs: the target
 * is smaller than the source along the blur axis, so the kernel runs at the
 * source rate before decimating.
 */
export const gaussianBlurShader = (): string => {
  const alloc = createBindingAllocator(1);

  return formatShader(/* wgsl */ `
${passStruct}

struct GaussianBlur {
  axis: vec2f,
  sigma: f32,
  radius: f32,
}
@group(0) @binding(${alloc.next()}) var<uniform> uGaussianBlur: GaussianBlur;

${textureSamplerDeclaration(0, alloc.nextTextureSampler(), "uTexture")}

${fullscreenVertex()}

// Fragment includes
${SHADERS.blurGaussian}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4f {
  // From the bound view rather than uPass.sourceTexelSize: the source is one
  // level of the texture this pass writes, bound as a view.
  let direction = uGaussianBlur.axis / vec2f(textureDimensions(uTexture));

  return gaussianBlur(
    uTexture,
    uTextureSampler,
    input.texCoord0,
    direction,
    uGaussianBlur.sigma,
    uGaussianBlur.radius,
    false
  );
}
`);
};
