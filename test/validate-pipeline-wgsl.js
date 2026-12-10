// Compiles representative option combinations of the WGSL pipeline shaders
// (shaders/*.js) through Dawn's real WGSL front-end, the same way pex-shaders'
// test/validate-wgsl.js does for its chunks.
//
// Pipeline shaders are self-contained generator functions -
// (defines, options) => wgslString - each producing one module with both a
// @vertex and a @fragment entry point, so each variant below is compiled as
// a single complete module, no stub types/overrides needed.
//
// Imported from lib/, so it needs a build first (like test/frame-graph.js).

import { create, globals } from "webgpu";

// Before importing the shaders: they reach pex-gpu, which reads WebGPU
// constants (GPUBufferUsage and friends) at module evaluation time.
Object.assign(globalThis, globals);

const shaders = await import("../lib/shaders/index.js");

const {
  basic,
  standard,
  blit,
  reversibleToneMap,
  depthPass,
  depthResolve,
  error,
  gaussianPyramid,
  grabPass,
  line,
  overlay,
  sky,
  skybox,
  postProcessing,
} = shaders;

const gpu = create([]);
const adapter = await gpu.requestAdapter();
if (!adapter) {
  console.error("No WebGPU adapter available in this environment.");
  process.exit(1);
}
const device = await adapter.requestDevice();

let errorCount = 0;
let warningCount = 0;

async function check(label, code) {
  const module = device.createShaderModule({ code });
  const info = await module.getCompilationInfo();
  const errors = info.messages.filter((m) => m.type === "error");
  const warnings = info.messages.filter((m) => m.type === "warning");
  errorCount += errors.length;
  warningCount += warnings.length;

  if (errors.length === 0) {
    console.log(`ok - ${label}`);
    return;
  }

  console.log(`FAIL - ${label}`);
  const lines = code.split("\n");
  for (const message of info.messages) {
    console.log(`  [${message.type}] ${message.lineNum}:${message.linePos} ${message.message}`);
    if (message.lineNum) {
      const start = Math.max(0, message.lineNum - 2);
      const end = Math.min(lines.length, message.lineNum + 1);
      for (let i = start; i < end; i++) console.log(`    ${i + 1}: ${lines[i]}`);
    }
  }
}

// Material hooks, exercised on every generator that takes them: the shader
// text is only half of it, since attributes, inter-stage variables and bindings
// are placed by the generator (locations after the pass' own, bindings after
// its material textures) and a collision there is a compile error rather than a
// wrong pixel.
const HOOKS = {
  attributes: { instanceTint: "vec3f" },
  interStage: { tint: "vec3f", noiseAmount: "f32" },
  bindings: { time: "f32", noiseTexture: "texture_2d<f32>" },
  vertDeclarationsEnd: "fn hookWobble(p: vec3f, t: f32) -> vec3f { return p + vec3f(sin(t), 0.0, 0.0); }",
  vertBeforeTransform: `position = vec4f(hookWobble(position.xyz, uHooks.time), position.w);
  output.tint = input.instanceTint;
  output.noiseAmount = position.y;`,
  vertEnd: "// hook",
  fragDeclarationsEnd: "const HOOK_MIX: f32 = 0.3;",
  fragEnd: `output.color = vec4f(
    mix(output.color.rgb, input.tint, HOOK_MIX) * input.noiseAmount *
      textureSample(noiseTexture, noiseTextureSampler, vec2f(0.5)).rgb,
    output.color.a
  );`,
};

// The vertex half alone, which is what a depth pass compiles: the same hook
// object draws the shadow map and the pre-pass, so what it declares has to
// place itself there too.
const VERTEX_HOOKS = {
  attributes: HOOKS.attributes,
  interStage: HOOKS.interStage,
  bindings: HOOKS.bindings,
  vertDeclarationsEnd: HOOKS.vertDeclarationsEnd,
  vertBeforeTransform: HOOKS.vertBeforeTransform,
  vertEnd: HOOKS.vertEnd,
};

const basicVariants = [
  { name: "default", defines: new Set() },
  { name: "vertex+instanced color", defines: new Set(["USE_VERTEX_COLORS", "USE_INSTANCED_COLOR"]) },
  { name: "full instancing", defines: new Set(["USE_INSTANCED_OFFSET", "USE_INSTANCED_SCALE", "USE_INSTANCED_ROTATION", "USE_INSTANCED_COLOR"]) },
  { name: "MSAA + draw buffers", defines: new Set(["USE_MSAA"]), options: { outputs: { normal: true, emissive: true, velocity: true, responsive: true } } },
  { name: "hooks", defines: new Set(["USE_VERTEX_COLORS", "USE_INSTANCED_OFFSET"]), options: { hooks: HOOKS } },
];

const VELOCITY = {
  outputs: { normal: true, emissive: true, velocity: true, responsive: true },
};
// Takes the failed variant's defines: every vertex path must compile, there is
// no fallback left.
const errorVariants = [
  { name: "default", defines: new Set() },
  { name: "full instancing", defines: new Set(["USE_INSTANCED_OFFSET", "USE_INSTANCED_SCALE", "USE_INSTANCED_ROTATION"]) },
  { name: "MSAA + draw buffers", defines: new Set(["USE_MSAA"]), options: VELOCITY },
  { name: "skin + velocity", defines: new Set(["USE_SKIN"]), options: VELOCITY },
];
const standardVariants = [
  { name: "minimal unlit", defines: new Set(["USE_UNLIT_WORKFLOW"]) },
  // Motion vectors, once per way a vertex can move. Each takes a different
  // route through vertexPreviousWorld, and a route that does not compile is a
  // whole class of geometry silently ghosting.
  { name: "velocity [rigid]", defines: new Set(["USE_NORMALS"]), options: VELOCITY },
  { name: "velocity [skinned]", defines: new Set(["USE_NORMALS", "USE_SKIN"]), options: { ...VELOCITY, maxJoints: 64 } },
  { name: "velocity [morphed]", defines: new Set(["USE_NORMALS", "USE_PREVIOUS_POSITION"]), options: VELOCITY },
  { name: "velocity [static instancing]", defines: new Set(["USE_NORMALS", "USE_INSTANCED_OFFSET", "USE_INSTANCED_SCALE", "USE_INSTANCED_ROTATION"]), options: VELOCITY },
  { name: "velocity [animated instancing]", defines: new Set(["USE_NORMALS", "USE_INSTANCED_OFFSET", "USE_INSTANCED_SCALE", "USE_INSTANCED_ROTATION", "USE_PREVIOUS_INSTANCED_OFFSET", "USE_PREVIOUS_INSTANCED_SCALE", "USE_PREVIOUS_INSTANCED_ROTATION"]), options: VELOCITY },
  { name: "velocity [skinned + morphed + animated instancing]", defines: new Set(["USE_NORMALS", "USE_SKIN", "USE_PREVIOUS_POSITION", "USE_INSTANCED_OFFSET", "USE_INSTANCED_SCALE", "USE_INSTANCED_ROTATION", "USE_PREVIOUS_INSTANCED_OFFSET", "USE_PREVIOUS_INSTANCED_SCALE", "USE_PREVIOUS_INSTANCED_ROTATION"]), options: { ...VELOCITY, maxJoints: 64 } },
  { name: "unlit + basecolor tex + alpha test", defines: new Set(["USE_UNLIT_WORKFLOW", "USE_BASE_COLOR_TEXTURE", "USE_ALPHA_TEXTURE", "USE_ALPHA_CUTOFF"]) },
  { name: "metallic-roughness no textures no lights", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW"]) },
  { name: "mr + basecolor + normal + 1 directional", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_TEXCOORD_0", "USE_BASE_COLOR_TEXTURE", "USE_NORMAL_TEXTURE", "USE_TANGENTS"]), options: { lights: { directional: 1 } } },
  { name: "all light types at max", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS"]), options: { lights: { ambient: 4, directional: 4, point: 4, spot: 4, area: 4 } } },
  // Shadow buckets: one binding per distinct map size, dispatched at runtime.
  // The no-bucket case matters as much as the rest — the dispatchers still have
  // to compile when nothing casts.
  { name: "shadows, single bucket", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS"]), options: { lights: { directional: 1, spot: 1, area: 1, point: 1, shadow2DBuckets: 1, shadowCubeBuckets: 1 } } },
  { name: "shadows, mixed sizes", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS"]), options: { lights: { directional: 2, spot: 2, point: 2, shadow2DBuckets: 3, shadowCubeBuckets: 2 } } },
  { name: "shadows, casters absent", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS"]), options: { lights: { directional: 2, point: 1, shadow2DBuckets: 0, shadowCubeBuckets: 0 } } },
  { name: "reflection probes + transmission", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_REFLECTION_PROBES", "USE_TRANSMISSION", "USE_TRANSMISSION_TEXTURE", "USE_DISPERSION", "USE_TEXCOORD_0"]), options: { lights: { directional: 1 } } },
  { name: "clear coat + sheen + tangents", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_TEXCOORD_0", "USE_CLEARCOAT", "USE_CLEARCOAT_TEXTURE", "USE_CLEARCOAT_NORMAL_TEXTURE", "USE_SHEEN", "USE_SHEEN_COLOR_TEXTURE", "USE_TANGENTS"]), options: { lights: { point: 2 } } },
  { name: "clear coat roughness from main texture", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_TEXCOORD_0", "USE_CLEARCOAT", "USE_CLEARCOAT_TEXTURE", "USE_CLEARCOAT_ROUGHNESS_FROM_MAIN_TEXTURE"]) },
  { name: "specular-glossiness", defines: new Set(["USE_SPECULAR_GLOSSINESS_WORKFLOW", "USE_NORMALS", "USE_TEXCOORD_0", "USE_SG_DIFFUSE_TEXTURE", "USE_SG_SPECULAR_GLOSSINESS_TEXTURE"]), options: { lights: { directional: 1 } } },
  { name: "specular workflow (KHR)", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_TEXCOORD_0", "USE_SPECULAR", "USE_SPECULAR_TEXTURE", "USE_SPECULAR_COLOR_TEXTURE"]) },
  { name: "volume + diffuse transmission", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_TEXCOORD_0", "USE_TRANSMISSION", "USE_VOLUME", "USE_THICKNESS_TEXTURE", "USE_DIFFUSE_TRANSMISSION", "USE_DIFFUSE_TRANSMISSION_TEXTURE", "USE_DIFFUSE_TRANSMISSION_COLOR_TEXTURE"]) },
  { name: "emissive + occlusion + msaa + drawbuffers", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_TEXCOORD_0", "USE_EMISSIVE", "USE_EMISSIVE_TEXTURE", "USE_OCCLUSION_TEXTURE", "USE_MSAA"]), options: { outputs: { normal: true, emissive: true, velocity: true, responsive: true } } },
  { name: "vertex colors + blend", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_VERTEX_COLORS", "USE_BLEND"]) },
  { name: "texcoord1 everywhere", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_TEXCOORD_0", "USE_TEXCOORD_1", "USE_BASE_COLOR_TEXTURE"]), options: { texCoords: { baseColor: 1 } } },
  { name: "skinned", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_TANGENTS", "USE_TEXCOORD_0", "USE_SKIN"]) },
  { name: "displacement", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_TEXCOORD_0", "USE_DISPLACEMENT_TEXTURE"]) },
  { name: "displacement on texcoord1 + normal texture", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_TANGENTS", "USE_TEXCOORD_0", "USE_TEXCOORD_1", "USE_NORMAL_TEXTURE", "USE_DISPLACEMENT_TEXTURE"]), options: { texCoords: { displacement: 1 } } },
  { name: "displacement unlit", defines: new Set(["USE_UNLIT_WORKFLOW", "USE_NORMALS", "USE_TEXCOORD_0", "USE_DISPLACEMENT_TEXTURE"]) },
  { name: "displacement without normals", defines: new Set(["USE_UNLIT_WORKFLOW", "USE_DISPLACEMENT_TEXTURE"]) },
  { name: "displacement + velocity [skinned + morphed]", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_TEXCOORD_0", "USE_SKIN", "USE_PREVIOUS_POSITION", "USE_DISPLACEMENT_TEXTURE"]), options: { ...VELOCITY, maxJoints: 64 } },
  { name: "displacement + hooks", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_TEXCOORD_0", "USE_INSTANCED_OFFSET", "USE_DISPLACEMENT_TEXTURE"]), options: { hooks: HOOKS } },
  {
    name: "kitchen sink",
    defines: new Set([
      "USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_TANGENTS", "USE_TEXCOORD_0", "USE_TEXCOORD_1", "USE_VERTEX_COLORS",
      "USE_SKIN", "USE_INSTANCED_OFFSET", "USE_INSTANCED_SCALE", "USE_INSTANCED_ROTATION",
      "USE_BASE_COLOR_TEXTURE", "USE_NORMAL_TEXTURE", "USE_METALLIC_ROUGHNESS_TEXTURE",
      "USE_EMISSIVE", "USE_EMISSIVE_TEXTURE", "USE_OCCLUSION_TEXTURE",
      "USE_CLEARCOAT", "USE_CLEARCOAT_TEXTURE", "USE_CLEARCOAT_ROUGHNESS_TEXTURE", "USE_CLEARCOAT_NORMAL_TEXTURE",
      "USE_SHEEN", "USE_SHEEN_COLOR_TEXTURE", "USE_SHEEN_ROUGHNESS_TEXTURE",
      "USE_TRANSMISSION", "USE_TRANSMISSION_TEXTURE", "USE_DISPERSION",
      "USE_VOLUME", "USE_THICKNESS_TEXTURE",
      "USE_DIFFUSE_TRANSMISSION", "USE_DIFFUSE_TRANSMISSION_TEXTURE", "USE_DIFFUSE_TRANSMISSION_COLOR_TEXTURE",
      "USE_ALPHA_TEXTURE", "USE_ALPHA_CUTOFF", "USE_REFLECTION_PROBES", "USE_MSAA", "USE_BLEND",
    ]),
    options: { maxJoints: 64, lights: { ambient: 1, directional: 2, point: 2, spot: 1, area: 1 }, outputs: { normal: true, emissive: true, velocity: true, responsive: true } },
  },
  { name: "hooks", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_INSTANCED_OFFSET"]), options: { hooks: { ...HOOKS, fragBeforeTextures: "// hook", fragBeforeLighting: "data.baseColor = mix(data.baseColor, input.tint, HOOK_MIX);", fragAfterLighting: "// hook" }, lights: { directional: 1, shadow2DBuckets: 1 } } },
  // debugRender writes over the shaded result, coercing by the member's own
  // type: a scalar splats, a vec2 pads, a vec4 drops its alpha.
  { name: "debugRender [f32]", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS"]), options: { debugRender: "data.roughness", lights: { directional: 1 } } },
  { name: "debugRender [vec2f]", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS"]), options: { debugRender: "data.texCoord0" } },
  { name: "debugRender [vec4f]", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_TANGENTS"]), options: { debugRender: "data.tangentView" } },
  { name: "debugRender [inter-stage]", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS"]), options: { debugRender: "input.normalWorld" } },
  { name: "debugRender + hooks", defines: new Set(["USE_METALLIC_ROUGHNESS_WORKFLOW", "USE_NORMALS", "USE_INSTANCED_OFFSET"]), options: { hooks: HOOKS, debugRender: "data.baseColor" } },
];

const reversibleToneMapVariants = [
  { name: "default", defines: new Set() },
  { name: "hooks", defines: new Set(), options: { hooks: { fragDeclarationsEnd: "// hook", fragEnd: "// hook" } } },
];

const depthPassVariants = [
  { name: "default", defines: new Set() },
  { name: "alpha texture + alpha test", defines: new Set(["USE_NORMALS", "USE_TEXCOORD_0", "USE_BASE_COLOR_TEXTURE", "USE_ALPHA_TEXTURE", "USE_ALPHA_CUTOFF"]) },
  { name: "skinned + instanced + vertex colors", defines: new Set(["USE_NORMALS", "USE_SKIN", "USE_INSTANCED_OFFSET", "USE_INSTANCED_SCALE", "USE_INSTANCED_ROTATION", "USE_VERTEX_COLORS"]), options: { maxJoints: 64 } },
  { name: "alpha test + vertex/instance colors", defines: new Set(["USE_ALPHA_CUTOFF", "USE_VERTEX_COLORS", "USE_INSTANCED_COLOR"]) },
  { name: "alpha test on texcoord1", defines: new Set(["USE_TEXCOORD_0", "USE_TEXCOORD_1", "USE_BASE_COLOR_TEXTURE", "USE_ALPHA_CUTOFF"]), options: { texCoords: { baseColor: 1 } } },
  { name: "alpha test + omni (linear depth)", defines: new Set(["USE_TEXCOORD_0", "USE_BASE_COLOR_TEXTURE", "USE_ALPHA_CUTOFF", "USE_LINEAR_DEPTH"]) },
  { name: "hooks", defines: new Set(["USE_INSTANCED_OFFSET"]), options: { hooks: VERTEX_HOOKS } },
  { name: "hooks + alpha test", defines: new Set(["USE_TEXCOORD_0", "USE_BASE_COLOR_TEXTURE", "USE_ALPHA_CUTOFF"]), options: { hooks: VERTEX_HOOKS } },
  { name: "hooks + omni (linear depth)", defines: new Set(["USE_LINEAR_DEPTH"]), options: { hooks: VERTEX_HOOKS } },
  { name: "displacement", defines: new Set(["USE_NORMALS", "USE_TEXCOORD_0", "USE_DISPLACEMENT_TEXTURE"]) },
  { name: "displacement on texcoord1", defines: new Set(["USE_NORMALS", "USE_TEXCOORD_0", "USE_TEXCOORD_1", "USE_DISPLACEMENT_TEXTURE"]), options: { texCoords: { displacement: 1 } } },
  { name: "displacement + alpha test", defines: new Set(["USE_NORMALS", "USE_TEXCOORD_0", "USE_BASE_COLOR_TEXTURE", "USE_ALPHA_TEXTURE", "USE_ALPHA_CUTOFF", "USE_DISPLACEMENT_TEXTURE"]) },
  { name: "displacement + skinned + omni (linear depth)", defines: new Set(["USE_NORMALS", "USE_TEXCOORD_0", "USE_SKIN", "USE_LINEAR_DEPTH", "USE_DISPLACEMENT_TEXTURE"]), options: { maxJoints: 64 } },
  { name: "displacement + hooks", defines: new Set(["USE_NORMALS", "USE_TEXCOORD_0", "USE_INSTANCED_OFFSET", "USE_DISPLACEMENT_TEXTURE"]), options: { hooks: VERTEX_HOOKS } },
];

// The pre-pass variant: same vertex path as a shadow map, plus a normal target.
const depthPassPrePassVariants = [
  { name: "normal output", defines: new Set(["USE_NORMALS", "USE_NORMAL_OUTPUT"]) },
  { name: "normal output + skinned", defines: new Set(["USE_NORMALS", "USE_NORMAL_OUTPUT", "USE_SKIN"]), options: { maxJoints: 64 } },
  { name: "normal output + instanced", defines: new Set(["USE_NORMALS", "USE_NORMAL_OUTPUT", "USE_INSTANCED_OFFSET", "USE_INSTANCED_SCALE", "USE_INSTANCED_ROTATION"]) },
  { name: "normal output + alpha test", defines: new Set(["USE_NORMALS", "USE_NORMAL_OUTPUT", "USE_TEXCOORD_0", "USE_BASE_COLOR_TEXTURE", "USE_ALPHA_TEXTURE", "USE_ALPHA_CUTOFF"]) },
  { name: "normal output + alpha to coverage", defines: new Set(["USE_NORMALS", "USE_NORMAL_OUTPUT", "USE_TEXCOORD_0", "USE_BASE_COLOR_TEXTURE", "USE_ALPHA_CUTOFF", "USE_ALPHA_TO_COVERAGE"]) },
  // Coverage where it cannot apply: no color target means no alpha to derive
  // the mask from, so it has to fall back to discarding rather than emit a
  // coverage value nothing reads.
  { name: "depth-only rejects alpha to coverage", defines: new Set(["USE_TEXCOORD_0", "USE_BASE_COLOR_TEXTURE", "USE_ALPHA_CUTOFF", "USE_ALPHA_TO_COVERAGE"]) },
  { name: "normal output + hooks", defines: new Set(["USE_NORMALS", "USE_NORMAL_OUTPUT", "USE_INSTANCED_OFFSET"]), options: { hooks: VERTEX_HOOKS } },
  { name: "normal output + displacement", defines: new Set(["USE_NORMALS", "USE_NORMAL_OUTPUT", "USE_TEXCOORD_0", "USE_DISPLACEMENT_TEXTURE"]) },
];

const lineVariants = [
  { name: "default", defines: new Set() },
  { name: "vertex colors + perspective scaling", defines: new Set(["USE_VERTEX_COLORS", "USE_PERSPECTIVE_SCALING"]) },
  { name: "instanced line width + msaa + drawbuffers", defines: new Set(["USE_INSTANCED_LINE_WIDTH", "USE_MSAA"]), options: { outputs: { normal: true, emissive: true, velocity: true, responsive: true } } },
  // The line generator hand-writes its IO structs, so a hook's attributes and
  // inter-stage variables are located past its own rather than by the shared
  // builders.
  { name: "hooks", defines: new Set(["USE_VERTEX_COLORS"]), options: { hooks: { attributes: HOOKS.attributes, interStage: HOOKS.interStage, bindings: HOOKS.bindings, vertEnd: "output.tint = input.instanceTint;\n  output.noiseAmount = uHooks.time;", fragDeclarationsEnd: HOOKS.fragDeclarationsEnd, fragEnd: HOOKS.fragEnd } } },
  { name: "hooks + velocity", defines: new Set(["USE_VERTEX_COLORS"]), options: { outputs: { velocity: true }, hooks: { interStage: HOOKS.interStage, bindings: { time: "f32" }, vertEnd: "output.tint = vec3f(uHooks.time);\n  output.noiseAmount = uHooks.time;" } } },
];

const overlayVariants = [
  { name: "default", defines: new Set() },
  { name: "hooks", defines: new Set(), options: { hooks: { vertEnd: "// hook", fragEnd: "// hook" } } },
];

const skyVariants = [
  { name: "default", defines: new Set() },
  { name: "drawbuffers", defines: new Set(), options: { outputs: { normal: true, emissive: true, velocity: true, responsive: true } } },
  { name: "hooks", defines: new Set(), options: { hooks: { vertEnd: "// hook", fragEnd: "// hook" } } },
];

// USE_BACKGROUND_BLUR samples the reflection probe's prefiltered cubemap
// instead of the equirect env map, so it binds a different texture type.
const skyboxVariants = [
  { name: "default", defines: new Set() },
  { name: "background blur", defines: new Set(["USE_BACKGROUND_BLUR"]) },
  { name: "msaa + drawbuffers", defines: new Set(["USE_MSAA"]), options: { outputs: { normal: true, emissive: true, velocity: true, responsive: true } } },
  { name: "hooks", defines: new Set(), options: { hooks: { vertEnd: "// hook", fragEnd: "// hook" } } },
];

// One entry per post-processing sub-pass shader, at every define combination
// the effect descriptors can produce.
const postProcessingVariants = [
  { name: "threshold [color source]", shader: postProcessing.thresholdShader, defines: new Set(["USE_SOURCE_COLOR"]) },
  { name: "threshold [emissive source]", shader: postProcessing.thresholdShader, defines: new Set(["USE_SOURCE_EMISSIVE", "USE_EMISSIVE_TEXTURE"]) },
  { name: "threshold [color + emissive, luminance]", shader: postProcessing.thresholdShader, defines: new Set(["USE_EMISSIVE_TEXTURE", "COLOR_FUNCTION_LUMINANCE"]) },
  { name: "threshold [average]", shader: postProcessing.thresholdShader, defines: new Set(["COLOR_FUNCTION_AVERAGE"]) },
  { name: "downsample [box]", shader: postProcessing.downsampleShader, defines: new Set(["QUALITY_0"]) },
  { name: "downsample [anti-flicker]", shader: postProcessing.downsampleShader, defines: new Set() },
  { name: "upsample [bilinear]", shader: postProcessing.upsampleShader, defines: new Set(["QUALITY_0"]) },
  { name: "upsample [tent]", shader: postProcessing.upsampleShader, defines: new Set() },
  { name: "depth pyramid", shader: postProcessing.depthPyramidShader, defines: new Set() },
  { name: "gtao", shader: postProcessing.gtaoShader, defines: new Set() },
  { name: "gtao [edges]", shader: postProcessing.gtaoShader, defines: new Set(["USE_GTAO_EDGES"]) },
  { name: "gtao denoise", shader: postProcessing.gtaoDenoiseShader, defines: new Set() },
  { name: "sao", shader: postProcessing.saoShader, defines: new Set() },
  { name: "bilateral blur", shader: postProcessing.bilateralBlurShader, defines: new Set() },
  // Depth of field is a chain of sub-passes: the parameterless ones still have
  // to compile, and the three that branch do so on how the CoC arrived (packed
  // in the prefiltered texture, or resolved to its own full-res one).
  { name: "dof focus", shader: postProcessing.dofFocusShader, defines: new Set() },
  { name: "dof prefilter", shader: postProcessing.dofPrefilterShader, defines: new Set() },
  { name: "dof prefilter [resolved coc]", shader: postProcessing.dofPrefilterShader, defines: new Set(["USE_DOF_RESOLVED_COC"]) },
  { name: "dof prefilter [focus on screen point]", shader: postProcessing.dofPrefilterShader, defines: new Set(["USE_FOCUS_ON_SCREEN_POINT"]) },
  { name: "dof downsample", shader: postProcessing.dofDownsampleShader, defines: new Set() },
  { name: "dof tile max x", shader: postProcessing.dofTileMaxXShader, defines: new Set() },
  { name: "dof tile max y", shader: postProcessing.dofTileMaxYShader, defines: new Set() },
  { name: "dof tile dilate", shader: postProcessing.dofTileDilateShader, defines: new Set() },
  { name: "dof gather", shader: postProcessing.dofGatherShader, defines: new Set() },
  { name: "dof post filter", shader: postProcessing.dofPostFilterShader, defines: new Set() },
  { name: "dof coc resolve", shader: postProcessing.dofCoCResolveShader, defines: new Set() },
  { name: "dof coc resolve [velocity]", shader: postProcessing.dofCoCResolveShader, defines: new Set(["USE_DOF_COC_VELOCITY"]) },
  { name: "dof coc resolve [focus on screen point]", shader: postProcessing.dofCoCResolveShader, defines: new Set(["USE_FOCUS_ON_SCREEN_POINT"]) },
  { name: "dof composite", shader: postProcessing.dofCompositeShader, defines: new Set() },
  { name: "dof composite [resolved coc]", shader: postProcessing.dofCompositeShader, defines: new Set(["USE_DOF_RESOLVED_COC"]) },
  { name: "dof composite [debug]", shader: postProcessing.dofCompositeShader, defines: new Set(["USE_DOF_DEBUG", "USE_FOCUS_ON_SCREEN_POINT"]) },
  // Lens flare: each feature is its own branch of the main pass, and the
  // streaks come from their own seed + convolution pair.
  { name: "lens flare bright", shader: postProcessing.lensFlareBrightShader, defines: new Set() },
  { name: "lens flare streak seed", shader: postProcessing.lensFlareStreakSeedShader, defines: new Set() },
  { name: "lens flare streak", shader: postProcessing.lensFlareStreakShader, defines: new Set() },
  { name: "lens flare [ghosts]", shader: postProcessing.lensFlareMainShader, defines: new Set(["USE_LENS_FLARE_GHOSTS"]) },
  { name: "lens flare [halo]", shader: postProcessing.lensFlareMainShader, defines: new Set(["USE_LENS_FLARE_HALO"]) },
  { name: "lens flare [streaks]", shader: postProcessing.lensFlareMainShader, defines: new Set(["USE_LENS_FLARE_STREAKS"]) },
  { name: "lens flare [everything]", shader: postProcessing.lensFlareMainShader, defines: new Set(["USE_LENS_FLARE_GHOSTS", "USE_LENS_FLARE_HALO", "USE_LENS_FLARE_STREAKS", "USE_LENS_FLARE_WARPED", "USE_LENS_FLARE_REVERSED"]) },
  { name: "combine [bare]", shader: postProcessing.combineShader, defines: new Set() },
  { name: "combine [fog]", shader: postProcessing.combineShader, defines: new Set(["USE_FOG"]) },
  { name: "combine [bloom]", shader: postProcessing.combineShader, defines: new Set(["USE_BLOOM"]) },
  { name: "combine [grade]", shader: postProcessing.combineShader, defines: new Set(["USE_VIGNETTE", "USE_LUT", "USE_COLOR_CORRECTION"]) },
  { name: "combine [dither]", shader: postProcessing.combineShader, defines: new Set(["USE_DITHER"]) },
  { name: "combine [everything]", shader: postProcessing.combineShader, defines: new Set(["USE_FOG", "USE_BLOOM", "USE_VIGNETTE", "USE_LUT", "USE_COLOR_CORRECTION", "USE_DITHER"]) },
  { name: "combine [rec2020 + scene]", shader: postProcessing.combineShader, defines: new Set([`${postProcessing.GAMUT_DEFINE}rec2020`, "USE_SCENE_OUTPUT"]) },
  // Every operator: only the selected one is included, so a broken source shows
  // up in its own variant and nowhere else.
  ...postProcessing.TONE_MAP_OPERATORS.map((operator) => ({
    name: `combine [${operator}]`,
    shader: postProcessing.combineShader,
    defines: new Set([`${postProcessing.TONE_MAP_DEFINE}${operator}`]),
  })),
  ...postProcessing.HDR_TONE_MAP_OPERATORS.map((operator) => ({
    name: `combine [${operator} HDR]`,
    shader: postProcessing.combineShader,
    defines: new Set([`${postProcessing.TONE_MAP_DEFINE}${operator}`, "USE_HDR_TONE_MAP"]),
  })),
  { name: "smaa edges [luma]", shader: postProcessing.smaaEdgesShader, defines: new Set() },
  { name: "smaa edges [color]", shader: postProcessing.smaaEdgesShader, defines: new Set(["SMAA_EDGES_COLOR"]) },
  { name: "smaa edges [depth]", shader: postProcessing.smaaEdgesShader, defines: new Set(["SMAA_EDGES_DEPTH"]) },
  { name: "smaa edges [luma + predication]", shader: postProcessing.smaaEdgesShader, defines: new Set(["USE_SMAA_PREDICATION"]) },
  { name: "smaa edges [color + predication]", shader: postProcessing.smaaEdgesShader, defines: new Set(["SMAA_EDGES_COLOR", "USE_SMAA_PREDICATION"]) },
  { name: "smaa weights", shader: postProcessing.smaaWeightsShader, defines: new Set() },
  { name: "smaa blend", shader: postProcessing.smaaBlendShader, defines: new Set() },
  { name: "smaa blend [reprojection]", shader: postProcessing.smaaBlendShader, defines: new Set(["USE_SMAA_REPROJECTION"]) },
  { name: "smaa blend [scene]", shader: postProcessing.smaaBlendShader, defines: new Set(["USE_SCENE_OUTPUT"]) },
  { name: "smaa blend [reprojection + scene]", shader: postProcessing.smaaBlendShader, defines: new Set(["USE_SMAA_REPROJECTION", "USE_SCENE_OUTPUT"]) },
  { name: "smaa resolve", shader: postProcessing.smaaResolveShader, defines: new Set() },
  { name: "smaa resolve [reprojection]", shader: postProcessing.smaaResolveShader, defines: new Set(["USE_SMAA_REPROJECTION"]) },
  { name: "smaa resolve [scene]", shader: postProcessing.smaaResolveShader, defines: new Set(["USE_SCENE_OUTPUT"]) },
  { name: "smaa resolve [reprojection + scene]", shader: postProcessing.smaaResolveShader, defines: new Set(["USE_SMAA_REPROJECTION", "USE_SCENE_OUTPUT"]) },
  { name: "taa [depth reprojection]", shader: postProcessing.taaShader, defines: new Set() },
  { name: "taa [velocity]", shader: postProcessing.taaShader, defines: new Set(["USE_TAA_VELOCITY"]) },
  { name: "taa [disocclusion]", shader: postProcessing.taaShader, defines: new Set(["USE_TAA_DISOCCLUSION"]) },
  { name: "taa [responsive]", shader: postProcessing.taaShader, defines: new Set(["USE_TAA_RESPONSIVE"]) },
  { name: "taa [velocity + disocclusion + responsive]", shader: postProcessing.taaShader, defines: new Set(["USE_TAA_VELOCITY", "USE_TAA_DISOCCLUSION", "USE_TAA_RESPONSIVE"]) },
  { name: "taa [velocity + disocclusion]", shader: postProcessing.taaShader, defines: new Set(["USE_TAA_VELOCITY", "USE_TAA_DISOCCLUSION"]) },
  { name: "taa depth history", shader: postProcessing.taaDepthHistoryShader, defines: new Set() },
  { name: "taa sharpen", shader: postProcessing.taaSharpenShader, defines: new Set() },
  { name: "motionBlur tileMaxX", shader: postProcessing.motionBlurTileMaxXShader, defines: new Set() },
  { name: "motionBlur tileMaxY", shader: postProcessing.motionBlurTileMaxYShader, defines: new Set() },
  { name: "motionBlur neighborMax", shader: postProcessing.motionBlurNeighborMaxShader, defines: new Set() },
  { name: "motionBlur", shader: postProcessing.motionBlurShader, defines: new Set() },
  { name: "luma", shader: postProcessing.lumaShader, defines: new Set() },
  { name: "final [opacity only]", shader: postProcessing.finalShader, defines: new Set() },
  { name: "final [fxaa]", shader: postProcessing.finalShader, defines: new Set(["USE_FXAA"]) },
  { name: "final [film grain]", shader: postProcessing.finalShader, defines: new Set(["USE_FILM_GRAIN"]) },
  { name: "final [fxaa + film grain]", shader: postProcessing.finalShader, defines: new Set(["USE_FXAA", "USE_FILM_GRAIN"]) },
  { name: "final [fxaa + film grain + highlights]", shader: postProcessing.finalShader, defines: new Set(["USE_FXAA", "USE_FILM_GRAIN", "USE_HIGHLIGHTS"]) },
];

for (const v of basicVariants) {
  await check(`basic [${v.name}]`, basic.basicShader(v.defines, v.options));
}
for (const v of errorVariants) {
  await check(`error [${v.name}]`, error.errorShader(v.defines, v.options));
}
for (const v of standardVariants) {
  await check(`standard [${v.name}]`, standard.standardShader(v.defines, v.options));
}
await check("blit", blit.blitShader());
await check("blit [rec2020 to display-p3]", blit.blitShader("rec2020", "display-p3"));
// One variant per MSAA level: the sample loop is unrolled per count.
for (const samples of [2, 4, 8]) {
  await check(`depthResolve [${samples}x]`, depthResolve.depthResolveShader(samples));
}
for (const v of reversibleToneMapVariants) {
  await check(`reversibleToneMap [${v.name}]`, reversibleToneMap.reversibleToneMapShader(v.defines, v.options));
}
for (const v of depthPassVariants) {
  await check(`depthPass [${v.name}]`, depthPass.depthPassShader(v.defines, v.options));
}
for (const v of depthPassPrePassVariants) {
  await check(`depthPass [${v.name}]`, depthPass.depthPassShader(v.defines, v.options));
}

for (const v of lineVariants) {
  await check(`line [${v.name}]`, line.lineShader(v.defines, v.options));
}
for (const v of overlayVariants) {
  await check(`overlay [${v.name}]`, overlay.overlayShader(v.defines, v.options));
}
for (const v of skyVariants) {
  await check(`sky [${v.name}]`, sky.skyShader(v.defines, v.options));
}
for (const v of skyboxVariants) {
  await check(`skybox [${v.name}]`, skybox.skyboxShader(v.defines, v.options));
}
await check("gaussianPyramid", gaussianPyramid.gaussianBlurShader());
await check("grabPass", grabPass.grabPassShader());
await check("grabPass [depth]", grabPass.grabPassShader(new Set(["USE_DEPTH"])));
await check(
  "grabPass [depth + orthographic]",
  grabPass.grabPassShader(new Set(["USE_DEPTH", "ORTHOGRAPHIC"])),
);
for (const v of postProcessingVariants) {
  await check(`postProcessing ${v.name}`, v.shader(v.defines));
}

// ─── The Model block only declares what its pass can be handed ──────────────
// pex-gpu throws on a member the struct does not declare (and silently zeroes a
// member no one writes), so every optional field here is a contract with the
// renderer that writes it. previousModelMatrix belongs to the passes that emit
// motion vectors and to no others — the shadow and pre-pass shaders share a
// Model block with no room for it.
{
  const members = (source) =>
    /struct Model \{([^}]*)\}/
      .exec(source)?.[1]
      .split(",")
      .map((line) => line.split(":")[0].trim())
      .filter(Boolean);

  const assertMembers = (label, source, expected) => {
    const actual = members(source);
    const ok = JSON.stringify(actual) === JSON.stringify(expected);
    if (!ok) errorCount++;
    console.log(`${ok ? "ok" : "not ok"} - Model block [${label}]`);
    if (!ok) {
      console.log(`     expected ${JSON.stringify(expected)}`);
      console.log(`     actual   ${JSON.stringify(actual)}`);
    }
  };

  const defines = new Set(["USE_NORMALS"]);
  const base = ["modelMatrix", "normalMatrix"];
  const withVelocity = [...base, "previousModelMatrix"];

  assertMembers("standard", standard.standardShader(defines, { outputs: {} }), base);
  assertMembers(
    "standard + velocity",
    standard.standardShader(defines, { outputs: { velocity: true } }),
    withVelocity,
  );
  assertMembers("basic", basic.basicShader(defines, { outputs: {} }), base);
  assertMembers(
    "basic + velocity",
    basic.basicShader(defines, { outputs: { velocity: true } }),
    withVelocity,
  );
  assertMembers("line", line.lineShader(new Set(), { outputs: {} }), base);
  assertMembers(
    "line + velocity",
    line.lineShader(new Set(), { outputs: { velocity: true } }),
    withVelocity,
  );
  // Shadow maps and the pre-pass, which never write motion vectors.
  assertMembers("depthPass", depthPass.depthPassShader(defines, { outputs: {} }), base);
  assertMembers(
    "depthPass + velocity output",
    depthPass.depthPassShader(defines, { outputs: { velocity: true } }),
    base,
  );

  // Last frame's joints double what a skinned entity uploads, so they are
  // declared only where they are read — and the renderer writes them on exactly
  // the same condition.
  const skinned = new Set(["USE_NORMALS", "USE_SKIN"]);
  const declaresPreviousJoints = (source) =>
    /@group\(3\) @binding\(2\) var<uniform> uPreviousJointMatrices/.test(source);
  for (const [label, source, expected] of [
    ["skinned", standard.standardShader(skinned, { outputs: {} }), false],
    ["skinned + velocity", standard.standardShader(skinned, { outputs: { velocity: true } }), true],
    ["unskinned + velocity", standard.standardShader(defines, { outputs: { velocity: true } }), false],
  ]) {
    const ok = declaresPreviousJoints(source) === expected;
    if (!ok) errorCount++;
    console.log(`${ok ? "ok" : "not ok"} - previous joints [${label}]`);
  }
}

// ─── The depth pre-pass has to agree with the pass that tests against it ─────
// Driver-dependent and will not show up reliably in a
// screenshot: the opaque pass loads the pre-pass depth and tests greater-equal, so
// any disagreement about the computed position rejects the fragments that
// landed further away, which reads as hatching and dropouts across every
// surface rather than as an obvious error.
{
  const options = { outputs: {} };
  const defines = new Set(["USE_NORMALS", "USE_TEXCOORD_0"]);
  const standardSource = standard.standardShader(defines, options);
  const prePassSource = depthPass.depthPassShader(defines, options);

  const assert = (label, ok) => {
    if (!ok) errorCount++;
    console.log(`${ok ? "ok" : "not ok"} - ${label}`);
  };

  // Without @invariant on both, a driver may contract multiply-adds differently
  // in each shader and land a few ULPs apart.
  const invariant = /@invariant @builtin\(position\)/;
  assert(
    "prePass agreement [invariant position in both]",
    invariant.test(standardSource) && invariant.test(prePassSource),
  );
}

console.log(`\n${errorCount} errors, ${warningCount} warnings`);
process.exit(errorCount > 0 ? 1 : 0);
