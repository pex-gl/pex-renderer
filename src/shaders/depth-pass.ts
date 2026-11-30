import { shaders as SHADERS } from "pex-shaders";

import {
  bindingDeclaration,
  createBindingAllocator,
  frameStruct,
  getTexCoordGetter,
  modelStruct,
  textureMatrixField,
  textureSamplerDeclaration,
  vertexInputStruct,
  vertexAttributes,
  vertexColorAssignment,
  vertexOutputStruct,
  vertexTransform,
  getDefineFlags,
  defineOverrides,
  vertexJitter,
  hookMembers,
  hookBindingsDeclaration,
  vertexDisplacement,
  DISPLACEMENT_FIELDS,
  DISPLACEMENT_FUNCTION,
} from "./wgsl.js";
import type { FeatureField } from "../systems/renderer/base.js";
import type { PipelineShaderOptions } from "../types.js";

const VERTEX_DEFINE = {
  normal: "USE_NORMALS",
  tangent: "USE_TANGENTS",
  texCoord0: "USE_TEXCOORD_0",
  texCoord1: "USE_TEXCOORD_1",
  vertexColor: "USE_VERTEX_COLORS",
  instancedOffset: "USE_INSTANCED_OFFSET",
  instancedScale: "USE_INSTANCED_SCALE",
  instancedRotation: "USE_INSTANCED_ROTATION",
  instancedColor: "USE_INSTANCED_COLOR",
  skin: "USE_SKIN",
} as const;

const MATERIAL_DEFINE = {
  alphaCutoff: "USE_ALPHA_CUTOFF",
  baseColorTexture: "USE_BASE_COLOR_TEXTURE",
  alphaTexture: "USE_ALPHA_TEXTURE",
  displacementTexture: "USE_DISPLACEMENT_TEXTURE",
} as const;

const PASS_DEFINE = {
  linearDepth: "USE_LINEAR_DEPTH",
  normalOutput: "USE_NORMAL_OUTPUT",
  alphaToCoverage: "USE_ALPHA_TO_COVERAGE",
} as const;

export const DEPTH_PASS_VERTEX_FIELDS: readonly FeatureField[] = [
  { key: "texCoord0", define: VERTEX_DEFINE.texCoord0 },
  { key: "offset", define: VERTEX_DEFINE.instancedOffset },
  { key: "scale", define: VERTEX_DEFINE.instancedScale },
  { key: "rotation", define: VERTEX_DEFINE.instancedRotation },
  { key: "joint", define: VERTEX_DEFINE.skin },
  { key: "weight", define: VERTEX_DEFINE.skin },
];

/**
 * Geometry attributes only an alpha test reads. Kept out of
 * {@link DEPTH_PASS_VERTEX_FIELDS} so an opaque shadow caster that happens to
 * carry vertex colors or a second UV set doesn't get its own pipeline variant
 * emitting identical WGSL.
 */
export const DEPTH_PASS_ALPHA_VERTEX_FIELDS: readonly FeatureField[] = [
  { key: "texCoord1", define: VERTEX_DEFINE.texCoord1 },
  { key: "vertexColor", define: VERTEX_DEFINE.vertexColor },
  { key: "color", define: VERTEX_DEFINE.instancedColor },
];

/**
 * Geometry attributes a vertex hook can read through `attributes`, beyond
 * {@link DEPTH_PASS_VERTEX_FIELDS}. The hook runs in every pass, so it has to
 * read the same values here as in the main pass.
 */
export const DEPTH_PASS_HOOK_VERTEX_FIELDS: readonly FeatureField[] = [
  { key: "normal", define: VERTEX_DEFINE.normal },
  { key: "tangent", define: VERTEX_DEFINE.tangent },
  ...DEPTH_PASS_ALPHA_VERTEX_FIELDS,
];

/** Geometry attributes only displacement reads. */
export const DEPTH_PASS_DISPLACEMENT_VERTEX_FIELDS: readonly FeatureField[] = [
  { key: "normal", define: VERTEX_DEFINE.normal },
  { key: "texCoord1", define: VERTEX_DEFINE.texCoord1 },
];

/**
 * Material state the alpha test and displacement need, and nothing else. The
 * alpha test mirrors every term the main pass folds into `data.opacity` — base
 * color alpha, its texture, KHR_materials_alpha's separate map, vertex/instance
 * color — because the two have to agree exactly: a fragment kept here and
 * discarded there leaves depth in front of nothing to shade.
 */
export const DEPTH_PASS_MATERIAL_FIELDS: readonly FeatureField[] = [
  {
    key: "alphaCutoff",
    define: MATERIAL_DEFINE.alphaCutoff,
    wgslType: "f32",
    default: 0,
  },
  {
    key: "baseColor",
    wgslType: "vec4f",
    default: [1, 1, 1, 1],
    requires: MATERIAL_DEFINE.alphaCutoff,
  },
  {
    key: "baseColorTexture",
    define: MATERIAL_DEFINE.baseColorTexture,
    texture: true,
    requires: MATERIAL_DEFINE.alphaCutoff,
  },
  {
    key: "alphaTexture",
    define: MATERIAL_DEFINE.alphaTexture,
    texture: true,
    requires: MATERIAL_DEFINE.alphaCutoff,
  },
  ...DISPLACEMENT_FIELDS,
];

const DISPLACEMENT_STRUCT_FIELDS = DISPLACEMENT_FIELDS.filter(
  (field) => field.wgslType,
)
  .map((field) => `${field.key}: ${field.wgslType},`)
  .join("\n  ");

/**
 * Geometry-only pass: write clip-space depth into the depth attachment, with no
 * fragment stage or color output unless one of the variants below asks for one.
 * Shared by shadow maps and the depth pre-pass, which differ only in what they
 * do with the fragment.
 *
 * USE_NORMAL_OUTPUT is the pre-pass variant: a fragment stage writes the
 * view-space normal to location 0 alongside the depth it already produces, so
 * anything needing geometry before shading (ambient occlusion as a lighting
 * input) has both.
 *
 * USE_LINEAR_DEPTH switches to omni (point) shadows: a fragment stage overrides
 * the depth attachment with the normalized radial distance from the light
 * (length(viewPosition) / far). Radial distance is continuous across all six
 * cube faces, so there is no perspective-depth seam or near-plane precision
 * bunching. Because frag_depth is written explicitly, rasterizer depth bias no
 * longer applies — bias is done in the light shader's compare instead.
 *
 * USE_ALPHA_CUTOFF adds the fragment stage's other job: recompute opacity the
 * way the main pass does and discard below the cutoff. It composes with either
 * variant above.
 *
 * USE_DISPLACEMENT_TEXTURE moves the vertex as the main pass does.
 *
 * USE_ALPHA_TO_COVERAGE resolves that cutout as a coverage mask instead, for a
 * multisampled pre-pass. It needs the normal output: the mask comes from the
 * alpha at location 0, which a depth-only pass has no target for.
 */
export const depthPassShader = (
  defines: Set<string> = new Set(),
  options: PipelineShaderOptions = {},
): string => {
  const hooks = options.hooks || {};
  const { maxJoints = 256 } = options;

  // Fetched whenever defined, not only for what this pass reads: the renderer
  // also defines them for a vertex hook, which has to see the same
  // `attributes` here as in the main pass.
  const vertexFlags = getDefineFlags(VERTEX_DEFINE, defines);
  const materialFlags = getDefineFlags(MATERIAL_DEFINE, defines);
  const passFlags = getDefineFlags(PASS_DEFINE, defines);
  const useNormals = vertexFlags.normal;
  const useSkin = vertexFlags.skin;
  const useLinearDepth = passFlags.linearDepth;
  // A normal target with no normals to put in it still has to be written, so
  // the attachment and the real normal are two separate conditions.
  const useNormalOutput = passFlags.normalOutput;
  const writeNormal = useNormalOutput && useNormals;

  const useAlphaTest = materialFlags.alphaCutoff;
  // Resolve the cutout as coverage rather than a discard. Only the normal
  // output variant can: WebGPU derives the mask from the alpha at location 0,
  // and a depth-only pass has no colour target to supply one.
  const useAlphaToCoverage =
    useAlphaTest && useNormalOutput && passFlags.alphaToCoverage;
  const useBaseColorTexture = useAlphaTest && materialFlags.baseColorTexture;
  const useAlphaTexture = useAlphaTest && materialFlags.alphaTexture;
  const useColor =
    useAlphaTest && (vertexFlags.vertexColor || vertexFlags.instancedColor);
  const useDisplacement = materialFlags.displacementTexture;

  const tc = getTexCoordGetter(options.texCoords ?? {});
  // Only the sets the opacity terms actually sample are carried through, so a
  // second UV set on the geometry costs nothing unless something reads it.
  const texCoordSets = new Set<number>();
  if (useBaseColorTexture) texCoordSets.add(tc("baseColor"));
  if (useAlphaTexture) texCoordSets.add(tc("alpha"));

  // A vertex hook is written once and compiled in every pass that draws the
  // material, so what its shader resolve against in the standard shader has to
  // resolve here too — that pass' fragment includes are the reason a noise
  // chunk finds glslMod there. Only alongside a hook: nothing in a depth-only
  // pass calls any of it.
  const hookPrelude = hooks.vertDeclarationsEnd
    ? [
        SHADERS.math.PI,
        SHADERS.math.TWO_PI,
        SHADERS.math.saturate,
        SHADERS.math.multQuat,
        SHADERS.math.random,
        SHADERS.math.glslMod,
        SHADERS.math.max3,
        SHADERS.encodeDecode,
      ].join("\n")
    : "";

  const materialBindings = createBindingAllocator(1);
  const baseColorTextureBinding = useBaseColorTexture
    ? materialBindings.nextTextureSampler()
    : null;
  const alphaTextureBinding = useAlphaTexture
    ? materialBindings.nextTextureSampler()
    : null;
  const displacementTextureBinding = useDisplacement
    ? materialBindings.nextTextureSampler()
    : null;

  const sampleAlpha = (
    key: string,
    varName: string,
    binding: typeof baseColorTextureBinding,
    channel: string,
  ) =>
    binding
      ? `opacity *= textureSample(${varName}, ${varName}Sampler, (uMaterial.${key}TextureMatrix * vec3f(input.texCoord${tc(key)}, 1.0)).xy).${channel};`
      : "";

  let materialDeclaration = "";
  if (useAlphaTest || useDisplacement) {
    materialDeclaration = /* wgsl */ `struct Material {
  ${useAlphaTest ? "baseColor: vec4f," : ""}
  ${textureMatrixField("baseColorTexture", baseColorTextureBinding)}
  ${textureMatrixField("alphaTexture", alphaTextureBinding)}
  ${useAlphaTest ? "alphaCutoff: f32," : ""}
  ${textureMatrixField("displacementTexture", displacementTextureBinding)}
  ${useDisplacement ? DISPLACEMENT_STRUCT_FIELDS : ""}
}
${bindingDeclaration(2, 0, "uMaterial", "Material", "uniform")}
${textureSamplerDeclaration(2, baseColorTextureBinding, "uBaseColorTexture")}
${textureSamplerDeclaration(2, alphaTextureBinding, "uAlphaTexture")}
${textureSamplerDeclaration(2, displacementTextureBinding, "uDisplacementTexture")}`;
  }

  return /* wgsl */ `
${frameStruct({ extraFields: useLinearDepth ? "far: f32," : "" })}
${materialDeclaration}
${hookBindingsDeclaration(2, materialBindings, hooks.bindings)}

${modelStruct({
  skin: useSkin,
  maxJoints,
})}

${vertexInputStruct(vertexFlags, hookMembers(hooks.attributes))}

${vertexOutputStruct([
  useLinearDepth && { name: "viewPosition", type: "vec3f" },
  writeNormal && { name: "normalView", type: "vec3f" },
  texCoordSets.has(0) && { name: "texCoord0", type: "vec2f" },
  texCoordSets.has(1) && { name: "texCoord1", type: "vec2f" },
  useColor && { name: "color", type: "vec4f" },
  ...hookMembers(hooks.interStage),
])}

${defineOverrides([VERTEX_DEFINE, MATERIAL_DEFINE, PASS_DEFINE], defines)}

${SHADERS.math.quatToMat4}
${useDisplacement ? DISPLACEMENT_FUNCTION : ""}
${hookPrelude}

${hooks.vertDeclarationsEnd ?? ""}

@vertex
fn vertexMain(input: VertexInput) -> VertexOutput {
  // Declared up front: vertexTransform writes output.normalView itself when it
  // is transforming normals.
  var output: VertexOutput;
  ${vertexAttributes(vertexFlags)}
  var position = vec4f(input.position, 1.0);
  var normal = vec3f(0.0, 0.0, 0.0);
  ${useNormals ? "normal = input.normal;" : ""}

  ${useDisplacement ? vertexDisplacement(tc("displacement")) : ""}

  ${hooks.vertBeforeTransform ?? ""}

  ${vertexTransform({
    useSkin,
    instancedScale: vertexFlags.instancedScale,
    instancedRotation: vertexFlags.instancedRotation,
    instancedOffset: vertexFlags.instancedOffset,
    transformNormal: writeNormal,
  })}

  ${hooks.vertEnd ?? ""}

  let viewPosition = uFrame.viewMatrix * positionWorld;
  output.position = uFrame.projectionMatrix * viewPosition;
  ${vertexJitter()}
  ${useLinearDepth ? "output.viewPosition = viewPosition.xyz;" : ""}
  ${texCoordSets.has(0) ? "output.texCoord0 = input.texCoord0;" : ""}
  ${texCoordSets.has(1) ? "output.texCoord1 = input.texCoord1;" : ""}
  ${useColor ? vertexColorAssignment(vertexFlags) : ""}
  return output;
}
${(() => {
  // The three fragment jobs are independent: discard below the alpha cutoff,
  // override depth with radial distance (omni shadows), write the view-space
  // normal (pre-pass). Only the last two produce a value, and they never
  // co-occur, so the stage is assembled rather than written out per variant.
  // Opacity exactly as standard.js computes it — see the note above on the two
  // having to agree — then either reject the fragment or turn the result into a
  // coverage mask.
  let opacityBlock = "";
  if (useAlphaTest) {
    opacityBlock = `var opacity = uMaterial.baseColor.w;
  ${useColor ? "opacity *= input.color.w;" : ""}
  ${sampleAlpha("baseColor", "uBaseColorTexture", baseColorTextureBinding, "w")}
  ${sampleAlpha("alpha", "uAlphaTexture", alphaTextureBinding, "x")}`;
  }
  const discardBlock =
    useAlphaTest && !useAlphaToCoverage
      ? `${opacityBlock}
  if (opacity < uMaterial.alphaCutoff) {
    discard;
  }`
      : "";
  if (useLinearDepth) {
    // The shadow pass view origin is the light, so |viewPosition| is the radial
    // distance from the light; normalize to [0, 1] to store in a depth texture.
    return `@fragment
fn fragmentMain(input: VertexOutput) -> @builtin(frag_depth) f32 {
  ${discardBlock}
  return length(input.viewPosition) / uFrame.far;
}`;
  }

  // Matches standard.js's rescale, so the samples this pass leaves depth in are
  // the ones the opaque pass then shades.
  const coverageExpr = useAlphaToCoverage
    ? `clamp((opacity - uMaterial.alphaCutoff) / max(fwidth(opacity), 1e-4) + 0.5, 0.0, 1.0)`
    : "1.0";

  if (useNormalOutput) {
    // Same encoding the main pass uses for its normal target, so a reader
    // cannot tell which pass produced it.
    return `@fragment
fn fragmentMain(input: VertexOutput, @builtin(front_facing) frontFacing: bool) -> @location(0) vec4f {
  ${useAlphaToCoverage ? opacityBlock : discardBlock}
  ${
    writeNormal
      ? `let frontFacingSign = select(-1.0, 1.0, frontFacing);
  let normalView = normalize(input.normalView) * frontFacingSign;`
      : "let normalView = vec3f(0.0, 0.0, 1.0);"
  }
  return vec4f(normalView * 0.5 + 0.5, ${coverageExpr});
}`;
  }

  // Depth comes out of the rasterizer; the stage exists only to reject.
  return useAlphaTest
    ? `@fragment
fn fragmentMain(input: VertexOutput) {
  ${discardBlock}
}`
    : "";
})()}
`;
};
