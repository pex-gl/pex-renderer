import type {
  ColorAttachment,
  ComputeCommand,
  CreateBufferOptions,
  CreateTextureOptions,
  GpuTextureView,
  RenderCommand,
  UniformValue,
  Uniforms,
} from "pex-gpu";

import type {
  GpuBuffer,
  GpuContext,
  GpuTexture,
  RenderView,
} from "../types.js";

// ─── Handles ─────────────────────────────────────────────────────────────────

/**
 * Reference to a virtual resource, resolved to a GPU object only inside a
 * pass's `execute`.
 *
 * Interned, one instance per resource: identity comparison works, and a handle
 * in a `uniforms` bag stays distinguishable from a numeric uniform.
 */
export interface ResourceHandle {
  readonly __frameGraphResource: true;
  /** Index into the graph's resource table. */
  readonly index: number;
  readonly name: string;
}

export const isResourceHandle = (value: unknown): value is ResourceHandle =>
  typeof value === "object" &&
  value !== null &&
  (value as ResourceHandle).__frameGraphResource === true;

/**
 * View of part of a texture resource, from `frameGraph.getTextureView`: a mip
 * level, an array layer or another format. Resolves to pex-gpu's
 * `getTextureView` of the physical texture, with the same descriptor.
 */
export interface TextureViewHandle {
  readonly __frameGraphTextureView: true;
  readonly handle: ResourceHandle;
  readonly descriptor: Readonly<GPUTextureViewDescriptor>;
}

export const isTextureViewHandle = (
  value: unknown,
): value is TextureViewHandle =>
  typeof value === "object" &&
  value !== null &&
  (value as TextureViewHandle).__frameGraphTextureView === true;

/** The resource a handle or a view refers to. */
export const toResourceHandle = (
  texture: ResourceHandle | TextureViewHandle,
): ResourceHandle => (isTextureViewHandle(texture) ? texture.handle : texture);

/** What a handle stands for once allocated or imported. */
export type PhysicalResource = GpuTexture | GpuBuffer;

// ─── Resource descriptors ────────────────────────────────────────────────────

/**
 * Texture creation options minus what the graph derives (usage) or forbids
 * (initial data). `depth` is the array layer count, 6 with `viewDimension:
 * "cube"`; `mipmap` allocates the chain rather than generating it.
 */
export interface TextureDescriptor
  extends
    Required<Pick<CreateTextureOptions, "width" | "height">>,
    Pick<
      CreateTextureOptions,
      | "label"
      | "depth"
      | "format"
      | "sampleCount"
      | "mipLevelCount"
      | "mipmap"
      | "viewDimension"
      | "viewFormats"
    > {
  /**
   * Keep one dedicated texture across frames instead of drawing from the pool,
   * looked up by `label`. Implies `exportTexture`.
   *
   * Pooling churns texture identity frame to frame, which breaks anything
   * holding one between frames: a debug view cannot tell which frame it has,
   * and pex-gpu's bind group cache, keyed by texture, rebuilds every bind group
   * sampling it. Costs one texture that is never reclaimed.
   */
  persistent?: boolean;
}

/**
 * Buffer creation options as they are: a graph buffer declares its own usage
 * and may carry data. `label` is identity as well as debug string.
 */
export type BufferDescriptor = CreateBufferOptions;

// ─── Pass declaration ────────────────────────────────────────────────────────

/**
 * Color attachment with handles for textures; load/store ops are derived. A
 * view selects one mip level or array layer; a handle to a layered or mipped
 * texture writes layer 0, level 0.
 */
export interface ColorAttachmentDeclaration extends Pick<
  ColorAttachment,
  "clearValue"
> {
  texture: ResourceHandle | TextureViewHandle;
  resolveTarget?: ResourceHandle;
}

export interface DepthStencilAttachmentDeclaration extends Pick<
  GPURenderPassDepthStencilAttachment,
  "depthClearValue" | "stencilClearValue"
> {
  texture: ResourceHandle | TextureViewHandle;
}

/** Pass parameters, accepting a handle or view wherever a texture is expected. */
export type PassUniforms = Record<
  string,
  UniformValue | ResourceHandle | TextureViewHandle
>;

/** What a pass hands to its `execute` callback. */
export interface PassContext {
  ctx: GpuContext;
  /**
   * Physical texture for a handle, or pex-gpu's view for a view. Throws
   * outside a pass's `execute`.
   */
  resolveTexture: <T extends ResourceHandle | TextureViewHandle>(
    texture: T,
  ) => T extends TextureViewHandle ? GpuTextureView : GpuTexture;
  resolveBuffer: (handle: ResourceHandle) => GpuBuffer;
  /** `uniforms` with every handle replaced by its physical resource. */
  uniforms: Uniforms;
  renderView?: RenderView;
  /** Viewport of the pass's attachments, `[0, 0, width, height]`. */
  viewport: NonNullable<RenderCommand["viewport"]>;
  /**
   * The frame's live command encoder. Only set for a `"raw"` pass: it runs
   * outside pex-gpu's declarative `submit()`, so nothing opens a render or
   * compute pass around it — the callback records into this encoder directly
   * (or hands it to a pex-gpu helper that does, eg. `generateMipmaps`).
   */
  encoder?: GPUCommandEncoder;
  /**
   * Timestamp queries for this pass, when the graph is profiling. Only set for
   * a `"compute"` pass: the graph opens the render pass for every other kind
   * and writes them itself, but pex-gpu opens a compute pass per dispatch, so
   * the dispatch has to carry them through its own `pass` option to be timed.
   */
  timestampWrites?: GPUComputePassTimestampWrites;
}

export type PassExecute = (context: PassContext) => void;

/**
 * One pex-gpu command for the whole pass. The graph adds the resolved
 * `uniforms` and submits it, inside the render pass it opened, or in a compute
 * pass timed when profiling.
 */
export type PassCommand =
  | Omit<RenderCommand, "pass" | "uniforms">
  | Omit<ComputeCommand, "pass" | "uniforms">;

/**
 * A read or write with an explicit usage flag, where the default is wrong: a
 * texture read as a storage texture (`STORAGE_BINDING`), or a resource a
 * `"raw"` pass touches outside the attachment path (eg. `RENDER_ATTACHMENT`
 * for a helper that opens its own render passes on the raw encoder).
 */
export interface AccessDeclaration {
  handle: ResourceHandle;
  usage: GPUFlagsConstant;
}

export interface PassDeclaration {
  /** Unique within a frame. Identifies the pass for overrides and inspection. */
  name: string;
  /**
   * `"raw"` skips pex-gpu's declarative `submit()` entirely — no render or
   * compute pass is opened, and `execute` gets the frame's live encoder
   * instead. For work that manages its own passes on the shared encoder (eg.
   * `generateMipmaps`), which can't run nested inside a pass the graph already
   * opened.
   */
  type?: "render" | "compute" | "raw";
  colorAttachments?: ColorAttachmentDeclaration[];
  depthStencilAttachment?: DepthStencilAttachmentDeclaration;
  /**
   * Resources read beyond those derived from handle-valued `uniforms`. Mesh
   * passes need this: their bindings are per-draw. A bare handle is sampled
   * (`TEXTURE_BINDING`) or a storage buffer (`STORAGE`).
   */
  reads?: (ResourceHandle | AccessDeclaration)[];
  /**
   * Resources written outside the attachment path. A bare handle is a storage
   * texture (`STORAGE_BINDING`) or buffer (`STORAGE`). Attachments are writes
   * already and must not be repeated here.
   */
  writes?: (ResourceHandle | AccessDeclaration)[];
  /**
   * Handle-valued entries become read edges and resolve before `execute`.
   * Except what the pass writes: a handle in `writes` binds the storage it
   * writes through, and a view of a written handle reads another sub-resource,
   * eg. level N - 1 while writing level N.
   */
  uniforms?: PassUniforms;
  /** Keep the pass even when nothing reads its outputs, eg. presenting. */
  neverCull?: boolean;
  renderView?: RenderView;
  /** Records the pass. Exactly one of `execute` and `command`. */
  execute?: PassExecute;
  command?: PassCommand;
}

/**
 * Intercepts a pass before it enters the graph. Returns a replacement, the
 * original, or null to drop it. `context` as for {@link PassHook}.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see StageCallback
export type PassOverride<Context = any> = (
  declaration: PassDeclaration,
  context: Context,
) => PassDeclaration | null;

/**
 * Work run right after a named pass enters the graph, to declare passes at that
 * point in the frame. Synchronous: `addPass` is, and everything at declaration
 * time is.
 *
 * `context` is the last entered stage's, `undefined` before the first.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- see StageCallback
export type PassHook<Context = any> = (
  declaration: PassDeclaration,
  context: Context,
) => void;

/**
 * Work registered at a named stage, run with whatever that stage publishes and
 * the name of the stage running, for a callback registered on several.
 *
 * The graph never looks inside the context: what it holds, and whether mutating
 * it means anything, is the contract of whoever calls `stage()`.
 */
// `any` rather than `unknown`: one stage name holds every callback registered on
// it, and a parameter type is contravariant, so `unknown` would reject typed ones.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type StageCallback<T = any> = (context: T, name: string) => void;

// ─── Compiled plan ───────────────────────────────────────────────────────────

export interface CompiledColorAttachment extends Required<
  Pick<ColorAttachment, "loadOp" | "storeOp">
> {
  handle: ResourceHandle;
  /** Set when the attachment is a view rather than the whole texture. */
  view?: Readonly<GPUTextureViewDescriptor> | undefined;
  resolveTarget?: ResourceHandle | undefined;
  clearValue?: GPUColor | undefined;
}

export interface CompiledDepthStencilAttachment extends Omit<
  CompiledColorAttachment,
  "clearValue" | "resolveTarget"
> {
  depthClearValue?: number | undefined;
  stencilClearValue?: GPUStencilValue | undefined;
}

export interface CompiledPass {
  /** The head declaration's name. */
  name: string;
  /** Every merged sub-pass name joined, as handed to pex-gpu. */
  label: string;
  type: "render" | "compute" | "raw";
  colorAttachments: CompiledColorAttachment[];
  depthStencilAttachment?: CompiledDepthStencilAttachment;
  /** Declarations folded in by merging, including its own, in order. */
  subPasses: { name: string; declarationIndex: number }[];
  reads: number[];
  writes: number[];
  renderView?: RenderView;
  viewport: NonNullable<RenderCommand["viewport"]>;
}

export interface CompiledResource {
  index: number;
  name: string;
  kind: "texture" | "buffer";
  imported: boolean;
  descriptor: TextureDescriptor | BufferDescriptor;
  /**
   * Derived from how passes use the resource — plus a sampled read for anything
   * exported, which is read where no pass can declare it. Never requested.
   */
  usage: GPUFlagsConstant;
  /** Never sampled and never outlives its pass, so it can stay memoryless. */
  transient: boolean;
  /** Holds a dedicated texture across frames rather than coming from the pool. */
  persistent: boolean;
  culled: boolean;
  /** Compiled pass indices. -1 when never used. */
  firstUse: number;
  lastUse: number;
  bytes: number;
  /** Resources sharing one are recycling the same texture. */
  physicalId?: number;
}

/**
 * One publication into a named register, in declaration order.
 *
 * `declaredAfter` is how many passes existed when it was published, which is
 * what turns a list of names into an answer to "what was `color` at this point
 * in the frame" — the question a register exists to make answerable without
 * replaying the declaration in your head.
 */
export interface RegisterPublication {
  name: string;
  /** Resource name of the published handle. */
  resource: string;
  declaredAfter: number;
}

/**
 * A per-frame register of named resources that wants to appear in `inspect()`.
 *
 * Declared here rather than imported from the render pipeline: the graph has no
 * business knowing what a `RenderTextures` is, only that something on the
 * blackboard can describe itself.
 */
export interface InspectableRegister {
  inspectRegister(): RegisterPublication[];
}

/**
 * A pass dropped because nothing reads what it writes.
 *
 * The names it wrote are the reason, not decoration: culling is refcounting, so
 * "why is this pass gone" is always "these resources ended the frame unread",
 * and a name list is the difference between an answer and a starting point.
 */
export interface CulledPass {
  name: string;
  /** Resource names the pass wrote, all of which ended up unreferenced. */
  writes: string[];
}

export interface CompiledPlan {
  passes: CompiledPass[];
  resources: CompiledResource[];
  /**
   * Physical resource per resource index, undefined where culled. The only live
   * GPU objects in the plan, so a handle is resolvable only through a compiled
   * frame.
   */
  physical: (PhysicalResource | undefined)[];
  culledPasses: CulledPass[];
  stats: {
    declaredPasses: number;
    culledPasses: number;
    mergedPasses: number;
    peakBytes: number;
    /** What the frame would cost with a distinct texture per resource. */
    naiveBytes: number;
  };
}
