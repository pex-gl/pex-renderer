import type { Uniforms } from "pex-gpu";
import type { AmbientLightComponentOptions } from "./components/ambient-light.js";
import type { AnimationComponentOptions } from "./components/animation.js";
import type { AreaLightComponentOptions } from "./components/area-light.js";
import type { AxesHelperComponentOptions } from "./components/axes-helper.js";
import type { BoundingBoxHelperComponentOptions } from "./components/bounding-box-helper.js";
import type { SkeletonHelperComponentOptions } from "./components/skeleton-helper.js";
import type { CameraHelperComponentOptions } from "./components/camera-helper.js";
import type { CameraComponentOptions } from "./components/camera.js";
import type { ControlsComponentOptions } from "./components/controls.js";
import type { DirectionalLightComponentOptions } from "./components/directional-light.js";
import type { GeometryComponentOptions } from "./components/geometry.js";
import type { GridHelperComponentOptions } from "./components/grid-helper.js";
import type { LightHelperComponentOptions } from "./components/light-helper.js";
import type { MaterialComponentOptions } from "./components/material.js";
import type { MorphComponentOptions } from "./components/morph.js";
import type { PointLightComponentOptions } from "./components/point-light.js";
import type { PostProcessingComponentOptions } from "./components/post-processing.js";
import type { ReflectionProbeComponentOptions } from "./components/reflection-probe.js";
import type { SkinComponentOptions } from "./components/skin.js";
import type { SkyboxComponentOptions } from "./components/skybox.js";
import type { SpotLightComponentOptions } from "./components/spot-light.js";
import type { TransformComponentOptions } from "./components/transform.js";
import type { VertexHelperComponentOptions } from "./components/vertex-helper.js";
import type { TransformCache } from "./systems/transform.js";
import type { GeometryCache } from "./systems/geometry.js";
import type { Controls } from "./systems/controls.js";
import type { ReflectionProbeCache } from "./systems/reflection-probe.js";
import type { ShaderHooks } from "./shaders/wgsl.js";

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

let entityCount = 0;

export default <T extends object = object>(
  components: T = {} as T,
): Entity & T => {
  if (Array.isArray(components)) {
    throw new TypeError(
      "Arrays of components are deprecated. Use props object instead.",
    );
  }

  return { id: entityCount++, ...components };
};
