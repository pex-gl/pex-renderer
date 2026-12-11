import { flush } from "pex-gpu";

import createAnimationSystem from "./systems/animation.js";
import createSkinSystem from "./systems/skin.js";
import createGeometrySystem from "./systems/geometry.js";
import createMorphSystem from "./systems/morph.js";
import createControlsSystem from "./systems/controls.js";
import createTransformSystem from "./systems/transform.js";
import createLayerSystem from "./systems/layer.js";
import createSkyboxSystem from "./systems/skybox.js";
import createCameraSystem from "./systems/camera.js";
import createHelperSystem from "./systems/helper.js";
import createReflectionProbeSystem from "./systems/reflection-probe.js";
import createLightSystem from "./systems/light.js";
import createRenderPipelineSystem, {
  RENDER_PIPELINE_STAGES,
} from "./systems/render-pipeline/render-pipeline.js";
import createStandardRenderer from "./systems/renderer/standard.js";
import createLineRenderer from "./systems/renderer/line.js";
import createSkyboxRenderer from "./systems/renderer/skybox.js";

import { DEFAULT_DISPLAY } from "./systems/render-pipeline/display.js";
import { FrameGraph } from "./frame-graph/frame-graph.js";
import { getDefaultViewport, mapValues } from "./utils.js";
import type { GpuContext, GpuTexture } from "pex-gpu";
import type {
  CameraRenderView,
  RendererSystem,
  System,
  SystemLoad,
  SystemOptions,
  SystemDispose,
} from "./types.js";
import type { ResourceHandle } from "./frame-graph/types.js";
import type { Entity } from "./entity.js";
import type {
  RenderPipelineStages,
  RenderPipelineSystem,
} from "./systems/render-pipeline/render-pipeline.js";
import type { Display } from "./systems/render-pipeline/display.js";
import type { HelperSystem } from "./systems/helper.js";

export interface RenderEngineOptions {
  width?: number;
  height?: number;
  renderers?: RendererSystem[];
  /** Overrides the engine's accumulated time for this render call. */
  time?: number;
}

/**
 * The default bundle of systems and renderers, and the frame graph it renders
 * through.
 */
export interface RenderEngine {
  /** Toggles debug logging on every system, renderer and the frame graph. */
  debug: (enable: boolean) => void;
  debugMode: boolean;
  /** Seconds accumulated by `update()`. */
  time: number;
  /** Seconds the last `update()` advanced by. */
  deltaTime: number;
  /**
   * Frames ticked by `update()`. Drives the temporal antialiasing jitter and
   * the ambient occlusion noise index.
   */
  frameIndex: number;
  /** What the frame is produced for. Follows the canvas until `type` is set. */
  display: Display;
  /** @internal */
  _prevTime: number;
  /** Where stage callbacks, `afterPass` hooks and pass overrides register. */
  frameGraph: FrameGraph<RenderEngineStages>;
  systems: (System | HelperSystem | RenderPipelineSystem)[];
  renderers: RendererSystem[];
  /**
   * CPU-side scene update, records no GPU commands. `deltaTime` is in seconds,
   * measured when omitted.
   */
  update: (entities: Entity[], deltaTime?: number) => void;
  load: SystemLoad;
  /** Resolves to each camera's output textures, keyed by name. */
  render: (
    entities: Entity[],
    cameraEntities: Entity | Entity[],
    options?: RenderEngineOptions,
  ) => Record<string, GpuTexture>[];
  dispose: SystemDispose;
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

/** Each render engine stage, with the context its callbacks receive. */
export type RenderEngineStages = RenderPipelineStages & {
  bakes: BakesContext;
};

/**
 * Every stage a frame enters, in order: `bakes` once per frame, then
 * `RENDER_PIPELINE_STAGES` per view.
 */
export const RENDER_ENGINE_STAGES = [
  "bakes",
  ...RENDER_PIPELINE_STAGES,
] as const;

export default ({
  ctx,
  debug = false,
}: {
  ctx: GpuContext;
  debug?: boolean;
}): RenderEngine => {
  const frameGraph = new FrameGraph<RenderEngineStages>(ctx);

  const options: SystemOptions = { ctx, frameGraph };

  const animationSystem = createAnimationSystem();
  const skinSystem = createSkinSystem();
  const geometrySystem = createGeometrySystem(options);
  const morphSystem = createMorphSystem();
  const controlsSystem = createControlsSystem(options);
  const transformSystem = createTransformSystem();
  const layerSystem = createLayerSystem();
  const skyboxSystem = createSkyboxSystem(options);
  const cameraSystem = createCameraSystem(options);
  const helperSystem = createHelperSystem();

  const reflectionProbeSystem = createReflectionProbeSystem(options);
  const lightSystem = createLightSystem();
  const renderPipelineSystem = createRenderPipelineSystem(options);

  const standardRendererSystem = createStandardRenderer(options);
  const lineRendererSystem = createLineRenderer(options);
  const skyboxRendererSystem = createSkyboxRenderer(options);

  const renderEngine: RenderEngine = {
    debug(enabled: boolean) {
      for (let i = 0; i < this.systems.length; i++) {
        this.systems[i]!.debug = enabled;
      }
      for (let i = 0; i < this.renderers.length; i++) {
        this.renderers[i]!.debug = enabled;
      }
      frameGraph.debug = enabled;
      this.debugMode = enabled;
    },
    debugMode: false,
    time: 0,
    deltaTime: 0,
    // Advanced in update(), so the camera system indexes the frame the next
    // render draws. Not pex-gpu's counter: a caller's own loop has none.
    frameIndex: 0,
    display: { ...DEFAULT_DISPLAY },
    _prevTime: performance.now(),
    frameGraph,
    systems: [
      animationSystem,
      skinSystem,
      geometrySystem,
      morphSystem,
      controlsSystem,
      transformSystem,
      layerSystem,
      skyboxSystem,
      cameraSystem,
      helperSystem,

      reflectionProbeSystem,
      lightSystem,
      renderPipelineSystem,
    ],
    renderers: [
      standardRendererSystem,
      lineRendererSystem,
      skyboxRendererSystem,
    ],
    update(entities: Entity[], deltaTime?: number) {
      const now = performance.now();
      this.deltaTime = deltaTime || (now - this._prevTime) / 1000;
      this._prevTime = now;
      this.time += this.deltaTime;
      this.frameIndex++;

      animationSystem.update(entities, this);
      skinSystem.update(entities);
      geometrySystem.update(entities);
      morphSystem.update(entities);
      controlsSystem.update(entities, this);
      transformSystem.update(entities);
      layerSystem.update(entities);
      skyboxSystem.update(entities);
      reflectionProbeSystem.update(entities);
      cameraSystem.update(entities, this);

      for (let i = 0; i < this.renderers.length; i++) {
        this.renderers[i]!.update?.(entities, this);
      }

      void this.load(entities);
    },
    /**
     * Start loading what `entities` need: post-processing effects and their
     * assets, area light data. `update()` already starts it; call it again to
     * wait. Await outside the frame: a pending load yields past a present.
     * Settles once every load has, failed ones included; `undefined` when
     * nothing is pending.
     */
    load(entities: Entity[]) {
      let pending: Promise<unknown>[] | undefined;
      for (let i = 0; i < this.systems.length; i++) {
        const loading = this.systems[i]!.load?.(entities);
        if (!loading) continue;
        pending ??= [];
        pending.push(loading);
      }
      for (let i = 0; i < this.renderers.length; i++) {
        const loading = this.renderers[i]!.load?.(entities);
        if (!loading) continue;
        pending ??= [];
        pending.push(loading);
      }
      return pending && Promise.allSettled(pending);
    },
    /**
     * Declare, compile and execute one frame.
     *
     * Call it from a `gpu.frame` callback: this and everything drawn after it
     * in that frame — GUI included — share a command buffer.
     *
     * All cameras share one graph, so a target finished by the first camera can
     * back a different one for the second: peak memory tracks the heaviest
     * camera rather than their sum.
     */
    render(
      entities: Entity[],
      cameraEntities: Entity | Entity[],
      options: RenderEngineOptions = {},
    ) {
      const cameras = Array.isArray(cameraEntities)
        ? cameraEntities
        : [cameraEntities];

      let targetHandlesPerCamera: Record<string, ResourceHandle>[] = [];

      frameGraph.render(() => {
        targetHandlesPerCamera = [];

        // View-independent: one sky and one probe bake feed every camera.
        const skyBaked = skyboxSystem.declareSkybox(entities);
        const probesBaked =
          reflectionProbeSystem.declareReflectionProbes(entities);

        // External bakes join here and set `declared`.
        const bakes: BakesContext = {
          ctx,
          frameGraph,
          time: options.time ?? this.time,
          frameIndex: this.frameIndex,
          samplers: renderPipelineSystem.samplers,
          declared: skyBaked || probesBaked,
        };
        frameGraph.stage("bakes", bakes);

        // Bakes clear needsBake when encoded: submit them on their own so a
        // failing scene pass can't discard them.
        if (bakes.declared) {
          frameGraph.addPass({
            name: "flushBakes",
            type: "raw",
            neverCull: true,
            execute: ({ ctx }) => flush(ctx),
          });
        }

        for (const cameraEntity of cameras) {
          const camera = cameraEntity.camera!;

          const viewport = camera.viewport || getDefaultViewport(ctx);
          const renderView: CameraRenderView = {
            camera,
            cameraEntity,
            viewport,
          };

          const entitiesForCamera = cameraEntity._layer
            ? entities.filter(
                (entity) =>
                  !entity._layer || entity._layer == cameraEntity._layer,
              )
            : entities;

          // Update camera dependent systems
          const updateOptions = {
            time: options.time ?? this.time,
            frameIndex: this.frameIndex,
            renderers: options.renderers || this.renderers,
            renderView,
            display: this.display,
            renderEngine: this,
          };

          const { entities: helperEntities } = helperSystem.update(
            entitiesForCamera,
            updateOptions,
          );

          lightSystem.update(entitiesForCamera);

          targetHandlesPerCamera.push(
            renderPipelineSystem.update(
              [...entitiesForCamera, ...helperEntities],
              updateOptions,
            ),
          );
        }
      });

      // Handles only become textures once the graph has allocated them.
      return targetHandlesPerCamera.map((handles) =>
        mapValues(
          handles,
          (handle) => frameGraph.resolve(handle) as GpuTexture,
        ),
      );
    },
    dispose(entities?: Entity[]) {
      for (let i = 0; i < this.systems.length; i++) {
        this.systems[i]!.dispose?.(entities);
      }
      for (let i = 0; i < this.renderers.length; i++) {
        this.renderers[i]!.dispose?.(entities);
      }

      frameGraph.dispose();
    },
  };
  renderEngine.debug(debug);
  return renderEngine;
};
