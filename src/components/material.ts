import type { Vec2 } from "pex-math";
import type { GpuTexture, UniformValue } from "pex-gpu";
import type { Color } from "../types.js";
import type { ShaderHooks } from "../shaders/wgsl.js";
import type { Entity } from "../entity.js";

/** UV transform applied to a material texture. */
export interface TextureTransform {
  /** [x, y] */
  offset?: Vec2;
  /** Angle in radians. */
  rotation?: number;
  /** [x, y] */
  scale?: Vec2;
  /** Vertex texCoord set to sample: 0 (texCoord0) or 1 (texCoord1). */
  texCoord?: 0 | 1;
  /**
   * Per-texture sampler override (e.g. from a glTF sampler's wrap/filter
   * settings). Falls back to the renderer's shared default sampler when unset.
   */
  sampler?: GPUSampler;
}

/**
 * A material texture: a GPU texture, its properties optionally decorated
 * directly onto the texture object with a UV transform, texCoord set and/or
 * sampler override. The nested `{ texture, ... }` form is used whenever any of
 * these are set; a bare GpuTexture is used otherwise.
 */
export type MaterialTexture =
  GpuTexture | ({ texture: GpuTexture } & Partial<TextureTransform>);

/**
 * Named blend equation, after the common compositing-software equivalents:
 * "normal" (non-premultiplied "over"), "premultiplied" ("over" with color
 * already scaled by opacity), "additive", "multiply", "screen".
 */
export type BlendMode =
  "normal" | "premultiplied" | "additive" | "multiply" | "screen";

/**
 * What the basic renderer draws with, and what every other material builds on:
 * one colour plus the pipeline state any draw takes.
 */
export interface BasicMaterialComponentOptions {
  baseColor?: Color;
  /**
   * Blending this material is composited with, as a named equation or a raw
   * `GPUBlendState`. Anything falsy is opaque, which is also what puts the
   * material in the opaque pass rather than the transparent one.
   */
  blend?: BlendMode | GPUBlendState;
  /**
   * Draw order in the transparent and transmission passes, before depth: lower
   * draws first. Also where transmission layers split.
   */
  renderOrder?: number;
  /** Default: `true` unless `blend` is set. */
  depthWriteEnabled?: boolean;
  /**
   * Default: the renderer's own ("greater-equal", "greater" for lines). Camera
   * depth is reversed-Z: near is 1, far is 0, so "greater" means closer.
   */
  depthCompare?: GPUCompareFunction;
  cullMode?: GPUCullMode;
  castShadows?: boolean;
  /**
   * Custom WGSL spliced into the shader that draws this material, and the
   * values its own bindings are fed with.
   */
  hooks?: MaterialHooks;
  /** Runtime flag set by renderers when the pipeline variant is rebuilt. */
  needsPipelineUpdate?: boolean;
}

/**
 * Lines, drawn as camera-facing quads expanded from a segment — so `cullMode`
 * is ignored (no meaningful winding) and the depth bias fields exist to settle
 * coincident geometry instead.
 */
export interface LineMaterialComponentOptions extends BasicMaterialComponentOptions {
  type?: "line";
  /**
   * Width in world units, or in pixels at unit distance when
   * `perspectiveScaling`.
   */
  lineWidth?: number;
  /** Segments per round cap/join. */
  lineResolution?: number;
  /** Whether `lineWidth` shrinks with distance. */
  perspectiveScaling?: boolean;
  /**
   * Rasterizer constant depth bias, in depth-buffer resolvable units. Camera
   * depth is reversed-Z, so positive pulls towards the camera, which is how
   * coincident lines (an axes helper over a grid line) are given a stable
   * winner instead of z-fighting.
   */
  depthBias?: number;
  /**
   * Rasterizer slope-scaled depth bias. Best left unset for lines: a ribbon
   * seen end-on has an extreme depth slope, so the term swings with the view.
   */
  depthBiasSlopeScale?: number;
  /** Upper bound on the applied depth bias (0 disables the clamp). */
  depthBiasClamp?: number;
}

/**
 * The standard renderer's unlit workflow: textured and alpha-tested like a lit
 * material, but shaded as `baseColor` alone.
 */
export interface StandardUnlitMaterialComponentOptions extends BasicMaterialComponentOptions {
  /**
   * Skip lighting and output `baseColor` directly. Display referred: the colour
   * authored is the colour drawn, unaffected by the camera's exposure, since an
   * sRGB colour capped at 1 cannot express a luminance.
   */
  unlit?: boolean;
  baseColorTexture?: MaterialTexture;
  alphaTexture?: MaterialTexture;
  alphaCutoff?: number;
  /**
   * Height map (red channel) moving vertices along their normals. Needs a dense
   * mesh and leaves normals unchanged: pair it with a matching normal map.
   */
  displacementTexture?: MaterialTexture;
  /** Offset of a full-range height, in object units. */
  displacementScale?: number;
  /** Height that leaves a vertex in place. */
  displacementMidlevel?: number;
  /**
   * Tell a temporal filter not to trust this surface's history, so it favours
   * the current frame over one reprojected through motion vectors that do not
   * describe it.
   *
   * For surfaces that move in ways the vertex stage cannot report: scrolling
   * texture coordinates, an animated normal map, anything driven from time in
   * the shader. Blended and transmissive materials do this already without
   * being asked, since neither is drawn in the pass that writes motion
   * vectors.
   *
   * Costs the surface its temporal antialiasing, so it is a trade rather than a
   * fix — set it where ghosting is worse than aliasing.
   */
  responsiveAA?: boolean;
}

/** The full PBR surface of the standard renderer's lit workflows. */
export interface StandardMaterialComponentOptions extends StandardUnlitMaterialComponentOptions {
  emissive?: Color;
  /**
   * Multiplier on `emissive`, matching glTF's
   * `KHR_materials_emissive_strength`: 1 puts the authored colour at display
   * white, and higher values are the headroom a bloom pass works from.
   */
  emissiveStrength?: number;
  /**
   * How much of the camera's exposure the emissive term receives, [0, 1],
   * applied as `mix(1.0, exposure, emissiveExposure)`.
   *
   * 0 (the default) undoes the exposure — the surface holds its authored screen
   * value whatever the camera does. That is what keeps `emissiveStrength` a
   * unitless multiplier, meaning the same thing in a physically lit scene and a
   * relative one, and it is how you force a surface to carry on blooming, or
   * keep a decal or HUD element legible.
   *
   * 1 meters it like any other light, so stopping the camera down dims it as a
   * real source would. Only meaningful if `emissive * emissiveStrength` was
   * authored as a luminance in cd/m² — a computer display is 200 to 1000, and
   * display white at the default exposure is near 38 000.
   */
  emissiveExposure?: number;
  emissiveTexture?: MaterialTexture;
  metallic?: number;
  roughness?: number;
  ior?: number;
  /**
   * Screen-space variance of the specular anti-aliasing filter, in [0, 1].
   * Higher removes more highlight flicker but roughens curved surfaces more. 0
   * turns it off.
   */
  specularAntiAliasingVariance?: number;
  /**
   * Cap on what specular anti-aliasing adds to the squared roughness, in [0,
   * 1]. 0 turns it off.
   */
  specularAntiAliasingThreshold?: number;
  specular?: number;
  specularTexture?: MaterialTexture;
  specularColor?: Color;
  specularColorTexture?: MaterialTexture;
  normalTexture?: MaterialTexture;
  normalTextureScale?: number;
  roughnessTexture?: MaterialTexture;
  metallicTexture?: MaterialTexture;
  metallicRoughnessTexture?: MaterialTexture;
  occlusionTexture?: MaterialTexture;
  occlusionTextureStrength?: number;
  /**
   * Specular-glossiness workflow, from the archived
   * KHR_materials_pbrSpecularGlossiness. Prefixed because the extension's own
   * `specularFactor` means something else to KHR_materials_specular; setting
   * any of them selects the workflow.
   */
  sgDiffuse?: Color;
  sgSpecular?: Color;
  sgGlossiness?: number;
  sgDiffuseTexture?: MaterialTexture;
  sgSpecularGlossinessTexture?: MaterialTexture;
  clearcoat?: number;
  clearcoatRoughness?: number;
  clearcoatTexture?: MaterialTexture;
  clearcoatRoughnessTexture?: MaterialTexture;
  clearcoatNormalTexture?: MaterialTexture;
  clearcoatNormalTextureScale?: number;
  sheenColor?: Color;
  sheenColorTexture?: MaterialTexture;
  sheenRoughness?: number;
  sheenRoughnessTexture?: MaterialTexture;
  transmission?: number;
  transmissionTexture?: MaterialTexture;
  dispersion?: number;
  diffuseTransmission?: number;
  diffuseTransmissionTexture?: MaterialTexture;
  diffuseTransmissionColor?: Color;
  diffuseTransmissionColorTexture?: MaterialTexture;
  thickness?: number;
  thicknessTexture?: MaterialTexture;
  attenuationDistance?: number;
  attenuationColor?: Color;
  receiveShadows?: boolean;
}

/**
 * An entity's material slot, whichever renderer claims it: every variant's
 * fields, since the renderer is chosen from the component rather than
 * declared.
 */
export interface MaterialComponentOptions
  extends StandardMaterialComponentOptions, LineMaterialComponentOptions {}

/**
 * A material's hooks: the shader text and declarations above, plus the values
 * its own bindings are drawn with.
 *
 * The compiled variant is keyed by this object's contents, hashed once per
 * object, so changing a hook at runtime means assigning a new `hooks` object —
 * editing a string in place keeps the pipeline that was built from the old
 * one.
 */
export interface MaterialHooks extends ShaderHooks {
  /**
   * Values for `bindings`, keyed by the same names — every declared binding
   * needs one. A texture's entry takes the texture, and an optional
   * `<name>Sampler` entry its sampler; without one the standard renderer binds
   * the sampler it uses for material textures, and a renderer with none of its
   * own has nothing to fall back on.
   *
   * Called once per entity per frame, not once per draw: the shadow, pre- and
   * main passes run the same vertex hook, and a value read from a clock would
   * put the same vertex in three different places.
   */
  uniforms?: (entity: Entity) => Record<string, UniformValue>;
}

/** The options, with the factory defaults applied. */
export type MaterialComponent = MaterialComponentOptions &
  (
    | Required<
        Pick<
          MaterialComponentOptions,
          | "baseColor"
          | "depthWriteEnabled"
          | "castShadows"
          | "lineWidth"
          | "lineResolution"
          | "perspectiveScaling"
          | "renderOrder"
        >
      >
    | Required<
        Pick<
          MaterialComponentOptions,
          | "baseColor"
          | "emissiveStrength"
          | "emissiveExposure"
          | "metallic"
          | "roughness"
          | "ior"
          | "normalTextureScale"
          | "occlusionTextureStrength"
          | "clearcoatNormalTextureScale"
          | "displacementScale"
          | "displacementMidlevel"
          | "specularAntiAliasingVariance"
          | "specularAntiAliasingThreshold"
          | "clearcoatRoughness"
          | "sheenRoughness"
          | "attenuationColor"
          | "attenuationDistance"
          | "diffuseTransmissionColor"
          | "responsiveAA"
          | "cullMode"
          | "castShadows"
          | "receiveShadows"
          | "renderOrder"
        >
      >
  );

/** How a mesh is shaded, read by whichever renderer claims it. */
export default (options?: MaterialComponentOptions): MaterialComponent => {
  if (options?.type === "line") {
    return {
      baseColor: [1, 1, 1, 1],
      depthWriteEnabled: true,
      castShadows: false,
      lineWidth: 1,
      lineResolution: 6,
      perspectiveScaling: false,
      renderOrder: 0,
      ...options,
    };
  }

  // Only fields with a value: an absent one and one set to undefined are the
  // same to the renderers, which read every optional field through the shader
  // field tables (see systems/renderer/base.ts).
  return {
    // id: `Material_${MaterialID++}`,
    baseColor: [1, 1, 1, 1],
    emissiveStrength: 1,
    // Display referred by default: 0 undoes the camera's exposure, which is
    // what keeps emissiveStrength unitless.
    emissiveExposure: 0,
    metallic: 0,
    roughness: 0.5,
    ior: 1.5,
    normalTextureScale: 1,
    occlusionTextureStrength: 1,
    clearcoatNormalTextureScale: 1,
    displacementScale: 1,
    displacementMidlevel: 0.5,
    specularAntiAliasingVariance: 0.15,
    specularAntiAliasingThreshold: 0.2,
    clearcoatRoughness: 0,
    sheenRoughness: 0,
    attenuationColor: [1, 1, 1],
    attenuationDistance: Infinity,
    diffuseTransmissionColor: [1, 1, 1],
    responsiveAA: false,
    cullMode: "back",
    castShadows: false,
    receiveShadows: false,
    renderOrder: 0,
    ...options,
  };
};
