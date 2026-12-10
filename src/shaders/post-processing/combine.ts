import { shaders as SHADERS, toneMap as TONE_MAP } from "pex-shaders";

import { NAMESPACE } from "../../utils.js";
import { getGamutFunction } from "../gamut.js";
import {
  createBindingAllocator,
  formatShader,
  fragmentOutputStruct,
  textureSamplerDeclaration,
} from "../wgsl.js";
import {
  FRAGMENT_COORD,
  fullscreenVertex,
  passStruct,
} from "../render-view-pass.js";
import type { Gamut } from "../gamut.js";

// Where the frame stops being scene-referred: everything above the tonemap
// works in linear HDR radiance, everything below it in display-referred sRGB.
// The pass writes linear values, 1 being reference white, so the encode/decode
// pair around the display effects is what puts them in the space they were
// authored for.

/**
 * Operator name, as `postProcessing.toneMap` spells it, to the module that
 * declares it. Neither half is derivable from the other: one module can declare
 * several operators (AgX ships three looks besides the base curve), and the
 * export key is the module, not the function.
 *
 * Only the selected module is included. Concatenating all of them would work
 * today — no two share a symbol — but each carries module-scope constants
 * (`ACESInputMat`, `AgXInsetMatrix`, the Rec.2020 matrices), so one added
 * operator colliding with another module or with a chunk would break every
 * variant of this shader, not just the one that selected it.
 */
const TONE_MAP_SOURCES: Record<string, string | undefined> = {
  aces: TONE_MAP.ACES,
  acesHill: TONE_MAP.ACES_HILL,
  agx: TONE_MAP.AGX,
  agxGolden: TONE_MAP.AGX,
  agxNeedle: TONE_MAP.AGX,
  agxPunchy: TONE_MAP.AGX,
  filmic: TONE_MAP.FILMIC,
  gt7: TONE_MAP.GT7,
  hejl: TONE_MAP.HEJL,
  lottes: TONE_MAP.LOTTES,
  neutral: TONE_MAP.NEUTRAL,
  reinhard: TONE_MAP.REINHARD,
  reinhard2: TONE_MAP.REINHARD2,
  reinhardJodie: TONE_MAP.REINHARD_JODIE,
  uchimura: TONE_MAP.UCHIMURA,
  uncharted2: TONE_MAP.UNCHARTED2,
  unreal: TONE_MAP.UNREAL,
};

/** Selectable tone map operators, in `postProcessing.toneMap` terms. */
export const TONE_MAP_OPERATORS = Object.keys(TONE_MAP_SOURCES);

/** Operators with an HDR version, its function suffixed with `Hdr`. */
export const HDR_TONE_MAP_OPERATORS = ["agx", "gt7"];

/**
 * Prefix that carries the selection through `defines` — `TONE_MAP_agxPunchy`. A
 * define with a value in its name, as `COLOR_FUNCTION_*` is: it keys the
 * pipeline variant like any other define, and what follows the prefix is
 * literally the WGSL function the pass calls.
 */
export const TONE_MAP_DEFINE = "TONE_MAP_";

/** Prefix that carries the display's gamut — `GAMUT_rec2020`. */
export const GAMUT_DEFINE = "GAMUT_";

const getDefineValue = (defines: Set<string>, prefix: string) =>
  [...defines]
    .find((define) => define.startsWith(prefix))
    ?.slice(prefix.length);

/**
 * Composites the HDR chain — fog, ambient occlusion, bloom — then tonemaps and
 * applies the display-referred grade.
 *
 * Every `Combine` member is always written, whichever effects are on: gating
 * struct fields would make the packing depend on the define set, and the cost
 * of a few unread floats in one per-pass uniform buffer is nil.
 *
 * With no `TONE_MAP_*` define the image is only clipped to the display's range,
 * matching `postProcessing.toneMap: null`. `USE_HDR_TONE_MAP` selects the
 * operator's HDR version.
 *
 * `USE_SCENE_OUTPUT` also writes the scene-referred image, before any of it.
 */
export const combineShader = (defines: Set<string> = new Set()): string => {
  const operator = getDefineValue(defines, TONE_MAP_DEFINE);
  const toneMapSource = operator ? TONE_MAP_SOURCES[operator] : undefined;
  const toneMapped = defines.has("USE_HDR_TONE_MAP")
    ? `${operator}Hdr(color.rgb, uCombine.headroom)`
    : `saturateVec3(${operator}(color.rgb))`;
  if (operator && !toneMapSource) {
    console.error(
      NAMESPACE,
      "post-processing",
      `unknown tone map "${operator}", expected one of ${TONE_MAP_OPERATORS.join(", ")}`,
    );
  }

  const useFog = defines.has("USE_FOG");
  const useBloom = defines.has("USE_BLOOM");
  const useLensFlare = defines.has("USE_LENS_FLARE");
  const useVignette = defines.has("USE_VIGNETTE");
  const useLUT = defines.has("USE_LUT");
  const useColorCorrection = defines.has("USE_COLOR_CORRECTION");
  const useDither = defines.has("USE_DITHER");
  const useSceneOutput = defines.has("USE_SCENE_OUTPUT");
  const convertGamut = getGamutFunction(
    "srgb",
    (getDefineValue(defines, GAMUT_DEFINE) ?? "srgb") as Gamut,
  );

  const alloc = createBindingAllocator(1);

  return formatShader(/* wgsl */ `
${passStruct}

struct Combine {
  viewMatrix: mat4x4f,
  inverseProjectionMatrix: mat4x4f,
  fogColor: vec3f,
  fogStart: f32,
  sunPosition: vec3f,
  fogDensity: f32,
  sunColor: vec3f,
  sunDispertion: f32,
  inscatteringCoeffs: vec3f,
  sunIntensity: f32,
  exposure: f32,
  bloomIntensity: f32,
  lensFlareIntensity: f32,
  vignetteRadius: f32,
  vignetteIntensity: f32,
  lutTextureSize: f32,
  brightness: f32,
  contrast: f32,
  saturation: f32,
  hue: f32,
  fogMaxOpacity: f32,
  fogInvCutoffDistance: f32,
  ditherFrame: f32,
  ditherLevels: f32,
  headroom: f32,
}
@group(0) @binding(${alloc.next()}) var<uniform> uCombine: Combine;

${textureSamplerDeclaration(0, alloc.nextTextureSampler(), "uTexture")}
${useFog ? textureSamplerDeclaration(0, alloc.nextTextureSampler(), "uDepthTexture", "texture_depth_2d") : ""}
${useBloom ? textureSamplerDeclaration(0, alloc.nextTextureSampler(), "uBloomTexture") : ""}
${useLensFlare ? textureSamplerDeclaration(0, alloc.nextTextureSampler(), "uLensFlareTexture") : ""}
${useLUT ? textureSamplerDeclaration(0, alloc.nextTextureSampler(), "uLUTTexture") : ""}

${fullscreenVertex()}

// Fragment includes
${SHADERS.math.PI}
${SHADERS.math.saturate}
${SHADERS.encodeDecode}
${toneMapSource ?? ""}
${convertGamut ? SHADERS.gamut : ""}
${useFog ? `${SHADERS.depthRead}\n${SHADERS.depthPosition}\n${SHADERS.fog}` : ""}
${useVignette ? SHADERS.vignette : ""}
${useLUT ? SHADERS.lut : ""}
${useColorCorrection ? SHADERS.colorCorrection : ""}
${useDither ? `${SHADERS.noise.interleavedGradient}\n${SHADERS.dither}` : ""}

${fragmentOutputStruct([useSceneOutput && { name: "scene", type: "vec4f" }])}

@fragment
fn fragmentMain(input: VertexOutput) -> FragmentOutput {
  var output: FragmentOutput;
  let uv = input.texCoord0;
  var color = textureSample(uTexture, uTextureSampler, uv);

  // HDR effects
  ${
    useFog
      ? `let depth = textureSampleLevel(uDepthTexture, uDepthTextureSampler, uv, 0);
  let position = reconstructPositionFromDepth(uv, depth, uCombine.inverseProjectionMatrix);
  let rayLength = length(position);
  let sunDirection = normalize((uCombine.viewMatrix * vec4f(normalize(uCombine.sunPosition), 0.0)).xyz);
  let fogged = vec4f(
    fog(
      color.rgb,
      rayLength - uCombine.fogStart,
      position / rayLength,
      sunDirection,
      uCombine.fogDensity,
      uCombine.sunColor,
      uCombine.sunDispertion,
      uCombine.sunIntensity,
      uCombine.inscatteringCoeffs,
      uCombine.fogColor,
      uCombine.fogMaxOpacity
    ),
    color.a
  );
  color = select(color, fogged, rayLength * uCombine.fogInvCutoffDistance <= 1.0);`
      : ""
  }
  ${
    useBloom
      ? "color = vec4f(color.rgb + textureSample(uBloomTexture, uBloomTextureSampler, uv).rgb * uCombine.bloomIntensity, color.a);"
      : ""
  }
  ${
    // Added rather than chained, and here rather than after the tone map: a
    // flare is light that reached the sensor, so it is exposed and tone mapped
    // with everything else. Bilinear from a quarter-resolution texture, which
    // is the upsample its own chain never had to do.
    useLensFlare
      ? "color = vec4f(color.rgb + textureSample(uLensFlareTexture, uLensFlareTextureSampler, uv).rgb * uCombine.lensFlareIntensity, color.a);"
      : ""
  }

  // Grading exposure — the camera's is already in the image — then tone
  // mapping and gamma conversion.
  color = vec4f(color.rgb * uCombine.exposure, color.a);
  ${
    useSceneOutput
      ? "output.scene = vec4f(min(color.rgb, vec3f(MEDIUMP_FLT_MAX)), color.a);"
      : ""
  }
  ${
    toneMapSource
      ? `color = vec4f(${toneMapped}, color.a);`
      : "color = vec4f(min(color.rgb, vec3f(uCombine.headroom)), color.a);"
  }

  var colorSRGB = encode(color, SRGB);

  // Display effects
  ${
    useVignette
      ? "colorSRGB = vec4f(vignette(colorSRGB.rgb, uv, uCombine.vignetteRadius, uCombine.vignetteIntensity), colorSRGB.a);"
      : ""
  }
  ${
    useLUT
      ? "colorSRGB = vec4f(lut(vec4f(saturateVec3(colorSRGB.rgb), 1.0), uLUTTexture, uLUTTextureSampler, uCombine.lutTextureSize).rgb, colorSRGB.a);"
      : ""
  }
  ${
    useColorCorrection
      ? `colorSRGB = vec4f(brightnessContrastVec3(colorSRGB.rgb, uCombine.brightness, uCombine.contrast), colorSRGB.a);
  colorSRGB = vec4f(saturation(colorSRGB.rgb, uCombine.saturation), colorSRGB.a);
  colorSRGB = vec4f(hue(colorSRGB.rgb, uCombine.hue / 180.0 * PI), colorSRGB.a);`
      : ""
  }
  ${
    convertGamut
      ? `colorSRGB = encode(vec4f(${convertGamut}(decode(colorSRGB, SRGB).rgb), colorSRGB.a), SRGB);`
      : ""
  }
  ${
    useDither
      ? `colorSRGB = vec4f(dither(colorSRGB.rgb, ${FRAGMENT_COORD}, uCombine.ditherFrame, uCombine.ditherLevels), colorSRGB.a);`
      : ""
  }

  color = decode(colorSRGB, SRGB);
  output.color = vec4f(clamp(color.rgb, vec3f(0.0), vec3f(uCombine.headroom)), color.a);

  return output;
}
`);
};
