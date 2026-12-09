import type { GpuContext, GpuTexture, GpuTextureView } from "pex-gpu";
import type { AreaLightComponentOptions } from "./components/area-light.js";
import type { DirectionalLightComponentOptions } from "./components/directional-light.js";
import type { SpotLightComponentOptions } from "./components/spot-light.js";
import type { PointLightComponentOptions } from "./components/point-light.js";
import type { AmbientLightComponentOptions } from "./components/ambient-light.js";
import type { FrameGraph } from "./frame-graph/frame-graph.js";
import type { RenderEngineStages } from "./render-engine.js";
import type { Entity, EntityId } from "./entity.js";
import type { FragmentOutputs } from "./shaders/wgsl.js";
import type { ReflectionProbeCache } from "./systems/reflection-probe.js";
import type { LightShadow } from "./systems/render-pipeline/shadow-mapping.js";
import type {
  CameraComponent,
  CameraComponentOptions,
} from "./components/camera.js";

/** RGB or RGBA color, components in [0, 1]. */
export type Color = number[];

// Components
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

// System
export interface SystemOptions {
  ctx: GpuContext;
  frameGraph: FrameGraph<RenderEngineStages>;
}
/**
 * Per-frame values the caller threads to systems that need them. The render
 * engine passes itself.
 */
export interface SystemUpdateOptions {
  /** Seconds this update advances by. */
  deltaTime?: number;
  /** Seconds accumulated. */
  time?: number;
  frameIndex?: number;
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
  Record<
    RendererStage,
    (
      renderView: RenderView,
      entities: Entity[],
      options: RendererPassOptions,
    ) => void
  >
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
  camera: CameraComponent;
  cameraEntity: Entity;
}
