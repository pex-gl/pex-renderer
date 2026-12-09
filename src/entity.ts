import type { Uniforms } from "pex-gpu";
import type { AmbientLightComponent } from "./components/ambient-light.js";
import type { AnimationComponent } from "./components/animation.js";
import type { AreaLightComponent } from "./components/area-light.js";
import type { AxesHelperComponentOptions } from "./components/axes-helper.js";
import type { BoundingBoxHelperComponent } from "./components/bounding-box-helper.js";
import type { SkeletonHelperComponent } from "./components/skeleton-helper.js";
import type { CameraHelperComponent } from "./components/camera-helper.js";
import type { CameraComponent } from "./components/camera.js";
import type { ControlsComponentOptions } from "./components/controls.js";
import type { DirectionalLightComponent } from "./components/directional-light.js";
import type { GeometryComponentOptions } from "./components/geometry.js";
import type { GridHelperComponent } from "./components/grid-helper.js";
import type { LightHelperComponentOptions } from "./components/light-helper.js";
import type { MaterialComponent } from "./components/material.js";
import type { MorphComponent } from "./components/morph.js";
import type { PointLightComponent } from "./components/point-light.js";
import type { PostProcessingComponent } from "./components/post-processing.js";
import type { ReflectionProbeComponentOptions } from "./components/reflection-probe.js";
import type { SkinComponentOptions } from "./components/skin.js";
import type { SkyboxComponent } from "./components/skybox.js";
import type { SpotLightComponent } from "./components/spot-light.js";
import type { TransformComponent } from "./components/transform.js";
import type { VertexHelperComponent } from "./components/vertex-helper.js";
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
  ambientLight?: AmbientLightComponent;
  animation?: AnimationComponent;
  /**
   * Multiple named animations (e.g. from a glTF file); systems/animation.ts
   * plays these instead of `animation` when set.
   */
  animations?: AnimationComponent[];
  areaLight?: AreaLightComponent;
  axesHelper?: AxesHelperComponentOptions;
  boundingBoxHelper?: BoundingBoxHelperComponent;
  skeletonHelper?: SkeletonHelperComponent;
  cameraHelper?: CameraHelperComponent;
  camera?: CameraComponent;
  controls?: ControlsComponentOptions;
  directionalLight?: DirectionalLightComponent;
  geometry?: GeometryComponentOptions;
  gridHelper?: GridHelperComponent;
  lightHelper?: LightHelperComponentOptions;
  material?: MaterialComponent;
  morph?: MorphComponent;
  pointLight?: PointLightComponent;
  postProcessing?: PostProcessingComponent;
  reflectionProbe?: ReflectionProbeComponentOptions;
  skin?: SkinComponentOptions;
  skybox?: SkyboxComponent;
  spotLight?: SpotLightComponent;
  transform?: TransformComponent;
  vertexHelper?: VertexHelperComponent | VertexHelperComponent[];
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
