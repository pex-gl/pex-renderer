import { beginFrame, endFrame } from "pex-gpu";
import { getCommandsState, getFrameState } from "pex-gpu/internals";

import { NAMESPACE } from "../utils.js";
import {
  createGraphState,
  isTextureDescriptor,
  requirePhase,
  resetGraphState,
} from "./state.js";
import {
  addResource,
  createPassEntry,
  recordPassReads,
  recordPassWrites,
} from "./setup.js";
import { ResourcePool } from "./pool.js";
import { isTextureViewHandle } from "./types.js";
import compilePlan from "./compile.js";
import executePlan from "./execute.js";
import inspectGraph from "./inspect.js";
import { PassProfiler } from "./profile.js";

import type { GpuBuffer, GpuContext, GpuTexture } from "../types.js";
import type { GraphState } from "./state.js";
import type { PoolStats } from "./pool.js";
import type { GraphInspection } from "./inspect.js";
import type {
  BufferDescriptor,
  CompiledPlan,
  PassDeclaration,
  PassHook,
  PassOverride,
  PhysicalResource,
  ResourceHandle,
  StageCallback,
  TextureDescriptor,
  TextureViewHandle,
} from "./types.js";

const DECLARE_HINT = "Declare resources and passes inside frameGraph.setup().";

/**
 * A texture as one of its views sees it, with pex-gpu `getTextureView`'s
 * defaults: a base level or layer alone selects that one.
 */
const getViewDescriptor = (
  descriptor: TextureDescriptor,
  view: GPUTextureViewDescriptor,
): TextureDescriptor => {
  const level = view.baseMipLevel ?? 0;
  const mipLevelCount =
    view.mipLevelCount ??
    (view.baseMipLevel === undefined
      ? ResourcePool.resolveMipLevelCount(descriptor)
      : 1);
  const depth =
    view.arrayLayerCount ??
    (view.baseArrayLayer === undefined ? descriptor.depth : 1);

  const resolved: TextureDescriptor = {
    ...descriptor,
    width: Math.max(1, descriptor.width >> level),
    height: Math.max(1, descriptor.height >> level),
    mipLevelCount,
  };
  delete resolved.mipmap;
  if (view.format) resolved.format = view.format;
  if (depth !== undefined) resolved.depth = depth;
  return resolved;
};

const markExported = (state: GraphState, handle: ResourceHandle): void => {
  const resource = state.resources[handle.index];
  if (!resource) return;
  resource.exported = true;
  // Stands in for the reader the graph cannot see, so culling spares it.
  resource.refCount++;
};

/**
 * Retained-mode frame graph: passes and virtual resources are declared every
 * frame, compiled into an execution plan, then executed.
 *
 * Culls passes nobody reads, merges adjacent passes sharing attachments,
 * derives load/store ops and usage flags from lifetimes, and recycles textures
 * whose lifetimes don't overlap.
 *
 * Nothing is private: the phase guards, not visibility, protect the invariants.
 *
 * `Stages` maps each stage name to its callback context, supplied by whoever
 * enters the stages.
 */
export class FrameGraph<
  // Without a stage map, any name and context, as for `StageCallback`.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  Stages extends Record<string, unknown> = Record<string, any>,
> {
  ctx: GpuContext;
  /** Everything declared this frame, plus the phase the graph is in. */
  state: GraphState;
  pool: ResourcePool;
  overrides = new Map<string, PassOverride>();
  stages = new Map<string, Set<StageCallback>>();
  passHooks = new Map<string, Set<PassHook>>();
  /** Type-loose channel for passing handles between decoupled modules. */
  blackboard = new Map<string, unknown>();
  /** Messages already logged, so a pass that throws every frame logs once. */
  reportedErrors = new Set<string>();
  /** Last compiled plan; cleared when a new frame's setup starts. */
  plan: CompiledPlan | undefined;
  debug = false;
  /**
   * Measure each pass' GPU time with timestamp queries, into `profiler.latest`.
   * Needs the context created with `requiredFeatures: ["timestamp-query"]`.
   *
   * Off by default: it adds two query writes per pass and a readback, and the
   * results lag a frame or two behind.
   */
  profile = false;
  profiler: PassProfiler;
  /**
   * Give attachments that live and die inside one render pass no backing memory
   * (Chrome 146+, `TRANSIENT_ATTACHMENT`). Saves the bandwidth of writing them
   * out on tiled GPUs, where an MSAA attachment resolving into a single-sample
   * target is the case it exists for.
   *
   * Off by default: it is a very new flag, and in this pipeline the only
   * resources that ever qualify are the MSAA colour attachments — so a driver
   * that mishandles it fails exactly when MSAA is on and nowhere else.
   */
  transientAttachments = false;

  constructor(ctx: GpuContext) {
    this.ctx = ctx;
    this.state = createGraphState();
    this.pool = new ResourcePool(ctx);
    this.profiler = new PassProfiler(ctx);
  }

  // ─── Declaration ───────────────────────────────────────────────────────────

  /** Declare a texture the graph owns, allocates and recycles. */
  createTexture(descriptor: TextureDescriptor): ResourceHandle {
    const { state } = this;
    requirePhase(state, "declaring", "createTexture", DECLARE_HINT);

    const name = descriptor.label ?? `texture${state.resources.length}`;
    const handle = addResource(state, name, "texture", descriptor);

    if (descriptor.persistent) {
      if (state.persistentNames.has(name)) {
        throw new Error(
          `${NAMESPACE}: duplicate persistent resource "${name}". Persistent resources are looked up by label across frames, so two sharing one would hand back the same texture.`,
        );
      }
      state.persistentNames.add(name);

      const entry = state.resources[handle.index]!;
      entry.persistent = true;
      // A resource that outlives the frame is observable outside it, so the
      // export rules — survives culling, last write stored — all apply.
      entry.exported = true;
      entry.refCount++;
    }
    return handle;
  }

  createBuffer(descriptor: BufferDescriptor): ResourceHandle {
    const { state } = this;
    requirePhase(state, "declaring", "createBuffer", DECLARE_HINT);

    return addResource(
      state,
      descriptor.label ?? `buffer${state.resources.length}`,
      "buffer",
      descriptor,
    );
  }

  /**
   * View of part of a texture resource, for `uniforms` or an attachment: one
   * mip level, one array layer, another format. The descriptor is resolved as
   * pex-gpu's `getTextureView` resolves it, against the physical texture.
   */
  getTextureView(
    handle: ResourceHandle,
    descriptor: GPUTextureViewDescriptor = {},
  ): TextureViewHandle {
    requirePhase(this.state, "declaring", "getTextureView", DECLARE_HINT);

    return Object.freeze({
      __frameGraphTextureView: true as const,
      handle,
      descriptor: Object.freeze({ ...descriptor }),
    });
  }

  /**
   * Reference a resource the graph does not own (shadow maps, IBL, canvas).
   *
   * Importing one texture twice in a frame returns the first handle: a handle
   * identifies a resource, and two for one would hide the edges between them.
   */
  importTexture(texture: GpuTexture, label?: string): ResourceHandle {
    const { state } = this;
    requirePhase(state, "declaring", "importTexture", DECLARE_HINT);

    const existing = state.importedResources.get(texture);
    if (existing) return existing;

    const handle = addResource(
      state,
      label ?? `importedTexture${texture.id}`,
      "texture",
      {
        width: texture.width,
        height: texture.height,
        depth: texture.depthOrArrayLayers,
        format: texture.format,
        sampleCount: texture.sampleCount,
        mipLevelCount: texture.mipLevelCount,
        viewDimension: texture.viewDimension,
      },
      texture,
    );
    state.importedResources.set(texture, handle);
    return handle;
  }

  /** As {@link FrameGraph.importTexture}, interned the same way. */
  importBuffer(buffer: GpuBuffer, label?: string): ResourceHandle {
    const { state } = this;
    requirePhase(state, "declaring", "importBuffer", DECLARE_HINT);

    const existing = state.importedResources.get(buffer);
    if (existing) return existing;

    const handle = addResource(
      state,
      label ?? `importedBuffer${state.resources.length}`,
      "buffer",
      { usage: "storage" },
      buffer,
    );
    state.importedResources.set(buffer, handle);
    return handle;
  }

  /**
   * Mark a resource as read outside the graph: it survives culling, its last
   * write is stored, and it is not recycled until the frame ends.
   */
  exportTexture(handle: ResourceHandle): ResourceHandle {
    requirePhase(this.state, "declaring", "exportTexture", DECLARE_HINT);
    markExported(this.state, handle);
    return handle;
  }

  /** As {@link FrameGraph.exportTexture}, for a buffer read outside the graph. */
  exportBuffer(handle: ResourceHandle): ResourceHandle {
    requirePhase(this.state, "declaring", "exportBuffer", DECLARE_HINT);
    markExported(this.state, handle);
    return handle;
  }

  /** Declare a pass. False when an override dropped it. */
  addPass(declaration: PassDeclaration): boolean {
    const { state } = this;
    requirePhase(
      state,
      "declaring",
      `addPass("${declaration.name}")`,
      DECLARE_HINT,
    );

    const override = this.overrides.get(declaration.name);
    if (override) {
      const replaced = override(declaration, state.stageContext);
      if (!replaced) return false;
      declaration = replaced;
    }

    if (state.passNames.has(declaration.name)) {
      throw new Error(
        `${NAMESPACE}: duplicate pass name "${declaration.name}". Names identify passes for overrides and inspection, so they must be unique within a frame.`,
      );
    }
    state.passNames.add(declaration.name);

    if (Boolean(declaration.execute) === Boolean(declaration.command)) {
      throw new Error(
        `${NAMESPACE}: pass "${declaration.name}" needs exactly one of execute and command.`,
      );
    }

    const pass = createPassEntry(state.passes.length, declaration);
    state.passes.push(pass);

    // Reads first: detecting a pass that both reads and writes a resource
    // needs them recorded.
    recordPassReads(state, pass, declaration);
    recordPassWrites(state, pass, declaration.writes);

    // Last, so a hook sees the pass complete and its own passes land after it.
    const hooks = this.passHooks.get(pass.name);
    if (hooks) for (const hook of hooks) hook(declaration, state.stageContext);

    return true;
  }

  // ─── Extensibility ─────────────────────────────────────────────────────────

  /**
   * Run everything registered at this injection point, in registration order,
   * handing each callback the context the caller publishes for this stage.
   *
   * The graph passes the context through untouched, so its vocabulary stays
   * with the caller. See `RenderViewContext`.
   *
   * Callbacks are sync: declaration runs inside the caller's frame segment, and
   * yielding past a browser present destroys the swapchain texture it acquired,
   * which fails the submit for the whole frame. Fetch outside the frame and use
   * what has arrived, as post-processing does with its effect modules.
   */
  stage<K extends keyof Stages & string>(name: K, context: Stages[K]): void {
    requirePhase(this.state, "declaring", `stage("${name}")`, DECLARE_HINT);

    // For the pass hooks and overrides until the next stage is entered.
    this.state.stageContext = context;

    const callbacks = this.stages.get(name);
    if (!callbacks) return;
    for (const callback of callbacks) callback(context, name);
  }

  /** Register work at a named stage. Persists across frames. */
  on<K extends keyof Stages & string>(
    name: K,
    callback: StageCallback<Stages[K]>,
  ): () => void {
    const callbacks = this.stages.getOrInsertComputed(name, () => new Set());
    callbacks.add(callback);
    return () => callbacks.delete(callback);
  }

  /**
   * Declare passes immediately after `name` enters the graph, at that point in
   * the frame.
   *
   * Every pass is an injection point this way, so positioning work relative to
   * one costs the caller nothing: no `stage()` to add. Named stages are for the
   * boundaries no single pass marks, and set the context hooks receive.
   *
   * The hook runs after the pass and its edges are recorded, and after any
   * override, so a dropped pass fires nothing and a renamed one fires under its
   * new name.
   */
  afterPass<Context extends Stages[keyof Stages] | undefined>(
    name: string,
    hook: PassHook<Context>,
  ): () => void {
    const hooks = this.passHooks.getOrInsertComputed(name, () => new Set());
    hooks.add(hook);
    return () => hooks.delete(hook);
  }

  /**
   * Register a {@link PassOverride} for a pass name; null clears it. Persists
   * across frames.
   */
  overridePass<Context extends Stages[keyof Stages] | undefined>(
    name: string,
    transform: PassOverride<Context> | null,
  ): void {
    if (transform) this.overrides.set(name, transform);
    else this.overrides.delete(name);
  }

  disablePass(name: string): void {
    this.overrides.set(name, () => null);
  }

  // ─── Lifecycle ─────────────────────────────────────────────────────────────

  /** Declare the frame. Nothing is recorded until execute. */
  setup(declare: () => void): void {
    resetGraphState(this.state);
    this.blackboard.clear();
    this.plan = undefined;
    this.state.phase = "declaring";
    try {
      declare();
    } finally {
      this.state.phase = "declared";
    }
  }

  compile(): CompiledPlan {
    requirePhase(this.state, "declared", "compile()", "Call setup() first.");

    this.plan = compilePlan(this.state, this.pool, {
      debug: this.debug,
      transientAttachments: this.transientAttachments,
    });
    this.state.phase = "compiled";
    return this.plan;
  }

  /** Record and submit. Opens its own pex-gpu segment unless one is open. */
  execute(): void {
    requirePhase(this.state, "compiled", "execute()", "Call compile() first.");

    const timing =
      this.profile && this.profiler.begin(this.plan!.passes.length);

    executePlan(
      this.ctx,
      this.state,
      this.plan!,
      this.reportedErrors,
      timing ? this.profiler : undefined,
    );

    // Before the frame's submit, and never awaited: the read depends on that
    // submit, so awaiting it here would stall what it is waiting for.
    if (timing) this.profiler.end(getFrameState(this.ctx).encoder);

    this.state.phase = "idle";
  }

  /** Setup + compile + execute, bracketing execution in one command buffer. */
  render(declare: () => void): CompiledPlan {
    this.setup(declare);
    const compiled = this.compile();

    // A caller already inside a segment keeps ownership of it, so anything it
    // draws afterwards shares this command buffer.
    const ownsSegment = !getCommandsState(this.ctx).frame;
    if (ownsSegment) beginFrame(this.ctx);
    try {
      this.execute();
    } finally {
      if (ownsSegment) endFrame(this.ctx);
      this.pool.endFrame();
    }
    return compiled;
  }

  // ─── Introspection ─────────────────────────────────────────────────────────

  /**
   * Descriptor a handle was declared or imported with: format, size, sample
   * count, mip levels.
   *
   * Readable from declaration onwards, so a pass sizes and formats its own
   * textures from what it is about to read instead of being handed those values
   * separately — the graph already holds them, and a copy is one more thing to
   * keep in sync. A view is described as it selects: its format, and its size
   * and levels from its base level.
   */
  describe(
    handle: ResourceHandle | TextureViewHandle,
  ): Readonly<TextureDescriptor | BufferDescriptor> | undefined {
    if (!isTextureViewHandle(handle)) {
      return this.state.resources[handle.index]?.descriptor;
    }
    const descriptor = this.state.resources[handle.handle.index]?.descriptor;
    return descriptor && isTextureDescriptor(descriptor)
      ? getViewDescriptor(descriptor, handle.descriptor)
      : descriptor;
  }

  /**
   * Physical resource behind a handle. Undefined before compile, after the next
   * `setup` clears the plan, or when the resource was culled.
   */
  resolve(handle: ResourceHandle): PhysicalResource | undefined {
    return this.plan?.physical[handle.index];
  }

  inspect(): GraphInspection {
    return inspectGraph(this.state, this.plan, this.pool, this.blackboard);
  }

  poolStats(): PoolStats {
    return this.pool.stats();
  }

  dispose(): void {
    this.pool.dispose();
    resetGraphState(this.state);
    this.overrides.clear();
    this.stages.clear();
    this.passHooks.clear();
    this.blackboard.clear();
    this.reportedErrors.clear();
    this.plan = undefined;
  }
}

export default FrameGraph;

export * from "./types.js";
export { memoryTimeline } from "./inspect.js";
export { isTextureDescriptor } from "./state.js";
export type { GraphPhase, GraphState } from "./state.js";
export { ResourcePool } from "./pool.js";
export type { PoolStats } from "./pool.js";
export type {
  GraphInspection,
  InspectedAttachment,
  InspectedPass,
  InspectedResource,
} from "./inspect.js";
