import { shaders as SHADERS } from "pex-shaders";

/** Draws a linear texture to the canvas, sRGB-encoded. */
export const blitShader = (): string => /* wgsl */ `
@group(0) @binding(0) var uTexture: texture_2d<f32>;
@group(0) @binding(1) var uTextureSampler: sampler;

struct VertexOutput {
  @builtin(position) position: vec4f,
  @location(0) texCoord0: vec2f,
}

${SHADERS.encodeDecode}

@vertex
fn vertexMain(@location(0) position: vec2f) -> VertexOutput {
  return VertexOutput(vec4f(position, 0.0, 1.0), position * vec2f(0.5, -0.5) + 0.5);
}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4f {
  return encode(textureSample(uTexture, uTextureSampler, input.texCoord0), SRGB);
}
`;
