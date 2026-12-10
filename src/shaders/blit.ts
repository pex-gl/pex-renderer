import { shaders as SHADERS } from "pex-shaders";

import { getGamutFunction } from "./gamut.js";
import type { Gamut } from "./gamut.js";

/** Draws a linear texture to the canvas, sRGB-encoded. */
export const blitShader = (from: Gamut = "srgb", to: Gamut = from): string => {
  const convertGamut = getGamutFunction(from, to);

  return /* wgsl */ `
@group(0) @binding(0) var uTexture: texture_2d<f32>;
@group(0) @binding(1) var uTextureSampler: sampler;

struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) texCoord0: vec2f,
}

${SHADERS.encodeDecode}
${convertGamut ? SHADERS.gamut : ""}

@vertex
fn vertexMain(@location(0) position: vec2f) -> VertexOutput {
  return VertexOutput(vec4f(position, 0.0, 1.0), position * vec2f(0.5, -0.5) + 0.5);
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4f {
  ${convertGamut ? "var" : "let"} color = textureSample(uTexture, uTextureSampler, input.texCoord0);
  ${convertGamut ? `color = vec4f(max(${convertGamut}(color.rgb), vec3f(0.0)), color.a);` : ""}
  return encode(color, SRGB);
}
`;
};
