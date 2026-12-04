import { fragmentOutputStruct, vertexOutputStruct } from "./wgsl.js";
import type { PipelineShaderOptions } from "../types.js";

/**
 * Copies the main pass's color target into the grab texture, and its depth into
 * alpha: refraction blurs by the distance behind the surface. Without
 * `USE_DEPTH`, alpha is the reversed-Z background: as if nothing were near.
 *
 * `ORTHOGRAPHIC` stores `1 - depth`: near geometry sits close to 1 there, where
 * f16 is too coarse for the distances refraction blurs by.
 *
 * Both textures share the viewport's size and origin, so the fragment position
 * doubles as the source texel coordinate.
 */
export const grabPassShader = (
  defines: Set<string> = new Set(),
  options: PipelineShaderOptions = {},
): string => {
  const hooks = options.hooks || {};
  const useDepth = defines.has("USE_DEPTH");
  const orthographic = defines.has("ORTHOGRAPHIC");

  return /* wgsl */ `
@group(0) @binding(0) var uTexture: texture_2d<f32>;
${
  useDepth
    ? /* wgsl */ `
@group(0) @binding(1) var uDepthTexture: texture_depth_2d;`
    : ""
}

struct VertexInput {
  @location(0) position: vec2f,
}

${vertexOutputStruct([])}

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
  var output: VertexOutput;
  output.position = vec4f(input.position, 0.0, 1.0);
  return output;
}

${hooks.fragDeclarationsEnd ?? ""}

${fragmentOutputStruct()}

@fragment
fn fragmentMain(input: VertexOutput) -> FragmentOutput {
  var output: FragmentOutput;
  let texel = vec2i(input.position.xy);
  let depth = ${useDepth ? "textureLoad(uDepthTexture, texel, 0)" : "0.0"};
  output.color = vec4f(
    textureLoad(uTexture, texel, 0).rgb,
    ${orthographic ? "1.0 - depth" : "depth"}
  );

  ${hooks.fragEnd ?? ""}

  return output;
}
`;
};
