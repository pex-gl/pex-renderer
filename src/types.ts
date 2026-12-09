import type {
  ComputePipeline,
  Uniforms,
  UniformValue,
  GpuContext,
  GpuTexture,
  GpuTextureView,
  GpuBuffer,
  ExternalImageSource,
  RenderCommand,
  RenderPipeline,
  VertexAttribute,
} from "pex-gpu";
import type { AABB } from "pex-geom";
import type {
  CameraView,
  FirstPersonControls,
  FirstPersonControlsOptions,
  FlyControls,
  FlyControlsOptions,
  FrustumBounds,
  KeyboardManagerOptions,
  MapControls,
  OrbitControls,
  OrbitControlsOptions,
  PointerManagerOptions,
  SensorFit,
  TrackballControls,
  TrackballControlsOptions,
} from "cameras";
import type { Vec2, Vec3, Quat, Mat3, Mat4, TypedArray } from "pex-math";
import type { ResourceHandle, TextureViewHandle } from "./frame-graph/types.js";
import type { FrameGraph } from "./frame-graph/frame-graph.js";
import type createFullscreenGeometry from "./fullscreen-geometry.js";
import type { LightKind } from "./systems/render-pipeline/shadow-mapping.js";
import type { PostProcessingEffect } from "./systems/render-pipeline/post-processing.js";
import type {
  ComputePassOptions,
  PassPipelineVariant,
  PassScope,
  RenderPassOptions,
} from "./systems/render-pipeline/render-view-passes.js";
import type { RenderTextures } from "./systems/render-pipeline/render-textures.js";
import type { RENDER_PIPELINE_STAGES } from "./systems/render-pipeline/render-pipeline.js";

/** RGB or RGBA color, components in [0, 1]. */
export type Color = number[];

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

/** Plain vertex/index data, as opposed to a GPU-backed descriptor. */
export type AttributeData = TypedArray | Vec3[];
/**
 * A single vertex/index attribute value on a geometry component: plain data, or
 * a GPU-backed descriptor (e.g. built by the glTF loader to share one buffer
 * across attributes/primitives from the same bufferView).
 *
 * The descriptor is pex-gpu's `VertexAttribute` with an optional buffer — the
 * `offset`, `arrayStride` and `format` a draw reads it with. `format` is an
 * override on the format inferred from the shader's WGSL type, needed whenever
 * that type does not determine the storage width: `vec4u` accepts
 * uint8x4/uint16x4/ uint32x4 alike, so integer attributes such as `joints` must
 * say which they are.
 */
export type GeometryAttribute =
  | AttributeData
  | (Omit<VertexAttribute, "buffer"> & {
      /**
       * The buffer to draw from. Without one, `data` is uploaded into a buffer
       * the geometry system allocates, owns and frees.
       */
      buffer?: GpuBuffer;
      /**
       * This attribute's own values, tightly packed — what reads it CPU-side
       * (bounds, helpers) use, as opposed to the buffer, which may hold more
       * than this attribute and is indexed by `offset`/`arrayStride`.
       */
      data?: AttributeData;
      /** Re-uploads the buffer's data on the next geometry-system update. */
      dirty?: boolean;
      /**
       * Elements to reserve, so data that changes count is written in place
       * instead of reallocating. Doubles when exceeded, never shrinks, and is
       * freed with the attribute. Costs the out-of-range validation error an
       * exactly sized buffer raises when a draw runs past its contents.
       */
      capacity?: number;
    });

// Entity
/** Identifier handed out by `createEntity`, and the key of every system cache. */
export type EntityId = number; // eslint-disable-line sonarjs/redundant-type-aliases -- Names the role in signatures and docs

export interface Entity {
  id: EntityId;
  /** Debug/display label, e.g. set by loaders and helper tools. */
  name?: string;
  ambientLight?: AmbientLightComponentOptions;
  animation?: AnimationComponentOptions;
  /**
   * Multiple named animations (e.g. from a glTF file); systems/animation.ts
   * plays these instead of `animation` when set.
   */
  animations?: AnimationComponentOptions[];
  areaLight?: AreaLightComponentOptions;
  axesHelper?: AxesHelperComponentOptions;
  boundingBoxHelper?: BoundingBoxHelperComponentOptions;
  skeletonHelper?: SkeletonHelperComponentOptions;
  cameraHelper?: CameraHelperComponentOptions;
  camera?: CameraComponentOptions;
  controls?: ControlsComponentOptions;
  directionalLight?: DirectionalLightComponentOptions;
  geometry?: GeometryComponentOptions;
  gridHelper?: GridHelperComponentOptions;
  lightHelper?: LightHelperComponentOptions;
  material?: MaterialComponentOptions;
  morph?: MorphComponentOptions;
  pointLight?: PointLightComponentOptions;
  postProcessing?: PostProcessingComponentOptions;
  reflectionProbe?: ReflectionProbeComponentOptions;
  skin?: SkinComponentOptions;
  skybox?: SkyboxComponentOptions;
  spotLight?: SpotLightComponentOptions;
  transform?: TransformComponentOptions;
  vertexHelper?: VertexHelperComponentOptions | VertexHelperComponentOptions[];
  /** Layer name used to filter entities per render view. */
  layer?: string | undefined;
  /** `layer`, or the closest ancestor's, added by the layer system. */
  _layer?: string | undefined;
  /** Cached transform state, added by the transform system. */
  _transform?: TransformCache;
  /** Cached geometry GPU resources, added by the geometry system. */
  _geometry?: GeometryCache;
  /** Controller instance declared by `controls`, added by the controls system. */
  _controls?: Controls;
  /** Baked IBL GPU resources, added by the reflection-probe system. */
  _reflectionProbe?: ReflectionProbeCache;
  /** Last frame's shader hook uniforms, added by the renderer base. */
  _hookUniforms?: {
    hooks?: ShaderHooks;
    frameIndex?: number;
    uniforms?: Uniforms;
  };
}

/**
 * Baked image-based lighting resources for a reflection probe entity. Field
 * naming follows the glTF `EXT_lights_image_based` vocabulary (specular
 * cubemap
 *
 * - Irradiance coefficients) so a future loader maps onto it directly.
 */
export interface ReflectionProbeCache {
  /** Prefiltered specular radiance cubemap (roughness mapped to mip level). */
  specularTexture: GpuTexture;
  /** L2 spherical harmonics diffuse irradiance coefficients (9 × vec4f). */
  irradianceCoefficients: GpuBuffer;
  /** Trilinear sampler for the specular cubemap. */
  sampler: GPUSampler;
  /**
   * Mip levels in specularTexture; drives the shader's roughness-to-lod
   * mapping.
   */
  roughnessLevels: number;
  /** Rotation applied to the sampled reflection/normal directions. */
  rotation?: Mat3 | undefined;
  /** Multiplier applied to the probe's indirect diffuse + specular output. */
  intensity?: number | undefined;
}

// Components
export interface AmbientLightComponentOptions {
  color?: Color;
  /**
   * Luminance in cd/m², the same unit as image-based lighting: a stand-in for
   * an environment of uniform brightness rather than an extra lamp.
   */
  intensity?: number;
  /**
   * `intensity`, unconverted — the shaders take luminance. Added by the light
   * system.
   */
  _intensity?: number;
}
/** One animated property of one entity, sampled from keyframes. */
export interface AnimationChannel {
  /** Keyframe times, in seconds. */
  input: Float32Array;
  /**
   * One value per keyframe — three per keyframe for CUBICSPLINE: in-tangent,
   * data point, out-tangent.
   */
  output: number[][];
  /** "STEP", "CUBICSPLINE", or LINEAR for anything else. */
  interpolation: string;
  target: Entity;
  path: "translation" | "rotation" | "scale" | "weights";
}
export interface AnimationComponentOptions {
  name?: string;
  playing?: boolean;
  loop?: boolean;
  time?: number;
  /**
   * Total animation length in seconds; falls back to the last channel's input
   * when unset.
   */
  duration?: number;
  channels?: AnimationChannel[];
  // Runtime, maintained by the animation system.
  prevTime?: number;
  needsUpdate?: boolean;
}
/**
 * What one light's shadow map is, for one declaration scope.
 *
 * Everything here depends on the caster set as well as the light — the frustum
 * is fitted to it, and the bucket slot is handed out per scope — so it cannot
 * live flat on the component: a light without a `layer` is declared once per
 * camera layer, and a single set of fields would leave every camera but the
 * last shading against another scope's projection.
 */
export interface LightShadow {
  /** Whether the map is a cube (point lights) rather than a 2D layer. */
  cubemap: boolean;
  /**
   * The size-bucketed array this map is a layer of, shared with every other
   * caster of the same size: which bucket binding the shader samples, and the
   * light's slot in it.
   */
  bucket: number;
  layer: number;
  /** The fitted frustum, which PCSS linearises the stored depth against. */
  near: number;
  far: number;
  /**
   * The bulb radius as a fraction of the map, which is what makes a penumbra
   * scale with the light's physical size: PCSS works in shadow-map UV, and the
   * same bulb covers more of a map fitted tightly to the casters than of one
   * that spans the scene. Measured where the projection holds it constant —
   * across the box for an orthographic light, at the near plane for a
   * perspective one.
   */
  radiusUV: Vec2;
  /** Fitted to the scope's casters, so it must be sampled with its own map. */
  projectionMatrix: Mat4;
  /** Resolved during execution; unset when the light did not cast this scope. */
  texture: GpuTexture | undefined;
}
/** Shadow-mapping internals shared by shadow-casting lights. */
/** A light whose shadow is a 2D map, and so takes the rasterizer depth bias. */
export type Shadow2DLightComponentOptions =
  | AreaLightComponentOptions
  | DirectionalLightComponentOptions
  | SpotLightComponentOptions;
/** Any light component that can cast a shadow. */
export type ShadowCastingLightComponentOptions =
  Shadow2DLightComponentOptions | PointLightComponentOptions;
/** Any light component. */
export type LightComponentOptions =
  AmbientLightComponentOptions | ShadowCastingLightComponentOptions;
export interface LightShadowInternals {
  /**
   * `intensity` converted to the unit the shaders integrate — illuminance (lx)
   * for a directional light, luminous intensity (cd) for point and spot,
   * luminance (cd/m²) for area. Added by the light system.
   */
  _intensity?: number;
  _viewMatrix?: Mat4;
  _direction?: Vec3;
  /**
   * One shadow per declaration scope, keyed the way the pipeline scopes shadow
   * passes (`""` for an unlayered camera). Added by the render pipeline.
   */
  _shadows?: Map<string, LightShadow>;
  /** Frustum-fitting scratch, reused across frames to avoid reallocating. */
  _sceneBboxInLightSpace?: AABB;
  _sceneBbox?: AABB;
}
export interface AreaLightComponentOptions extends LightShadowInternals {
  color?: Color;
  /**
   * Luminous power in lumens, spread over the emitting surface — the world x
   * and y extent — to give the luminance the shader integrates. Scaling the
   * light up therefore dims it, since the same power covers more area. Halved
   * again when `doubleSided`.
   */
  intensity?: number;
  disk?: boolean;
  doubleSided?: boolean;
  /** Shadow-map rasterizer constant depth bias. */
  depthBias?: number;
  /**
   * Shadow-map rasterizer slope-scaled depth bias, the effective term on a
   * float depth map (raise to remove acne).
   */
  depthBiasSlopeScale?: number;
  /**
   * Upper bound on the applied depth bias to limit peter-panning (0 disables
   * the clamp).
   */
  depthBiasClamp?: number;
  /**
   * Soft-shadow (PCSS) light radius in world units (scaled by the light's world
   * extent): larger widens the penumbra.
   */
  bulbRadius?: number;
  castShadows?: boolean;
  shadowMapSize?: number;
  /** World-space half edges of the emitting surface. Added by the light system. */
  _halfExtentX?: Vec3;
  _halfExtentY?: Vec3;
}
export type AxesHelperComponentOptions = Record<string, never>;
export interface BoundingBoxHelperComponentOptions {
  color?: Color;
}
export interface SkeletonHelperComponentOptions {
  color?: Color | Color[];
}
/**
 * The frustum is drawn in other cameras' views; `crossHair`, `thirds` and
 * `safeAreas` are framing guides drawn in the camera's own view.
 */
export interface CameraHelperComponentOptions {
  color?: Color;
  /** Cross at the frame centre. */
  crossHair?: boolean;
  /** Rule-of-thirds grid. */
  thirds?: boolean;
  /** Action (93%) and title (90%) safe areas, after EBU R 95. */
  safeAreas?: boolean;
}
export interface CameraComponentOptions {
  projection?: "perspective" | "orthographic";
  /**
   * Default: 0.01 m. Reversed-Z makes depth precision independent of `near`, so
   * it only sets what clips: at the default fov, a subject down to ~1 cm can
   * fill the frame.
   *
   * Post-processing reads depth as a positive distance from the camera, so an
   * orthographic `near` below 0 leaves what is behind the camera to ambient
   * occlusion, depth of field and motion blur as negative depths.
   */
  near?: number;
  /**
   * `Infinity` for an infinite perspective projection, as glTF asks for when
   * `zfar` is undefined: nothing is clipped, the background reads as infinitely
   * far, and culling keeps no far plane. Finite under an orthographic
   * projection, whose depth is linear between near and far.
   */
  far?: number;
  /** Magnification: values above 1 zoom in. */
  zoom?: number;
  backgroundColor?: Color;
  culling?: boolean;
  /** Vertical field of view in radians. Derived when `focalLength` is set. */
  fov?: number;
  /** Focal length of the camera lens in mm. Leave undefined to drive `fov`. */
  focalLength?: number;
  /** Orthographic half of the vertical extent at zoom 1. */
  size?: number;
  /**
   * Orthographic frustum `[left, right, bottom, top]` at zoom 1, used as is:
   * overrides `size` and the aspect ratio.
   */
  bounds?: FrustumBounds;
  /**
   * Ratio of camera lens opening, f-number, f/N, aperture [1.2 - 32] in mm.
   *
   * Drives both the depth of field and the exposure — one opening, as on a real
   * camera: stopping down for a deeper focus also darkens the image.
   *
   * The default is the exposure's f/16, not a bokeh-friendly one. A shot that
   * wants shallow focus opens up and re-meters on `shutterSpeed` or `iso`.
   */
  fStop?: number;
  /** Time the sensor is exposed for, in seconds (1/125, not 125). */
  shutterSpeed?: number;
  /** Sensor sensitivity, in ISO. */
  iso?: number;
  /**
   * Stops of exposure on top of the one metered from the optics — positive
   * brightens. Unlike the post-processing grading exposure, this is part of the
   * camera, so it changes what bloom, lens flare and depth of field see.
   *
   * Also how a scene lit in relative rather than physical units is metered:
   * there is no unitless exposure mode, so such a scene compensates the ~15
   * stops between its own scale and a lux-and-lumens one here.
   */
  exposureCompensation?: number;
  /** Physical camera sensor or film size [sensorWidth, sensorHeight] in mm. */
  sensorSize?: [number, number];
  /** Matching of camera frame to sensor frame. */
  sensorFit?: SensorFit;
  /** Sub-rectangle of a larger view, for tiled or multi-screen rendering. */
  view?: CameraView;
  /** Region of the target this camera renders into. */
  viewport?: Viewport;
  /**
   * Draw the final image into `viewport` on the canvas. `render()` returns it
   * either way. Default: true.
   */
  blit?: boolean;
  // Runtime, maintained every frame by the camera system.
  /** From `view.totalSize`, else from the viewport. */
  aspect?: number;
  projectionMatrix?: Mat4;
  viewMatrix?: Mat4;
  inverseViewMatrix?: Mat4;
  frustum?: Float32Array;
  /** Sensor height spanning the viewport height after `sensorFit`, in mm. */
  _sensorHeight?: number;
  /** Focal length matching the zoomed field of view on `_sensorHeight`, in mm. */
  _focalLength?: number;
  /** Inverse of `projectionMatrix`, for reconstructing view position. */
  _inverseProjectionMatrix?: Mat4;
  /**
   * Sub-pixel NDC offset for this frame while temporal antialiasing is on, zero
   * otherwise. Applied after projection, so `projectionMatrix` stays unjittered
   * for everything reconstructing view position from it.
   */
  _jitter?: Vec2;
  /**
   * The resolved exposure, pre-multiplied into everything that writes scene
   * colour. Added by the camera system.
   */
  _exposure?: number;
  /** `projectionMatrix * viewMatrix`, this frame and last. Never jittered. */
  _viewProjectionMatrix?: Mat4;
  _previousViewProjectionMatrix?: Mat4;
  /** `viewMatrix` last frame, for view depth across frames. */
  _previousViewMatrix?: Mat4;
  /** Cleared once a real view-projection has been seeded into the previous. */
  _hasPreviousViewProjectionMatrix?: boolean;
  /** Inverse of `_viewProjectionMatrix`, for reconstructing world position. */
  _inverseViewProjectionMatrix?: Mat4;
  /**
   * Set for the one frame following `cameraSystem.resetTemporal(entity)`, and
   * read by anything accumulating across frames: this frame does not continue
   * from the last, so its history describes somewhere else.
   */
  _temporalReset?: boolean;
}
export interface DirectionalLightComponentOptions extends LightShadowInternals {
  color?: Color;
  /**
   * Illuminance in lux (lm/m²) on a surface facing the light — the unit
   * `KHR_lights_punctual` uses. Distance-independent: a directional light is
   * infinitely far away, so it does not fall off. Midday sun is around 100 000
   * lx, an overcast sky around 1000 lx.
   */
  intensity?: number;
  /** Shadow-map rasterizer constant depth bias. */
  depthBias?: number;
  /**
   * Shadow-map rasterizer slope-scaled depth bias, the effective term on a
   * float depth map (raise to remove acne).
   */
  depthBiasSlopeScale?: number;
  /**
   * Upper bound on the applied depth bias to limit peter-panning (0 disables
   * the clamp).
   */
  depthBiasClamp?: number;
  /**
   * Soft-shadow (PCSS) light size. A directional light is at infinity, so this
   * reads as an angular size relative to the shadow frustum: larger widens the
   * penumbra.
   */
  bulbRadius?: number;
  castShadows?: boolean;
  shadowMapSize?: number;
}
export interface GeometryComponentOptions {
  positions?: GeometryAttribute;
  normals?: GeometryAttribute;
  /**
   * Absent tangents are fine: the shader derives a TBN from screen-space
   * derivatives.
   */
  tangents?: GeometryAttribute;
  uvs?: GeometryAttribute;
  /** Alias of `uvs`. */
  texCoords?: GeometryAttribute;
  /** Alias of `uvs`. */
  uvs0?: GeometryAttribute;
  /** Alias of `uvs`. */
  texCoords0?: GeometryAttribute;
  uvs1?: GeometryAttribute;
  /** Alias of `uvs1`. */
  texCoords1?: GeometryAttribute;
  vertexColors?: GeometryAttribute;
  cells?: GeometryAttribute;
  /** Alias of `cells`. */
  indices?: GeometryAttribute;
  weights?: GeometryAttribute;
  joints?: GeometryAttribute;
  /** Instanced */
  offsets?: GeometryAttribute;
  /** Instanced */
  rotations?: GeometryAttribute;
  /** Instanced */
  scales?: GeometryAttribute;
  /** Instanced */
  colors?: GeometryAttribute;
  /**
   * Vertices to draw; inferred from the indices or the position buffer when
   * unset.
   */
  count?: number;
  instanceCount?: number;
  /** Whether the entity takes part in frustum culling. Default: true. */
  culled?: boolean;
  /** Default: "triangle-list". */
  topology?: GPUPrimitiveTopology;
  /**
   * Attributes beyond the ones named above, keyed by the WGSL vertex input they
   * feed — so reaching them needs a material hook declaring that input. Handled
   * like a named attribute: plain data is uploaded and re-uploaded on `dirty`,
   * a buffer handed over is bound as it is, and only what the geometry system
   * allocated is freed with the entity.
   */
  attributes?: Record<string, GeometryAttribute | GpuBuffer>;
  /** Runtime, computed by the geometry system. */
  bounds?: AABB & {
    /** Recompute the bounds on the next geometry-system update. */
    dirty?: boolean;
  };
}
export interface GridHelperComponentOptions {
  color?: Color;
  size?: number;
  /** Lines per axis. */
  step?: number;
}
export type LightHelperComponentOptions = Record<string, never>;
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
   * draws first. Also where transmission layers split. Defaults to 0.
   */
  renderOrder?: number;
  /** Default: `true` unless `blend` is set. */
  depthWriteEnabled?: boolean;
  /**
   * Default: the renderer's own ("greater-equal", "greater" for lines). Camera
   * depth is reversed-Z: near is 1, far is 0, so "greater" means closer.
   */
  depthCompare?: GPUCompareFunction;
  /** Default: "back". */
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
   * turns it off. Default: 0.15
   */
  specularAntiAliasingVariance?: number;
  /**
   * Cap on what specular anti-aliasing adds to the squared roughness, in [0,
   * 1]. 0 turns it off. Default: 0.2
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
 * One morphable attribute, blended element-wise: flat attribute data, as the
 * glTF loader produces, or one scalar or vector per vertex.
 */
export type MorphAttribute =
  | Int8Array
  | Uint8Array
  | Int16Array
  | Uint16Array
  | Uint32Array
  | Float32Array
  | (number | number[])[];
export interface MorphComponentOptions {
  /**
   * The unmorphed geometry attributes, keyed the way the geometry component
   * keys them.
   */
  sources: Record<string, MorphAttribute>;
  /**
   * Morph targets keyed by attribute, each holding one array per target — the
   * transpose of glTF's `mesh.primitive.targets`, which is an array of
   * attribute dictionaries. Same word, different shape.
   */
  targets: Record<string, MorphAttribute[]>;
  /** `sources` blended by `weights`, written each update; seeded from `sources`. */
  current?: Record<string, MorphAttribute>;
  weights?: number[];
}

/** Keyboard input of a controls component. */
export interface ControlsKeyboardOptions extends KeyboardManagerOptions {
  /**
   * Listened to for keys. An element only hears them while focused, so it needs
   * a `tabindex`. Defaults to `window`.
   */
  target?: EventTarget;
}

/** Pointer and keyboard input shared by the controls components. */
export interface ControlsInputOptions {
  /** Element listened to for pointer input. Defaults to the canvas. */
  element?: HTMLElement;
  /** Pointer manager options. `interactiveArea` defaults to the camera viewport. */
  pointer?: PointerManagerOptions;
  /**
   * Keyboard manager options. Set by the first person and fly factories; `null`
   * disables the keys.
   */
  keyboard?: ControlsKeyboardOptions | null;
}

/** A controls component: the controller to create, its options and the input. */
export type ControlsComponent<Controller, Options> = {
  /** Instantiated by the controls system. */
  controller: Controller;
} & Omit<Options, "lens"> &
  ControlsInputOptions;
export type OrbitControlsComponentOptions = ControlsComponent<
  typeof OrbitControls,
  OrbitControlsOptions
>;
export type MapControlsComponentOptions = ControlsComponent<
  typeof MapControls,
  OrbitControlsOptions
>;
export type TrackballControlsComponentOptions = ControlsComponent<
  typeof TrackballControls,
  TrackballControlsOptions
>;
export type FirstPersonControlsComponentOptions = ControlsComponent<
  typeof FirstPersonControls,
  FirstPersonControlsOptions
>;
export type FlyControlsComponentOptions = ControlsComponent<
  typeof FlyControls,
  FlyControlsOptions
>;
/**
 * Declares a controller for a camera entity. `position` defaults to the
 * transform position; `controller`, `position`, `target`, `up`, `bindings` and
 * the input options are read when the controller is created, other settings
 * whenever they change.
 */
export type ControlsComponentOptions =
  | OrbitControlsComponentOptions
  | MapControlsComponentOptions
  | TrackballControlsComponentOptions
  | FirstPersonControlsComponentOptions
  | FlyControlsComponentOptions;
export type Controls =
  | OrbitControls
  | MapControls
  | TrackballControls
  | FirstPersonControls
  | FlyControls;
export interface PointLightComponentOptions extends LightShadowInternals {
  color?: Color;
  /**
   * Luminous power in lumens, radiated equally in every direction: the light
   * system divides by 4π to get the luminous intensity the shader integrates. A
   * 75 W incandescent bulb is around 1000 lm.
   *
   * `KHR_lights_punctual` measures point lights in candela instead; the glTF
   * loader converts.
   */
  intensity?: number;
  /**
   * Distance at which the light stops contributing, in meters. Infinite by
   * default, matching glTF — the cutoff bounds the light's shadow map and
   * culling work, it is not what makes it fall off.
   */
  range?: number;
  /** 1/`range`², or 0 when infinite. Added by the light system. */
  _invSqrFalloff?: number;
  /**
   * Shadow-map bias as a fraction of the light's far plane, applied to the
   * depth compare. Point lights write radial distance to `frag_depth`, which
   * the rasterizer's `depthBias` does not apply to — hence a different term
   * from the one every other light takes.
   */
  depthBiasNormalized?: number;
  bulbRadius?: number;
  castShadows?: boolean;
  shadowMapSize?: number;
}
export interface SSAOComponentOptions {
  type?: "sao" | "gtao";
  /**
   * How far to take the term towards full occlusion: 0 leaves surfaces
   * unoccluded, 1 applies the estimate as computed.
   */
  mix?: number;
  /** World (view space) size of the occlusion sphere, in meters. */
  radius?: number;
  brightness?: number;
  contrast?: number;

  /** SAO: samples per pixel. */
  saoSamples?: number;
  /**
   * SAO: scales the occlusion sum before the anti-tone map; useful range is
   * roughly 0.1 to 1. GTAO uses `finalValuePower`.
   */
  intensity?: number;
  /** SAO: bias against occlusion in smooth corners, in meters. */
  bias?: number;
  /** SAO: turns of the sampling spiral. Prime, so taps don't line up. */
  spiralTurns?: number;
  /**
   * SAO: reach of the bilateral blur either side of a pixel, in pixels, or
   * negative to leave the estimate raw. Nine taps span it.
   */
  blurRadius?: number;
  /** SAO: how sharply the bilateral blur rejects a depth difference. */
  blurSharpness?: number;

  /**
   * GTAO: azimuthal slices of the horizon search, and the only control over the
   * low-frequency blotching a spatial denoiser cannot remove. Three is enough
   * alongside `taa`, which rotates the azimuths per frame and averages the
   * error between them; without it, raise this rather than `denoisePasses` when
   * the occlusion reads as a pattern instead of grain.
   */
  slices?: number;
  /** GTAO: steps along each slice. The total tap count is `slices` times it. */
  stepsPerSlice?: number;
  /**
   * GTAO: also estimate the average unoccluded direction, which then drives the
   * irradiance lookup and the specular occlusion cone instead of the surface
   * normal and the flat visibility term. Costs the buffer's other three
   * channels and a handful of transcendentals per slice.
   */
  bentNormals?: boolean;
  /**
   * GTAO: lets the tuned radius differ from the ground-truth one, countering
   * biases screen-space gathering has no way to avoid. Expected range [0.3,
   * 3.0].
   */
  radiusMultiplier?: number;
  /** GTAO: fraction of the radius over which a sample fades out. [0, 1] */
  falloffRange?: number;
  /**
   * GTAO: 1 spreads samples evenly along a slice, higher pulls them towards the
   * center, where the small crevices are. Expected range [1, 3].
   */
  sampleDistributionPower?: number;
  /**
   * GTAO: discards samples behind the center sooner, countering a depth buffer
   * that holds no thickness information. Expected range [0, 0.7].
   */
  thinOccluderCompensation?: number;
  /** GTAO: `occlusion = pow(occlusion, finalValuePower)`. [0.5, 5.0] */
  finalValuePower?: number;
  /**
   * GTAO: trades memory bandwidth against temporal stability and thin-object
   * accuracy — higher reads a coarser depth mip at the same offset. [0, 30]
   */
  depthMipSamplingOffset?: number;
  /** GTAO: edge-aware denoise passes. 0 leaves the estimate raw. */
  denoisePasses?: number;
  /** GTAO: the denoiser's center tap weight. Higher blurs less. */
  denoiseBlurBeta?: number;
}
export interface DoFComponentOptions {
  /**
   * Take the circle of confusion from the camera's own optics — `focalLength`,
   * `fStop` and the sensor height the camera system fitted to the viewport.
   *
   * False swaps in {@link DoFComponentOptions.blurriness},
   * {@link DoFComponentOptions.focusRange} and
   * {@link DoFComponentOptions.focusFalloff}, which describe the same curve for
   * a scene that has no camera to speak of. Both produce a radius in the same
   * units through the same cap, so switching changes the curve and never the
   * scale.
   *
   * An orthographic camera has no lens: it defocuses as the one its `fov`
   * describes would, zoom included. Either way depth is measured from the
   * camera, so moving an orthographic camera along its axis changes the blur
   * but not the framing.
   */
  physical?: boolean;
  /** The point to focus on in meters. */
  focusDistance?: number;
  /**
   * Read the depth buffer to find the first intersecting object to focus on
   * instead of a fixed focus distance.
   *
   * A median over a small cross rather than one texel, so a thin object
   * crossing the reticle does not rack the whole image's focus onto it.
   */
  focusOnScreenPoint?: boolean;
  /** The normalized screen point to focus on when "focusOnScreenPoint" is true. */
  screenPoint?: Vec2;
  /**
   * Multiplier on the circle of confusion, when `physical`. The f-stop and the
   * focal length decide the blur; this is the artistic override for a shot that
   * wants more of it than the lens gives.
   */
  focusScale?: number;
  /**
   * Background blur at infinity, as a fraction of viewport height, when
   * `physical` is false. The foreground's is unbounded and stops at
   * {@link DoFComponentOptions.maxCoCRadius}, which is how a real lens behaves.
   */
  blurriness?: number;
  /**
   * Depth of the in-focus zone around the focus distance in meters, when
   * `physical` is false.
   */
  focusRange?: number;
  /**
   * How sharply blur ramps outside that zone, when `physical` is false. 1 is
   * linear, above holds focus longer then blurs faster, below leaves the zone
   * immediately.
   */
  focusFalloff?: number;
  /**
   * Largest circle of confusion radius, as a fraction of viewport height.
   *
   * A cap, and also the sample budget: the gather spends
   * {@link DoFComponentOptions.nearRings}, {@link DoFComponentOptions.farRings}
   * and {@link DoFComponentOptions.samples} taps over whatever radius the
   * neighbourhood asks for, so this decides how thinly they can ever be spread.
   * A fraction of height rather than pixels, which is what keeps one setting
   * blurring over the same fraction of the image at every resolution.
   */
  maxCoCRadius?: number;
  /**
   * Most concentric rings the near field's gather may spend. Quality, not
   * radius.
   *
   * A cap rather than a count: one ring per pixel of radius resolves a disc
   * exactly, so the gather takes that many until this binds. Below it a small
   * circle of confusion costs proportionally fewer taps; above it the rings
   * spread and the mip chain covers the gap, which shows as coverage falling
   * off in steps one ring apart.
   *
   * Rings are evenly spaced and carry samples in proportion to their
   * circumference, so tap density is uniform per unit area and one mip level
   * serves the whole kernel. Raising this converges on a flat disc; it does not
   * change how far the blur reaches.
   *
   * Separate from {@link DoFComponentOptions.farRings} because the two spans are
   * not comparable: a foreground scatters in from wherever it is, so the near
   * field is sized by the neighbourhood, where the far field is sized by one
   * pixel's own defocus. The near field is therefore the one a shared cap
   * starves.
   */
  nearRings?: number;
  /**
   * Most concentric rings the far field's gather may spend. Quality, not
   * radius. See {@link DoFComponentOptions.nearRings}.
   */
  farRings?: number;
  /**
   * Samples in the first ring; ring i carries i times this. Quality, not
   * radius.
   */
  samples?: number;
  /**
   * Let each ring of the far field occlude the rings beyond it, approximating a
   * depth ordering within the background: two background surfaces at different
   * depths then read as two surfaces rather than one average. Off is the plain
   * weighted sum, where the further one bleeds through.
   *
   * Only within the background. How far the background bleeds over the geometry
   * in front of it is capped by that geometry's own defocus, which is
   * unconditional and not this.
   */
  ringOcclusion?: boolean;
  /**
   * Filter the gathered fields before compositing, which is what removes the
   * ring structure a modest sample budget leaves behind. One pass and two half
   * resolution textures.
   */
  postFilter?: boolean;
  /**
   * Blur the sharp image by its own small radius where the half-resolution
   * gather is too coarse to describe one — about one to three pixels.
   *
   * What stops focus racking from popping as content crosses that width. Three
   * extra full-resolution taps.
   */
  transitionBlur?: boolean;
  /**
   * Per-channel displacement of the bokeh, as a fraction of its radius. 0 skips
   * the three taps it costs.
   *
   * Only the fringing that scales with the circle of confusion belongs here.
   * The lateral kind scales with distance from the optical centre instead,
   * which is a different function of a different variable and belongs with
   * distortion and vignetting, after the tone map.
   */
  chromaticAberration?: number;
  /**
   * Threshold for out of focus highlights, on the luma of the exposed image —
   * the units bloom thresholds in, so the two effects agree on what counts as
   * bright.
   */
  luminanceThreshold?: number;
  /**
   * Extra punch for out of focus highlights, as a multiplier approaching `1 +
   * luminanceGain`. Artistic, and off by default.
   *
   * Not an energy correction, despite what the control is usually called
   * elsewhere: a normalised gather of unclamped radiance already spreads a
   * highlight over its disc correctly, since a point of radiance `L` covering
   * one pixel over a disc of area `A` arrives at `L / A` per pixel on its own.
   * The boost older depth of field carries exists because a clamped pipeline
   * destroyed the highlight's real intensity before the blur ran. Nothing is
   * clamped here, so raising this makes bokeh brighter than the lens would —
   * which is a look, not a fix.
   */
  luminanceGain?: number;
  /**
   * Half-width of the ramp into the highlight boost, as a fraction of
   * {@link DoFComponentOptions.luminanceThreshold}. 0 is a hard cutoff, 0.5 a
   * wide fade.
   *
   * The boost is multiplied by a per-pixel circle of confusion, which is never
   * perfectly steady, so a hard cutoff turns a highlight sitting at the
   * threshold into one that blinks instead of one that fades in as it
   * defocuses.
   */
  luminanceKnee?: number;
  /**
   * Show the circle of confusion instead of the image: near red, far blue, the
   * tile's gather radius green.
   */
  debug?: boolean;
}
export interface MSAAComponentOptions {
  /** Multisample anti-aliasing samples: 1 or 4. */
  sampleCount?: number;
}
export interface FXAAComponentOptions {
  /** For edge luma threshold: 0 to 4. */
  quality?: number;
  /** Higher = softer. Helps mitigate fireflies but will blur small details. */
  subPixelQuality?: number;
}
export interface SMAAComponentOptions {
  /** 0 to 3 (60/80/95/99% of the quality). */
  quality?: number;
  edges?: "luma" | "color" | "depth";
  /**
   * Lower the luma or color edge threshold where the depth buffer has an edge,
   * scaling it up everywhere else: geometry stays antialiased while texture
   * detail is left alone.
   */
  predication?: boolean;
  /** Depth difference counting as an edge for predication. */
  predicationThreshold?: number;
  /** How much predication scales the edge threshold up: 1 to 5. */
  predicationScale?: number;
  /** How much predication lowers the threshold at depth edges: 0 to 1. */
  predicationStrength?: number;
  /**
   * `"t2x"` jitters the camera between two sub-pixel positions and resolves
   * each frame with the previous one. Temporal antialiasing supersedes it: with
   * `taa` on, this runs as 1x.
   */
  mode?: "1x" | "t2x";
  /**
   * T2x only: reproject the previous frame through the velocity buffer rather
   * than blending it in place, which ghosts anything moving.
   */
  reprojection?: boolean;
  /**
   * T2x reprojection: the higher, the sooner a pixel whose motion changed stops
   * blending with its history. 0 to 80.
   */
  reprojectionWeightScale?: number;
}
export interface MotionBlurComponentOptions {
  /**
   * Fraction of the frame the shutter is open, scaling the motion that is
   * smeared along. 1 blurs the whole frame's motion; 0 skips the effect.
   */
  intensity?: number;
  /** Samples gathered per pixel. The reference uses 35. */
  samples?: number;
  /**
   * Tile size in pixels, and so the longest motion the filter can represent:
   * the neighbourhood pass reaches exactly one tile out, and anything moving
   * further arrives from a tile nothing looked at. Raising it widens the
   * longest streak and coarsens where streaks begin and end.
   */
  tileSize?: number;
  /**
   * Bias on the unblurred centre sample's weight. Higher keeps more of the
   * original pixel, which is what stops thin features thinning out.
   */
  centerWeightBias?: number;
  /**
   * How quickly sampling swings from across the dominant motion to along the
   * pixel's own as that motion grows.
   */
  directionBlend?: number;
  /** Baseline jitter in pixels, divided by the sample count. */
  jitterScale?: number;
  /**
   * How far from a tile border a pixel starts borrowing the neighbouring tile's
   * motion, trading a visible seam between tiles for noise.
   */
  tileBlend?: number;
}
export interface TAAComponentOptions {
  /**
   * Paint what the resolve decided rather than what it produced: red where
   * there is no history to blend, orange where reprojection was rejected,
   * yellow where the depth test called it a disocclusion, magenta where the
   * history was off-screen, and otherwise blue with green rising as the
   * neighbourhood clip had to overrule the history.
   *
   * Published as `"taa.debug"` from a pass of its own, so reading it does not
   * disturb the accumulator.
   */
  debug?: boolean;
  /**
   * Weight given to the current frame, so roughly one over the number of frames
   * accumulated. Lower converges further and ghosts more; the jitter sequence
   * is eight frames long, so below ~0.05 the window outruns it.
   */
  blendFactor?: number;
  /**
   * Half-width of the variance term of the history clipping box, in standard
   * deviations of the 3x3 neighbourhood.
   *
   * It can only widen that box, never narrow it: the floor is the
   * neighbourhood's own rounded min/max extent, which a converged history lies
   * inside by construction. So raising it lets more ghosting survive on noisy
   * content whose real range exceeds one 3x3, and lowering it does nothing
   * below ~1.
   */
  varianceGamma?: number;
  /**
   * Contrast-adaptive sharpening applied after the resolve, winning back the
   * softness that resampling the history every frame introduces. 0 skips the
   * pass; 1 is the reference's strongest setting.
   */
  sharpness?: number;
  /**
   * How far the depth recorded where a pixel reprojects to may differ from the
   * depth that pixel's surface would have had there, as a fraction of it,
   * before the history is taken to describe something else and thrown away.
   *
   * This is what catches a surface that was hidden last frame and is visible
   * now: neighbourhood clipping only asks whether the history looks plausible
   * beside its neighbours, which an occluder of similar colour passes while
   * being entirely the wrong surface. Costs one full-screen pass and one
   * half-float texture kept between frames; 0 skips both.
   */
  disocclusionTolerance?: number;
}
export interface FogComponentOptions {
  color?: Color;
  start?: number;
  density?: number;
  /**
   * Opacity the fog never exceeds, so the background stays visible at any
   * distance — infinitely far under an infinite far plane, where it would
   * otherwise turn entirely into the fog colour.
   */
  maxOpacity?: number;
  /**
   * Distance from the camera, in meters, past which nothing is fogged. Excludes
   * the background, e.g. a sky that already holds its own haze, once larger
   * than the scene. Infinite by default: everything is fogged.
   */
  cutoffDistance?: number;
  sunPosition?: Vec3;
  sunDispertion?: number;
  sunIntensity?: number;
  sunColor?: Color;
  inscatteringCoeffs?: Vec3;
}
export interface BloomComponentOptions {
  /** The bloom quality: 0 or 1 (0 is faster but flickers). */
  quality?: number;
  /** The function used to determine the brightness of a pixel for the threshold. */
  colorFunction?: "luma" | "luminance" | "average";
  /** The brightness value at which pixels are filtered out for the threshold. */
  threshold?: number;
  /**
   * Half-width of the ramp into the glare, as a fraction of
   * {@link BloomComponentOptions.threshold}. 0 is a hard cutoff, 0.5 a wide
   * fade.
   *
   * Content sitting at the threshold is what it is for: a hard cutoff turns any
   * few-percent wobble in such a pixel — a temporal resolve's residual, a thin
   * line's coverage — into a swing across the whole cutoff, which reads as
   * flicker in the glare.
   */
  softKnee?: number;
  /** The source texture for the threshold. */
  source?: "color" | "emissive";
  /** The strength of the bloom effect. */
  intensity?: number;
  /**
   * Per-level gain applied as the pyramid is built: how much glare gets blended
   * in, not how far it spreads. {@link BloomComponentOptions.levels} is what
   * sets the extent.
   */
  radius?: number;
  /**
   * Levels in the downsample pyramid, each doubling how far the glare spreads.
   *
   * Omitted means as many as the viewport has texels for — the widest, haziest
   * bloom, and the only choice that is resolution-independent. A lower count is
   * the tighter, more contained look, and nothing else exposes it.
   */
  levels?: number;
}
export interface LensFlareComponentOptions {
  /** Overall strength, applied where the flare is added to the image. */
  intensity?: number;
  /** Multiplies every family. A lens coating tints what it fails to transmit. */
  tint?: number[];
  /**
   * Brightness above which a pixel flares, after exposure.
   *
   * Well above bloom's: bloom glares off anything past the display's white,
   * while a ghost is a source bright enough to reflect twice off coated glass
   * and still register. A low value here puts faint copies of the whole image
   * across the frame.
   */
  threshold?: number;
  /** Half-width of the ramp into the flare, as a fraction of the threshold. */
  softKnee?: number;
  /**
   * "bloom" reads bloom's pyramid instead of thresholding again, which costs
   * nothing in a scene that already pays for bloom — at the price of the cutoff
   * and the softness both becoming bloom's, and of
   * {@link LensFlareComponentOptions.blur} selecting a pyramid level rather than
   * running a filter.
   *
   * Falls back to its own bright pass whenever bloom is off.
   */
  source?: false | "bloom";
  /**
   * Ceiling on the bright pass, in exposed units, applied before the threshold.
   *
   * A flare spreads a source's energy over an area, so what survives at a given
   * distance is the source's value times a falloff — and since display white is
   * a fixed number, the distance at which a flare stops being visible grows
   * with the source. Without a ceiling a bright enough highlight draws spikes
   * across the whole frame. Raise it for more reach, not
   * {@link LensFlareComponentOptions.streakLength}.
   */
  clamp?: number;
  /**
   * Dual-filter blur levels applied to the bright pass before the ghosts and
   * the halo resample it, and so how soft they are.
   *
   * They magnify what they read — a ghost at scale three covers nine times the
   * area of its source — and no filter recovers detail a quarter-resolution
   * pass never had, so the softness has to be in the texture. Nearly free: each
   * level is a quarter the area of the one above it.
   *
   * The streaks read the unblurred pass instead. A spike is the diffraction of
   * a peak, and a blurred peak diffracts into a band.
   */
  blur?: number;
  /**
   * Ghosts per family. Each is the aperture imaged by one pair of internal
   * reflections, so the count is how many surface pairs the lens is standing in
   * for.
   */
  ghosts?: number;
  /** Ghosts on the far side of the optical axis from their source. */
  ghostIntensity?: number;
  /** Ghosts on the source's own side, from an odd number of reflections. */
  reversedIntensity?: number;
  /**
   * Ghosts wrapped around the axis in polar coordinates, so a bright point
   * draws an arc rather than a disc. The family that reads as a lens rather
   * than as a row of discs.
   */
  warpedIntensity?: number;
  /**
   * Scale of the first ghost, as a multiple of the source's distance from the
   * axis.
   */
  ghostStart?: number;
  /**
   * Exponent the scales grow by. Above 1 the ghosts crowd near the axis and
   * spread towards the frame edge, which is what a real ghost series does; 1 is
   * an even march no lens produces.
   */
  ghostSpacing?: number;
  /** Multiplied in per ghost, so the series fades as it marches out. */
  ghostDimmer?: number;
  /** The ring drawn by everything at a fixed distance from the optical axis. */
  haloIntensity?: number;
  /** That distance, in screen heights. */
  haloRadius?: number;
  /**
   * Radial dispersion, as a fraction of the frame.
   *
   * Lateral: it grows with distance from the optical axis and vanishes on it,
   * so it fringes the frame edges and never the middle. Past a few percent the
   * families separate into three coloured copies instead of fringing.
   */
  chromaticAberration?: number;
  /** Steps in the spectral sweep. Under three the sweep bands visibly. */
  chromaticSamples?: number;
  /**
   * How strongly flares are suppressed near the optical axis, 0 to 1.
   *
   * Every family's coordinates converge there, so without it a source draws
   * every ghost on top of itself.
   */
  vignette?: number;
  /**
   * The diaphragm's diffraction spikes.
   *
   * Needs a diaphragm: with {@link PostProcessingComponentOptions.blades} under
   * three the aperture is round and produces none, unless
   * {@link LensFlareComponentOptions.streakDirections} names axes directly.
   */
  streakIntensity?: number;
  /**
   * Length of a whole spike, as a fraction of viewport width — it reaches half
   * of this in each direction from the source. 0.5 spans half the frame; 2 runs
   * off both edges, which a bright enough source really does.
   */
  streakLength?: number;
  /**
   * Brightness a pixel needs to spike, on top of the flare threshold.
   *
   * Its own cutoff because a spike is the peak's artifact: what should streak
   * is the few sources bright enough to diffract visibly, not everything that
   * cleared the threshold for a ghost.
   */
  streakThreshold?: number;
  /** Rotates the spikes, in radians, on top of the diaphragm's own rotation. */
  streakRotation?: number;
  /**
   * Passes the streak filter is allowed, each six taps at an eighth resolution.
   *
   * A budget, not a length: how many are used follows from
   * {@link LensFlareComponentOptions.streakLength}, because the stride can only
   * grow so far between passes before the spike breaks into beads, and reaching
   * further than that costs another pass. Set below what a length needs and the
   * spike comes out short rather than beaded.
   */
  streakIterations?: number;
  /**
   * Spike axes, or 0 to take them from the diaphragm.
   *
   * 1 is the single streak a cylindrical anamorphic element gives, which is not
   * the aperture's doing and so has no blade count behind it. Each axis is
   * bidirectional, so it draws two spikes.
   */
  streakDirections?: number;
}
export interface LutComponentOptions {
  texture: GpuTexture;
}
export interface ColorCorrectionComponentOptions {
  brightness?: number;
  contrast?: number;
  saturation?: number;
  hue?: number;
}
export interface VignetteComponentOptions {
  radius?: number;
  intensity?: number;
}
export interface FilmGrainComponentOptions {
  quality?: number;
  size?: number;
  intensity?: number;
  colorIntensity?: number;
  luminanceIntensity?: number;
  speed?: number;
}
/**
 * Dithers the output where its format rounds (8 and 10-bit), hiding banding in
 * smooth gradients. Leave off for an image meant for further editing: export
 * the float image instead.
 */
export interface DitherComponentOptions {
  /**
   * Vary the pattern every frame so it averages out on screen. Off for a static
   * one.
   */
  temporal?: boolean;
}
export interface PostProcessingComponentOptions {
  ssao?: SSAOComponentOptions;
  dof?: DoFComponentOptions;
  bloom?: BloomComponentOptions;
  fog?: FogComponentOptions;
  vignette?: VignetteComponentOptions;
  lut?: LutComponentOptions;
  colorCorrection?: ColorCorrectionComponentOptions;
  fxaa?: FXAAComponentOptions;
  smaa?: SMAAComponentOptions;
  taa?: TAAComponentOptions;
  motionBlur?: MotionBlurComponentOptions;
  msaa?: MSAAComponentOptions;
  filmGrain?: FilmGrainComponentOptions;
  dither?: DitherComponentOptions;
  lensFlare?: LensFlareComponentOptions;
  /**
   * Diaphragm blades. Under three the aperture is round.
   *
   * On the parent rather than on one effect because more than one images it:
   * {@link DoFComponentOptions} draws its bokeh as the opening itself, and
   * {@link LensFlareComponentOptions} draws its starburst as that opening's
   * diffraction pattern — one lens, so one description.
   *
   * The bokeh's shape holds at every defocus amount, as a real aperture's does:
   * a six-bladed diaphragm is hexagonal whether the disc is three pixels or
   * three hundred. What makes a small bokeh look round is that a three-pixel
   * hexagon cannot be resolved, which is a sampling limit rather than the shape
   * changing.
   */
  blades?: number;
  /** Diaphragm rotation in radians. */
  bladeRotation?: number;
  /**
   * Rounds the blades off, 0 straight to 1 circular.
   *
   * Rounds the starburst away with them: a curved blade has no straight edge to
   * diffract a spike off, so a fully circular diaphragm produces none.
   */
  bladeCurvature?: number;
  /**
   * Grading exposure in stops, applied after every effect and before the tone
   * map — positive brightens.
   *
   * Distinct from {@link CameraComponentOptions}' exposure, which is the
   * sensor's: this brightens the bloom and flare already in the image, where
   * opening the camera up produces more of them.
   */
  exposure?: number;
  /**
   * Tone map operator, or null to leave the image linear and un-mapped: values
   * above 1 are kept, in `rgba16float`, until the canvas clips them.
   */
  toneMap?:
    | "aces"
    | "acesHill"
    | "agx"
    | "agxGolden"
    | "agxNeedle"
    | "agxPunchy"
    | "filmic"
    | "hejl"
    | "lottes"
    | "neutral"
    | "reinhard"
    | "reinhard2"
    | "reinhardJodie"
    | "uchimura"
    | "uncharted2"
    | "unreal"
    | null;
  opacity?: number;
}
/**
 * Pre-baked image-based lighting data (e.g. from a glTF
 * `EXT_lights_image_based` light) that bypasses the reflection-probe system's
 * compute-shader bake pipeline entirely: the specular mips and SH coefficients
 * are uploaded as-is.
 */
export interface ReflectionProbePrebakedData {
  /**
   * `[mip][face]` image sources for the specular cubemap, mip 0 first. Face
   * order matches WebGPU cube array layers (+X, -X, +Y, -Y, +Z, -Z). The mip
   * count becomes the probe's `roughnessLevels` — no resampling to a fixed
   * chain is needed.
   */
  specularImages: ExternalImageSource[][];
  /** Mip 0 face size in pixels. */
  specularImageSize: number;
  /** 9 L2 spherical harmonics coefficients, each `[r, g, b]`. */
  irradianceCoefficients: number[][];
  /** Seeds the probe entity's transform rotation on load. */
  rotation?: Quat;
  /** Multiplier applied to the probe's indirect diffuse + specular output. */
  intensity?: number;
}
export interface ReflectionProbeComponentOptions {
  /** Set to force a rebake of the probe on the next update. */
  dirty?: boolean;
  /** Pre-baked IBL data; when set, bypasses the compute-shader bake pipeline. */
  data?: ReflectionProbePrebakedData;
}
export interface SkinComponentOptions {
  /** Joint entities, in the order `inverseBindMatrices` is indexed by. */
  joints?: Entity[];
  /**
   * One per joint, from glTF's accessor of the same name. glTF's `skeleton` has
   * no counterpart here: it names a pivot node and, per spec, is not needed to
   * compute skinning transforms.
   */
  inverseBindMatrices?: Mat4[];
  /** One per joint, written by the skin system each update. */
  jointMatrices?: Mat4[];
  /** Last update's `jointMatrices`, added by the skin system for motion vectors. */
  _previousJointMatrices?: Mat4[];
  /** Cleared once the first `jointMatrices` have been copied into the previous. */
  _hasPreviousJointMatrices?: boolean;
  /** `jointMatrices` padded to the shader's fixed array length, by a renderer. */
  _paddedJointMatrices?: Mat4[];
  /** `_previousJointMatrices` padded the same way. */
  _paddedPreviousJointMatrices?: Mat4[];
}
export interface SkyboxComponentOptions {
  sunPosition?: Vec3;
  envMap?: GpuTexture;
  /**
   * Background blur amount, 0 (sharp) to 1 (fully blurred). Sampled from a
   * paired reflectionProbe entity's prefiltered specular cubemap; ignored with
   * a warning if no reflectionProbe is present.
   */
  backgroundBlur?: number;
  /**
   * What calibrates the environment into the luminance (cd/m²) the rest of the
   * lighting is in. Independent of the camera's exposure, which is applied to
   * the result. What it _means_ depends on whether the source's own scale is
   * knowable, and the two cases genuinely differ.
   *
   * For the analytic sky it is **lux**: the irradiance at the reference
   * configuration — sun at zenith, default turbidity — which is measurable
   * because the sky is generated here. The model scales down from there as the
   * sun drops, so a sunset stays a sunset.
   *
   * For an `envMap` it is a **plain multiplier**: a scale applied so that the
   * result comes out in lux, with the lux yours to arrange. A `.hdr` carries no
   * absolute scale, so no number here can claim one — expect to retune it per
   * file. The default suits a map of roughly a third mean radiance, typical of
   * the format.
   *
   * Either way it excludes the sun: the sun disc is far beyond what a half
   * float environment can hold, and belongs to a directional light.
   */
  intensity?: number;
  /**
   * `intensity` resolved against the source's own reference. Added by the
   * skybox system.
   */
  _luminanceScale?: number;
  turbidity?: number;
  rayleigh?: number;
  mieCoefficient?: number;
  mieDirectionalG?: number;
  // Runtime, added by the skybox system.
  dirty?: boolean;
  _skyTexture?: GpuTexture;
  /** A sky bake this frame has not run yet; the reflection probe follows it. */
  _skyTextureChanged?: boolean;
}
export interface SpotLightComponentOptions extends LightShadowInternals {
  color?: Color;
  /**
   * Luminous power in lumens; the light system converts it to the axial
   * luminous intensity the shader integrates, by `focusedSpot`.
   *
   * `KHR_lights_punctual` measures spot lights in candela instead; the glTF
   * loader converts.
   */
  intensity?: number;
  /** Outer cone half-angle in radians, past which the light contributes nothing. */
  outerConeAngle?: number;
  /** Cone half-angle in radians within which the light is at full intensity. */
  innerConeAngle?: number;
  /**
   * Concentrate the luminous power into the cone (Φ =
   * 2π(1−cos`outerConeAngle`)I) rather than spreading it over a hemisphere (Φ =
   * πI), so narrowing the beam brightens it the way a real fixture does. Off by
   * default, which decouples brightness from the cone angle.
   */
  focusedSpot?: boolean;
  /**
   * Distance at which the light stops contributing, in meters. Infinite by
   * default, matching glTF — the cutoff bounds the light's shadow map and
   * culling work, it is not what makes it fall off.
   */
  range?: number;
  /** 1/`range`², or 0 when infinite. Added by the light system. */
  _invSqrFalloff?: number;
  /** Shadow-map rasterizer constant depth bias. */
  depthBias?: number;
  /**
   * Shadow-map rasterizer slope-scaled depth bias, the effective term on a
   * float depth map (raise to remove acne).
   */
  depthBiasSlopeScale?: number;
  /**
   * Upper bound on the applied depth bias to limit peter-panning (0 disables
   * the clamp).
   */
  depthBiasClamp?: number;
  /** Soft-shadow (PCSS) light radius in world units: larger widens the penumbra. */
  bulbRadius?: number;
  castShadows?: boolean;
  shadowMapSize?: number;
}
export interface TransformComponentOptions {
  position?: Vec3;
  rotation?: Quat;
  scale?: Vec3;
  // Runtime, added by the transform system.
  parent?: TransformComponentOptions | undefined;
  entity?: Entity;
  depth?: number;
  worldBounds?: AABB;
  worldPosition?: Vec3;
  modelMatrix?: Mat4;
  dirty?: boolean;
  aabbDirty?: boolean;
}
export interface VertexHelperComponentOptions {
  color?: Color;
  size?: number;
  attribute?: string;
}

// Cached, system-owned resources referenced back from entities.
/** Transform state cached per entity by the transform system. */
export interface TransformCache {
  transform: TransformComponentOptions;
  modelMatrix: Mat4;
  /** Last frame's `modelMatrix`, for reprojecting between frames. */
  previousModelMatrix: Mat4;
  /** Cleared once the first `modelMatrix` has been copied into the previous. */
  hasPreviousModelMatrix: boolean;
  localModelMatrix: Mat4;
  worldPosition: Vec3;
  /** World bounds of the entity's own geometry, without its descendants'. */
  geometryWorldBounds: AABB;
}
// Draw-relevant fields (count/instanceCount/indices) are declared as always
// present: they feed pex-gpu draw commands directly and may legitimately be
// undefined at runtime (inferred by pex-gpu), which exactOptionalPropertyTypes
// would otherwise reject when spread into a RenderCommand.
/** Geometry GPU resources cached per entity by the geometry system. */
export interface GeometryCache {
  geometry: GeometryComponentOptions | null;
  /**
   * Vertex attributes by WGSL input name. Always descriptors: a bare buffer,
   * which pex-gpu also accepts, is normalised into one on the way in.
   */
  attributes: Record<string, VertexAttribute>;
  /** Index buffer, carrying the byte offset the draw starts at. */
  indices: GpuBuffer & { offset?: number | undefined };
  count: number;
  instanceCount: number;
  topology?: GPUPrimitiveTopology | undefined;
  customAttributes?: string[];
}

// Shaders (pipeline WGSL generators)
/**
 * WGSL injected at fixed points of a pipeline shader, plus the declarations
 * that cannot be written as free text: a vertex attribute needs an `@location`
 * inside the generated `VertexInput`, an inter-stage variable a member of the
 * shared `VertexOutput`, and a uniform a `@group`/`@binding` the generator
 * alone can allocate without colliding.
 *
 * Vertex hooks read the geometry through `attributes.<name>` (`normal`,
 * `tangent`, `texCoord0`, `texCoord1`, `vertexColor`, `offset`, `scale`,
 * `rotation`, `color`), which holds a value with no effect when the geometry
 * has no such attribute. Every define is a `bool` override, so a hook can
 * branch on `USE_INSTANCED_OFFSET` and the like in any variant.
 */
export interface ShaderHooks {
  /**
   * Extra vertex attributes, name to WGSL type. Located after the pass' own
   * attributes and read as `input.<name>`; the value comes from
   * `geometry.attributes.<name>`, which pex-gpu resolves by that name.
   */
  attributes?: Record<string, string>;
  /**
   * Extra inter-stage variables, name to WGSL type. Written as `output.<name>`
   * in a vertex hook and read as `input.<name>` in a fragment one. They count
   * against `maxInterStageShaderVariables` alongside the pass' own.
   */
  interStage?: Record<string, string>;
  /**
   * Extra bindings in the material bind group, name to WGSL type. A `texture_*`
   * type becomes a texture plus its sampler, named `<name>` and
   * `<name>Sampler`; everything else becomes a field of the `uHooks` uniform
   * block, read as `uHooks.<name>`.
   */
  bindings?: Record<string, string>;
  vertDeclarationsEnd?: string;
  vertBeforeTransform?: string;
  vertEnd?: string;
  fragDeclarationsEnd?: string;
  fragBeforeTextures?: string;
  fragBeforeLighting?: string;
  fragAfterLighting?: string;
  fragEnd?: string;
}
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
/**
 * Which optional MRT fragment outputs a pipeline shader should emit, beyond
 * color.
 *
 * Only presence is read. The render pipeline passes the pass's attachment
 * handles as the values rather than booleans, so nothing may depend on the
 * value's type.
 */
export interface FragmentOutputs {
  normal?: unknown;
  emissive?: unknown;
  /** Screen-space motion vectors, for temporal reprojection and motion blur. */
  velocity?: unknown;
  /** Per-pixel mask marking surfaces a temporal filter should not trust. */
  responsive?: unknown;
  /** Outputs added from outside the engine, which key their own variants. */
  [name: string]: unknown;
}
/** Options accepted by the pipeline WGSL generators in src/shaders. */
export interface PipelineShaderOptions {
  hooks?: ShaderHooks | undefined;
  /** Optional MRT fragment outputs (normal, emissive, velocity) to emit. */
  outputs?: FragmentOutputs | undefined;
  /** Size of the skinning joint matrix array. */
  maxJoints?: number | undefined;
  /** Per-texture texture coordinate set index (0 or 1), e.g. { baseColor: 1 }. */
  texCoords?: Record<string, number> | undefined;
  /**
   * Distinct shadow map sizes in use, each one array texture binding. The only
   * thing about a scene's lights the generated WGSL depends on — how many
   * lights of which type it holds is uniform data (see shaders/light.ts).
   */
  shadow2DBuckets?: number | undefined;
  shadowCubeBuckets?: number | undefined;
  /**
   * WGSL expression written over the shaded colour instead of it, for
   * inspecting one term of the surface: a `PBRData` member (`"data.roughness"`)
   * or anything else in scope at the end of the fragment stage
   * (`"input.normalView"`). Standard renderer only.
   */
  debugRender?: string | undefined;
}
/** Signature of a pipeline WGSL generator. */
export type PipelineShaderBuilder = (
  defines?: Set<string>,
  options?: PipelineShaderOptions,
) => string;

// System
export interface SystemOptions {
  ctx: GpuContext;
  frameGraph: FrameGraph<RenderEngineStages>;
}
/**
 * Per-frame values the caller threads to systems that need them. Open because
 * the render engine passes itself, so a system reads whichever fields it
 * knows.
 */
export interface SystemUpdateOptions {
  deltaTime?: number;
  frameIndex?: number;
  [key: string]: unknown;
}
export type SystemUpdate = (
  entities: Entity[],
  options?: SystemUpdateOptions,
) => void;
export type SystemDispose = (entities?: Entity[]) => void;
/**
 * Start fetching what `entities` need and have not loaded yet. Safe to call
 * every frame: nothing is fetched twice. Settles once loaded; `undefined` when
 * nothing is pending.
 */
export type SystemLoad = (entities: Entity[]) => Promise<unknown> | undefined;
export interface System {
  type: string;
  /** Per-entity derived state; the shape is the system's own. */
  cache?: Record<EntityId, unknown>;
  debug?: boolean;
  update: SystemUpdate;
  dispose?: SystemDispose;
  load?: SystemLoad;
}
export interface RenderEngineOptions {
  width?: number;
  height?: number;
  renderers?: RendererSystem[];
  /** Overrides the engine's accumulated time for this render call. */
  time?: number;
}
/** Resolves to each camera's output textures, keyed by name. */
export type RenderEngineRender = (
  entities: Entity[],
  cameraEntities: Entity | Entity[],
  options?: RenderEngineOptions,
) => Record<string, GpuTexture>[];
export type RenderEngineDebug = (enable: boolean) => void;
// `debug` is a method here, not the `System` flag of the same name.
export interface RenderEngine extends Omit<System, "debug" | "load"> {
  render: RenderEngineRender;
  load: SystemLoad;
  debug: RenderEngineDebug;
  systems: System[];
  renderers: RendererSystem[];
}
export type RendererSystemRender = (
  renderView: RenderView,
  entities: Entity | Entity[],
  options?: RendererPassOptions,
) => void;
/**
 * What the render pipeline hands a renderer for one pass of one view.
 *
 * Passed down to the pipeline hooks (`getDefines`, `getShaderOptions`,
 * `getVariantKey`, `getPipelineOptions`) rather than stashed on the renderer: a
 * renderer draws several passes per frame and several views per frame, and a
 * field left over from the previous one is a pipeline variant compiled against
 * the wrong pass.
 */
export interface RendererPassOptions {
  /**
   * Frame the draw belongs to. Keys the per-entity hook uniform cache, so every
   * pass of one frame displaces a vertex identically.
   */
  frameIndex?: number | undefined;
  /** Colour attachments this pass writes; shaders number `@location` from it. */
  outputs?: FragmentOutputs | undefined;
  /**
   * The attachment is multisampled, so a cutout can resolve as coverage rather
   * than a discard. Distinct from `msaa`.
   */
  multisampled?: boolean | undefined;
  /** The scene is tone mapped for a reversible resolve. */
  msaa?: boolean | undefined;
  /**
   * Resolved frame images, keyed by the register names the renderer asked for
   * through `inputs`. Missing entries mean nothing published that name.
   */
  textures?: Record<string, GpuTexture | GpuTextureView> | undefined;
  /** Image-based lighting for this view, picked by the pipeline. */
  reflectionProbe?: ReflectionProbeCache | undefined;
  /** Depth-only pass into this light's shadow map. */
  shadowMappingLight?: ShadowCastingLightComponentOptions | undefined;
  /** The shadow that pass fills in, so the draw knows the map it is writing. */
  lightShadow?: LightShadow | undefined;
  /**
   * Which of a light's {@link LightShadow}s this view shades with — the camera's
   * layer, or `""`. Scoped rather than implied, because a light without a
   * `layer` has one shadow per layer.
   */
  shadowScope?: string | undefined;
  transparent?: boolean | undefined;
  transmitted?: boolean | undefined;
  cullMode?: GPUCullMode | undefined;
}
export type RendererSystemStage = (
  renderView: RenderView,
  entities: Entity[],
  options: RendererPassOptions,
) => void;
/** Draw stages the render pipeline dispatches by name to every renderer. */
export type RendererStage =
  | "renderShadow"
  | "renderPrePass"
  | "renderOpaque"
  | "renderTransparent"
  | "renderBackground";
// Renderer systems accrete per-frame internal state (locations, light data,
// pipeline caches) declared by their own interfaces, and implement any of the
// stages.
export interface RendererSystem extends Partial<
  Record<RendererStage, RendererSystemStage>
> {
  type: string;
  debug?: boolean;
  /** Frame images read by the renderer, by register name. */
  inputs?(options?: RendererPassOptions): string[];
  update?: SystemUpdate;
  dispose?: SystemDispose;
  load?: SystemLoad;
  [key: string]: unknown;
}

/** One mesh pass' inputs, as the pipeline hands them to `drawMeshes`. */
export interface DrawMeshesOptions {
  renderers: RendererSystem[];
  renderView: RenderView;
  entitiesInView: Entity[];
  /** The pass' extra fragment outputs, beyond colour. */
  outputs?: FragmentOutputs | undefined;
  msaa?: boolean | undefined;
  shadowMappingLight?: ShadowCastingLightComponentOptions | undefined;
  lightShadow?: LightShadow | undefined;
  shadowScope?: string | undefined;
  transparent?: boolean | undefined;
  transmitted?: boolean | undefined;
  cullMode?: GPUCullMode | undefined;
  textures?: Record<string, GpuTexture | GpuTextureView> | undefined;
  prePass?: boolean | undefined;
  reflectionProbe?: ReflectionProbeCache | undefined;
}
/** Per-frame values the render engine threads into one camera's pipeline pass. */
export interface RenderPipelineUpdateOptions {
  time?: number | undefined;
  frameIndex?: number | undefined;
  renderers?: RendererSystem[] | undefined;
  renderView?: CameraRenderView | undefined;
}
// render-pipeline.ts's own state and top-level orchestration methods.
export interface RenderPipelineCore {
  type: string;
  time: number;
  /** Frames rendered, from the engine. Indexes every per-frame sequence. */
  frameIndex: number;
  debug: boolean;
  debugRender: string;
  reversibleToneMap: boolean;
  /** Draw depth (+ normal) before shading. See render-pipeline.ts. */
  depthPrePass: boolean;
  transmissionLayers: number;
  /** Set when the canvas is configured `alphaMode: "premultiplied"`. */
  premultipliedAlpha: boolean;
  samplers: Samplers;
  blitPipeline: RenderPipeline;
  blitPremultipliedPipeline: RenderPipeline;
  /** Resolve the depth buffer under MSAA so effects can sample it. */
  depthResolve: boolean;
  /** Main pass attachments every view gets. `"color"` and `"depth"` always. */
  colorAttachments: Set<string>;
  colorFormat: GPUTextureFormat;
  depthFormat: GPUTextureFormat;
  /** Per-attachment format overrides, for attachments not holding colour. */
  colorAttachmentFormats: Record<string, GPUTextureFormat>;

  drawMeshes(options: DrawMeshesOptions): void;
  update(
    entities: Entity[],
    options?: RenderPipelineUpdateOptions,
  ): Record<string, ResourceHandle>;
  load: SystemLoad;
  dispose(entities: Entity[]): void;
}
// Members shadow-mapping.ts mixes into render-pipeline-system.
export interface ShadowMappingMethods {
  checkLight(
    light: ShadowCastingLightComponentOptions,
    lightEntity: Entity,
  ): true | undefined;
  getLightVolumeTest(
    lightEntity: Entity,
    light: ShadowCastingLightComponentOptions,
  ): (worldBounds: AABB) => boolean;
  getLightShadow(
    light: ShadowCastingLightComponentOptions,
    scope: string,
  ): LightShadow;
  computeLightProperties(
    lightEntity: Entity,
    light: ShadowCastingLightComponentOptions,
    participants: Entity[],
    shadow: LightShadow,
  ): void;
  computePointLightProperties(
    lightEntity: Entity,
    light: PointLightComponentOptions,
    participants: Entity[],
    shadow: LightShadow,
  ): void;
  createShadowMapBucket(
    size: number,
    count: number,
    cubemap: boolean,
    scope: string,
  ): ResourceHandle;
  declareShadowMaps(
    entities: Entity[],
    renderers: RendererSystem[],
    layer: string | undefined,
  ): { shadowMaps: ResourceHandle[] };
  renderShadowMap(
    kind: LightKind,
    lightEntity: Entity,
    entities: Entity[],
    renderers: RendererSystem[],
    scope: string,
    shadowMap: ResourceHandle,
    shadow: LightShadow,
  ): void;
}
/**
 * The pipeline's samplers, bound by its own passes and handed to every
 * post-processing sub-pass.
 */
export interface Samplers {
  /** Filtered, clamped: color reads, the blit, and the SMAA lookups. */
  linear: GPUSampler;
  /** Unfiltered, clamped: depth and motion vector reads. */
  nearest: GPUSampler;
  /** Filtered, repeating: the tiled SSAO noise textures. */
  linearRepeat: GPUSampler;
}
// Members post-processing.ts mixes into render-pipeline-system.
// Members render-view-passes.ts mixes into render-pipeline-system.
export interface RenderViewPassMethods {
  fullscreen: ReturnType<typeof createFullscreenGeometry>;
  passPipelines: Map<string, RenderPipeline | ComputePipeline>;
  drawFullscreen(command: RenderCommand): void;
  getPassPipeline(
    key: string,
    variant: PassPipelineVariant,
  ): RenderPipeline | ComputePipeline;
  /** {@link RenderViewContext.addRenderPass}, for the view in `scope`. */
  addRenderPass(
    scope: PassScope,
    options: RenderPassOptions,
  ): (ResourceHandle | TextureViewHandle)[];
  /** {@link RenderViewContext.addComputePass}, for the view in `scope`. */
  addComputePass(
    scope: PassScope,
    options: ComputePassOptions,
  ): (ResourceHandle | TextureViewHandle)[];
}
export interface PostProcessingMethods {
  /** `null` marks an effect whose module failed to load, so it is not retried. */
  postProcessingEffects: Map<string, PostProcessingEffect | null>;
  postProcessingLoading: Map<string, Promise<void>>;
  loadPostProcessingEffect(entry: {
    name: string;
    load: () => Promise<{ default: PostProcessingEffect }>;
  }): Promise<void> | undefined;
  /**
   * Append the pending loads of the effects enabled on `cameraEntity`, and of
   * their assets, to `pending`, or to a new array on the first one. `undefined`
   * when nothing is pending.
   */
  loadPostProcessing(
    cameraEntity: Entity,
    pending?: Promise<unknown>[],
  ): Promise<unknown>[] | undefined;
  enabledPostProcessingEffects(
    cameraEntity: Entity,
  ): Generator<PostProcessingEffect>;
  postProcessingColorAttachments(cameraEntity: Entity): string[];
  postProcessingEffectsByStage(
    cameraEntity: Entity,
  ): Map<string, PostProcessingEffect[]>;
  renderPostProcessing(
    stage: string,
    context: RenderViewContext,
    effects: PostProcessingEffect[] | undefined,
  ): void;
}

// Stages
/** What every stage callback receives. */
export interface FrameContext {
  ctx: GpuContext;
  frameGraph: FrameGraph<RenderEngineStages>;
  time: number;
  /** Frames rendered. Indexes temporal sequences and detects a gap. */
  frameIndex: number;
  samplers: Samplers;
}
/** Context of the `bakes` stage, entered once per frame before any view. */
export interface BakesContext extends FrameContext {
  /** Set when a callback declares a bake, so the frame flushes it. */
  declared: boolean;
}
/**
 * Context of the `colorAttachments` stage: what the main pass should produce
 * for one view, before any of it has been allocated.
 *
 * A module joins the frame at an injection point, but the attachments it wants
 * to read have to exist before the pass that writes them is declared — earlier
 * than any stage that hands over {@link RenderTextures}. Adding a name here is
 * how anything outside the pipeline asks for one.
 *
 * Union only: there is no way to withdraw a name another module asked for.
 * Each name is an attachment on the main pass, so the set changing relayouts it
 * and recompiles every material pipeline — a requirement that flickers frame to
 * frame is far more expensive than one that is simply always on.
 */
export interface ColorAttachmentsContext extends FrameContext {
  renderView: CameraRenderView;
  /** Add a name to request it. `"color"` and `"depth"` are always present. */
  colorAttachments: Set<string>;
}
/** Context of every per-view stage after `colorAttachments`, and of each built-in effect. */
export interface RenderViewContext extends FrameContext {
  renderView: CameraRenderView;
  /**
   * The frame's images: `"color"`, the main pass attachments (`"depth"`,
   * `"normal"`, `"emissive"`) and whatever passes published so far.
   */
  textures: RenderTextures;
  /**
   * Declare one fullscreen triangle pass. Returns each color attachment as
   * written, allocated ones as their handle; only `publish` puts it in the
   * register.
   */
  addRenderPass: (
    options: RenderPassOptions,
  ) => (ResourceHandle | TextureViewHandle)[];
  /**
   * Declare one dispatch. Returns each storage texture as written, in the form
   * readers sample: an allocated `-srgb` one as its `-srgb` view.
   */
  addComputePass: (
    options: ComputePassOptions,
  ) => (ResourceHandle | TextureViewHandle)[];
}
/** Each render pipeline stage, with the context its callbacks receive. */
export type RenderPipelineStages = {
  [K in (typeof RENDER_PIPELINE_STAGES)[number]]: K extends "colorAttachments"
    ? ColorAttachmentsContext
    : RenderViewContext;
};
/** Each render engine stage, with the context its callbacks receive. */
export type RenderEngineStages = RenderPipelineStages & {
  bakes: BakesContext;
};

// Members culling.ts mixes into render-pipeline-system.
export interface CullingMethods {
  cullEntities(entities: Entity[], camera: CameraComponentOptions): Entity[];
}
// Members sorting.ts mixes into render-pipeline-system.
export interface SortingMethods {
  sortEntities(entities: Entity[], camera: CameraComponentOptions): Entity[];
}
/** Transmissive entities sharing one grab, and the transparents over them. */
export interface TransmissionLayer {
  transmitted: Entity[];
  /** In front of `transmitted`, so the next layer's grab holds them. */
  transparents: Entity[];
}

/**
 * The render-pipeline-system object built in
 * systems/render-pipeline/render-pipeline.ts by spreading RenderViewPassMethods,
 * ShadowMappingMethods, PostProcessingMethods, CullingMethods and
 * SortingMethods into one literal
 * alongside RenderPipelineCore. Declared once here rather than in any single
 * one of those files because each calls back into members another one
 * contributes (a shadow pass calls `drawMeshes`, post-processing reads `time`):
 * a contributor types its return as its own slice (e.g.
 * `ShadowMappingMethods`) intersected with `ThisType<RenderPipelineSystem>`, so
 * `this` resolves across all of them instead of being typed from that one
 * file's own object literal alone.
 */
export type RenderPipelineSystem = RenderPipelineCore &
  RenderViewPassMethods &
  ShadowMappingMethods &
  PostProcessingMethods &
  CullingMethods &
  SortingMethods;

// World
export interface WorldOptions {
  entities?: Entity[];
  systems?: System[];
}
export type WorldAdd = (entity: Entity) => Entity;
export type WorldAddSystem = (system: System) => System;
export type WorldUpdate = (deltaTime?: number) => void;
/** Omitted entities dispose the whole world. */
export type WorldDispose = (entities?: Entity | Entity[]) => void;
export interface World {
  entities: Entity[];
  systems: System[];
  add: WorldAdd;
  addSystem: WorldAddSystem;
  update: WorldUpdate;
  dispose: WorldDispose;
}

/** [x, y, width, height] region of a target. */
export type Viewport = [number, number, number, number];
/**
 * A camera and the region of a target it renders into. `cameraEntity` is
 * missing on a view built from a light's matrices, as shadow passes are.
 */
export interface RenderView {
  camera: CameraComponentOptions;
  cameraEntity?: Entity;
  viewport: Viewport;
}
/** A view rendered from a camera entity. */
export interface CameraRenderView extends RenderView {
  cameraEntity: Entity;
}

export type { GpuContext, GpuTexture, GpuBuffer };
