import {
  combineShader,
  GAMUT_DEFINE,
  HDR_TONE_MAP_OPERATORS,
  TONE_MAP_DEFINE,
} from "../../../shaders/post-processing/combine.js";
import { NAMESPACE } from "../../../utils.js";
import type { PostProcessingEffect } from "../post-processing.js";
import type { DitherComponentOptions } from "../../../components/post-processing.js";

// `2^bits - 1` of the formats that round. Float targets are left undithered.
const DITHER_LEVELS: Partial<Record<GPUTextureFormat, number>> = {
  rgba8unorm: 255,
  "rgba8unorm-srgb": 255,
  rgb10a2unorm: 1023,
};

/** @internal */
export interface DitherSettings {
  /** 0 when dithering is off or the format doesn't round. */
  levels: number;
  frame: number;
}

const getDitherSettings = (
  dither: DitherComponentOptions | undefined,
  format: GPUTextureFormat,
  frameIndex: number,
): DitherSettings => ({
  levels: (dither && DITHER_LEVELS[format]) ?? 0,
  // Wrapped so the offset it scales stays exact in f32.
  frame: dither?.temporal ? frameIndex % 64 : 0,
});

const reportedToneMaps = new Set<string>();

const reportSDRToneMap = (toneMap: string) => {
  if (reportedToneMaps.has(toneMap)) return;
  reportedToneMaps.add(toneMap);
  console.warn(
    NAMESPACE,
    "post-processing",
    `tone map "${toneMap}" is SDR only: nothing is brighter than reference white on this HDR display.`,
  );
};

/**
 * Composites the HDR chain and tonemaps it. Always declared: the tone map is
 * not optional, it is what turns an exposed image into a displayable one.
 */
const combine: PostProcessingEffect = {
  name: "combine",
  declare({
    renderView,
    textures,
    samplers,
    frameIndex,
    displayOutput: { format, gamut, headroom },
    sceneRequested,
    addRenderPass,
  }) {
    const { camera } = renderView;
    const postProcessing = renderView.cameraEntity.postProcessing!;
    const {
      fog,
      bloom,
      lensFlare,
      vignette,
      lut,
      colorCorrection,
      dither,
      toneMap,
    } = postProcessing;

    const tonemapsHDR = !!toneMap && HDR_TONE_MAP_OPERATORS.includes(toneMap);
    if (toneMap && headroom > 1 && !tonemapsHDR) reportSDRToneMap(toneMap);

    const depth = textures.get("depth");
    const glare = textures.get("bloom.threshold");
    const flare = textures.get("lensFlare.main");

    const addsBloom = !!bloom && !!glare;
    const addsLensFlare = !!lensFlare && !!flare;
    const showsFog = !!fog && !!depth;

    const ditherSettings = getDitherSettings(dither, format, frameIndex);

    addRenderPass({
      name: "combine.main",
      shader: combineShader,
      defines: new Set([
        ...(toneMap ? [`${TONE_MAP_DEFINE}${toneMap}`] : []),
        ...(tonemapsHDR && headroom > 1 ? ["USE_HDR_TONE_MAP"] : []),
        ...(showsFog ? ["USE_FOG"] : []),
        ...(addsBloom ? ["USE_BLOOM"] : []),
        ...(addsLensFlare ? ["USE_LENS_FLARE"] : []),
        ...(vignette ? ["USE_VIGNETTE"] : []),
        ...(lut?.texture ? ["USE_LUT"] : []),
        ...(colorCorrection ? ["USE_COLOR_CORRECTION"] : []),
        ...(ditherSettings.levels ? ["USE_DITHER"] : []),
        ...(sceneRequested ? ["USE_SCENE_OUTPUT"] : []),
        ...(gamut === "srgb" ? [] : [`${GAMUT_DEFINE}${gamut}`]),
      ]),
      uniforms: {
        uTexture: textures.get("color")!,
        uTextureSampler: samplers.linear,
        uCombine: {
          viewMatrix: camera.viewMatrix,
          fogColor: fog?.color ?? [0, 0, 0],
          fogStart: fog?.start ?? 0,
          sunPosition: fog?.sunPosition ?? [0, 1, 0],
          fogDensity: fog?.density ?? 0,
          sunColor: fog?.sunColor ?? [0, 0, 0],
          sunDispertion: fog?.sunDispertion ?? 0,
          inscatteringCoeffs: fog?.inscatteringCoeffs ?? [0, 0, 0],
          sunIntensity: fog?.sunIntensity ?? 0,
          fogMaxOpacity: fog?.maxOpacity ?? 1,
          // 0 when infinite, so no Infinity reaches the shader.
          fogInvCutoffDistance: 1 / (fog?.cutoffDistance ?? Infinity),
          inverseProjectionMatrix: camera._inverseProjectionMatrix!,
          // Authored in stops, applied as a gain.
          exposure: 2 ** postProcessing.exposure,
          bloomIntensity: bloom?.intensity ?? 0,
          lensFlareIntensity: lensFlare?.intensity ?? 0,
          vignetteRadius: vignette?.radius ?? 0,
          vignetteIntensity: vignette?.intensity ?? 0,
          lutTextureSize: lut?.texture?.width ?? 1,
          brightness: colorCorrection?.brightness ?? 0,
          contrast: colorCorrection?.contrast ?? 1,
          saturation: colorCorrection?.saturation ?? 1,
          hue: colorCorrection?.hue ?? 0,
          ditherFrame: ditherSettings.frame,
          ditherLevels: ditherSettings.levels,
          headroom,
        },
        ...(showsFog && {
          uDepthTexture: depth,
          uDepthTextureSampler: samplers.nearest,
        }),
        ...(addsBloom && {
          uBloomTexture: glare,
          uBloomTextureSampler: samplers.linear,
        }),
        ...(addsLensFlare && {
          uLensFlareTexture: flare,
          uLensFlareTextureSampler: samplers.linear,
        }),
        ...(lut?.texture && {
          uLUTTexture: lut.texture,
          uLUTTextureSampler: samplers.linear,
        }),
      },
      colorAttachments: [
        { texture: { format }, publish: ["combine.main", "color"] },
        ...(sceneRequested
          ? [{ texture: {}, publish: ["combine.scene", "scene"] }]
          : []),
      ],
    });

    // Also when an override replaced the pass: its stand-in tone maps too.
    textures.displayReferred = true;
  },
};

export default combine;
