import { smaa as SMAA } from "pex-shaders";

import {
  bindingDeclaration,
  createBindingAllocator,
  formatShader,
  fragmentOutputStruct,
  textureSamplerDeclaration,
} from "../wgsl.js";
import {
  fullscreenVertex,
  passStruct,
  TEXEL_SIZE,
} from "../render-view-pass.js";

// SMAA 1x and T2x, from wgsl-smaa's chunks. Every pass shares the common
// fullscreen vertex stage: the algorithm's search offsets are affine in the
// texture coordinate, so they are derived per fragment from the texel size
// rather than interpolated.
//
// Texture coordinates keep the top-left origin the reference implementation
// assumes, which is also WebGPU's.

/**
 * The renderer's motion vectors point from this frame to the last (see
 * FRAGMENT_VELOCITY), SMAA's the other way round, as a motion blur velocity
 * buffer would.
 */
const decodeVelocity = /* wgsl */ `
fn smaaDecodeVelocity(sample: vec4f) -> vec2f {
  return -sample.rg;
}
`;

/**
 * Pass 1: writes the left/top edge pair, discarding where there is none.
 *
 * Luma or color edges by default, `SMAA_EDGES_DEPTH` for depth ones, and
 * `USE_SMAA_PREDICATION` to lower the luma/color threshold where depth has an
 * edge.
 */
export const smaaEdgesShader = (defines: Set<string> = new Set()): string => {
  const depth = defines.has("SMAA_EDGES_DEPTH");
  const color = defines.has("SMAA_EDGES_COLOR");
  const predication = !depth && defines.has("USE_SMAA_PREDICATION");

  const alloc = createBindingAllocator(1);

  let edgeDetectionCall =
    "smaaDepthEdgeDetection(uDepthTexture, uDepthTextureSampler, input.texCoord0, offsets[0])";
  if (!depth) {
    edgeDetectionCall = `${color ? "smaaColorEdgeDetection" : "smaaLumaEdgeDetection"}(
    uTexture,
    uTextureSampler,
    input.texCoord0,
    offsets[0],
    offsets[1],
    offsets[2],
    ${
      predication
        ? "smaaCalculatePredicatedThreshold(uDepthTexture, uDepthTextureSampler, input.texCoord0, offsets[0])"
        : "vec2f(SMAA_THRESHOLD)"
    }
  )`;
  }

  return formatShader(/* wgsl */ `
${passStruct}

${depth ? "" : textureSamplerDeclaration(0, alloc.nextTextureSampler(), "uTexture")}
${
  depth || predication
    ? textureSamplerDeclaration(
        0,
        alloc.nextTextureSampler(),
        "uDepthTexture",
        "texture_depth_2d",
      )
    : ""
}

${fullscreenVertex()}

// Includes
${SMAA.chunks.edges}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4f {
  let offsets = smaaEdgeDetectionOffsets(input.texCoord0, ${TEXEL_SIZE});

  let edges = ${edgeDetectionCall};

  return vec4f(edges, 0.0, 1.0);
}
`);
};

/**
 * Pass 2: turns edges into per-side blending weights. Subsample indices are
 * zero for 1x, and select the area texture's rows matching the jitter for T2x.
 */
export const smaaWeightsShader = (): string => {
  const alloc = createBindingAllocator(1);

  return formatShader(/* wgsl */ `
${passStruct}

struct SMAA {
  subsampleIndices: vec4f,
}
@group(0) @binding(${alloc.next()}) var<uniform> uSMAA: SMAA;

${textureSamplerDeclaration(0, alloc.nextTextureSampler(), "uEdgesTexture")}
${textureSamplerDeclaration(0, alloc.nextTextureSampler(), "uAreaTexture")}
${textureSamplerDeclaration(0, alloc.nextTextureSampler(), "uSearchTexture")}

${fullscreenVertex()}

// Includes
${SMAA.chunks.weights}

@fragment
fn fragmentMain(input: VertexOutput) -> @location(0) vec4f {
  let viewportSize = uPass.viewportSize;
  let texelSize = ${TEXEL_SIZE};
  let offsets = smaaBlendingWeightCalculationOffsets(input.texCoord0, texelSize);

  return smaaBlendingWeightCalculation(
    uEdgesTexture,
    uEdgesTextureSampler,
    uAreaTexture,
    uAreaTextureSampler,
    uSearchTexture,
    uSearchTextureSampler,
    viewportSize,
    texelSize,
    input.texCoord0,
    input.texCoord0 * viewportSize,
    offsets[0],
    offsets[1],
    offsets[2],
    uSMAA.subsampleIndices
  );
}
`);
};

/**
 * Pass 3: blends each pixel with the neighbour its weights point at.
 * `USE_SMAA_REPROJECTION` also packs the antialiased velocity into alpha, for
 * the temporal resolve, and `USE_SCENE_OUTPUT` blends the scene image too, with
 * the same weights.
 */
export const smaaBlendShader = (defines: Set<string> = new Set()): string => {
  const reprojection = defines.has("USE_SMAA_REPROJECTION");
  const useSceneOutput = defines.has("USE_SCENE_OUTPUT");
  const blendFunction = reprojection
    ? "smaaNeighborhoodBlendingReprojection"
    : "smaaNeighborhoodBlending";
  const velocityArguments = reprojection
    ? `
    uVelocityTexture,
    uVelocityTextureSampler,`
    : "";

  const alloc = createBindingAllocator(1);

  return formatShader(/* wgsl */ `
${passStruct}

${textureSamplerDeclaration(0, alloc.nextTextureSampler(), "uTexture")}
${textureSamplerDeclaration(0, alloc.nextTextureSampler(), "uBlendTexture")}
${
  reprojection
    ? textureSamplerDeclaration(
        0,
        alloc.nextTextureSampler(),
        "uVelocityTexture",
      )
    : ""
}

${useSceneOutput ? bindingDeclaration(0, alloc.next(), "uSceneTexture", "texture_2d<f32>") : ""}

${fullscreenVertex()}

// Includes
${SMAA.chunks.hdr}
${decodeVelocity}
${SMAA.chunks.blend}

${fragmentOutputStruct([useSceneOutput && { name: "scene", type: "vec4f" }])}

@fragment
fn fragmentMain(input: VertexOutput) -> FragmentOutput {
  let texelSize = ${TEXEL_SIZE};
  let offset = smaaNeighborhoodBlendingOffset(input.texCoord0, texelSize);

  var output: FragmentOutput;
  output.color = ${blendFunction}(
    uTexture,
    uTextureSampler,
    uBlendTexture,
    uBlendTextureSampler,${velocityArguments}
    texelSize,
    input.texCoord0,
    offset
  );
  ${
    useSceneOutput
      ? `output.scene = smaaNeighborhoodBlending(
    uSceneTexture,
    uTextureSampler,
    uBlendTexture,
    uBlendTextureSampler,
    texelSize,
    input.texCoord0,
    offset
  );`
      : ""
  }
  ${
    // The resolve reads the packed velocity from alpha.
    useSceneOutput && reprojection ? "output.scene.a = output.color.a;" : ""
  }

  return output;
}
`);
};

/**
 * T2x resolve: this frame's blend output (`uTexture`) with the previous one's
 * (`uHistoryTexture`), both read through `uTextureSampler`.
 * `USE_SMAA_REPROJECTION` follows the velocity to where each pixel was, and
 * takes alpha from the image SMAA started from (`uColorTexture`): the blend
 * packed velocity where the image's own alpha was, and the chain after this
 * composites with it. `USE_SCENE_OUTPUT` resolves the scene image too.
 */
export const smaaResolveShader = (defines: Set<string> = new Set()): string => {
  const reprojection = defines.has("USE_SMAA_REPROJECTION");
  const useSceneOutput = defines.has("USE_SCENE_OUTPUT");

  const alloc = createBindingAllocator(1);
  const textureDeclaration = (name: string) =>
    bindingDeclaration(0, alloc.next(), name, "texture_2d<f32>");

  const resolveFunction = reprojection
    ? "smaaResolveReprojection"
    : "smaaResolve";
  const resolveArguments = [
    "uTextureSampler",
    ...(reprojection ? ["uVelocityTexture", "uVelocityTextureSampler"] : []),
    "input.texCoord0",
  ].join(", ");

  const resolveOutput = (name: string, resolved: string, source: string) =>
    reprojection
      ? `output.${name} = vec4f(
    ${resolved}.rgb,
    textureSampleLevel(${source}, uTextureSampler, input.texCoord0, 0.0).a
  );`
      : `output.${name} = ${resolved};`;

  return formatShader(/* wgsl */ `
${passStruct}

${textureSamplerDeclaration(0, alloc.nextTextureSampler(), "uTexture")}
${textureDeclaration("uHistoryTexture")}
${
  reprojection
    ? `${textureSamplerDeclaration(0, alloc.nextTextureSampler(), "uVelocityTexture")}
${textureDeclaration("uColorTexture")}`
    : ""
}
${
  useSceneOutput
    ? `${textureDeclaration("uSceneTexture")}
${textureDeclaration("uSceneHistoryTexture")}`
    : ""
}
${useSceneOutput && reprojection ? textureDeclaration("uSceneColorTexture") : ""}

${fullscreenVertex()}

// Includes
${SMAA.chunks.hdr}
${decodeVelocity}
${SMAA.chunks.resolve}

${fragmentOutputStruct([useSceneOutput && { name: "scene", type: "vec4f" }])}

@fragment
fn fragmentMain(input: VertexOutput) -> FragmentOutput {
  var output: FragmentOutput;
  ${resolveOutput(
    "color",
    `${resolveFunction}(uTexture, uHistoryTexture, ${resolveArguments})`,
    "uColorTexture",
  )}
  ${
    useSceneOutput
      ? resolveOutput(
          "scene",
          `${resolveFunction}(uSceneTexture, uSceneHistoryTexture, ${resolveArguments})`,
          "uSceneColorTexture",
        )
      : ""
  }

  return output;
}
`);
};
