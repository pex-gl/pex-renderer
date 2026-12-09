import { getTextureView, submit } from "pex-gpu";
import { getFrameState } from "pex-gpu/internals";

import { NAMESPACE } from "../utils.js";
import { isResourceHandle, isTextureViewHandle } from "./handles.js";
import { requirePhase } from "./state.js";

import type {
  ColorAttachment,
  ComputeCommand,
  DepthStencilAttachment,
  GpuTextureView,
  RenderCommand,
  RenderPassDescriptor,
  Uniforms,
} from "pex-gpu";

import type { GpuBuffer, GpuContext, GpuTexture } from "../types.js";
import type { GraphState } from "./state.js";
import type { PassProfiler } from "./profile.js";
import type {
  CompiledColorAttachment,
  CompiledDepthStencilAttachment,
  CompiledPass,
  CompiledPlan,
  PassContext,
  PassDeclaration,
  PassUniforms,
  PhysicalResource,
  ResourceHandle,
  TextureViewHandle,
} from "./types.js";

const RESOLVE_HINT =
  "Capture the handle in setup and resolve it inside a pass's execute.";

// ─── Views ───────────────────────────────────────────────────────────────────

/**
 * View dimensions whose default view spans several layers, so an attachment
 * into one of them has to name it. `1d` and `3d` are absent deliberately: a 1d
 * texture cannot carry `RENDER_ATTACHMENT` at all, and a 3d one selects a slice
 * through the attachment's `depthSlice` rather than a view — neither is
 * something a single-layer 2D view could stand in for.
 */
const LAYERED_VIEW_DIMENSIONS = new Set<GPUTextureViewDimension>([
  "2d-array",
  "cube",
  "cube-array",
]);

/**
 * Attachments must target exactly one mip level and one array layer, and a
 * default view spans all of them. So the texture's shape decides whether a view
 * is needed, not whether a sub-resource was asked for: a cube needs one even
 * for layer 0, and a view that names only a level still needs its layer.
 *
 * Layer count alone doesn't answer it. A one-layer array texture — a shadow
 * bucket holding a single light — still defaults to a `2d-array` view, which an
 * attachment rejects, so the declared view dimension decides too.
 *
 * @internal
 */
export function getAttachmentView(
  texture: GpuTexture,
  view?: Readonly<GPUTextureViewDescriptor>,
): GpuTextureView | undefined {
  const layered =
    texture.depthOrArrayLayers > 1 ||
    LAYERED_VIEW_DIMENSIONS.has(texture.viewDimension ?? "2d");
  if (!view && !layered && texture.mipLevelCount === 1) return undefined;

  const descriptor: GPUTextureViewDescriptor = { baseMipLevel: 0, ...view };
  if (layered) descriptor.baseArrayLayer ??= 0;
  return getTextureView(texture, descriptor);
}

// ─── Pass descriptors ────────────────────────────────────────────────────────

const physical = (
  plan: CompiledPlan,
  handle: ResourceHandle,
): PhysicalResource => {
  const resource = plan.physical[handle.index];
  if (!resource) {
    throw new Error(
      `${NAMESPACE}: "${handle.name}" has no physical resource. It was culled, or it belongs to a different frame's plan.`,
    );
  }
  return resource;
};

/** Attachments are always textures. */
const physicalTexture = (plan: CompiledPlan, handle: ResourceHandle) =>
  physical(plan, handle) as GpuTexture;

const buildColorAttachment = (
  plan: CompiledPlan,
  attachment: CompiledColorAttachment,
): ColorAttachment => {
  const texture = physicalTexture(plan, attachment.handle);
  const colorAttachment: ColorAttachment = {
    texture,
    loadOp: attachment.loadOp,
    storeOp: attachment.storeOp,
  };
  const view = getAttachmentView(texture, attachment.view);
  if (view) colorAttachment.view = view;
  if (attachment.resolveTarget) {
    colorAttachment.resolveTarget = physicalTexture(
      plan,
      attachment.resolveTarget,
    );
  }
  if (attachment.clearValue !== undefined) {
    colorAttachment.clearValue = attachment.clearValue;
  }
  return colorAttachment;
};

const buildDepthAttachment = (
  plan: CompiledPlan,
  depth: CompiledDepthStencilAttachment,
): DepthStencilAttachment => {
  const texture = physicalTexture(plan, depth.handle);
  const depthAttachment: DepthStencilAttachment = {
    texture,
    depthLoadOp: depth.loadOp,
    depthStoreOp: depth.storeOp,
  };
  const view = getAttachmentView(texture, depth.view);
  if (view) depthAttachment.view = view;
  if (depth.depthClearValue !== undefined) {
    depthAttachment.depthClearValue = depth.depthClearValue;
  }
  if (depth.stencilClearValue !== undefined) {
    depthAttachment.stencilClearValue = depth.stencilClearValue;
  }
  return depthAttachment;
};

const buildPassDescriptor = (
  plan: CompiledPlan,
  pass: CompiledPass,
): RenderPassDescriptor => {
  // No color handles means the canvas: pex-gpu treats an omitted
  // colorAttachments as the swapchain, and an explicit [] as depth-only.
  const isCanvasTarget =
    pass.colorAttachments.length === 0 && !pass.depthStencilAttachment;

  const descriptor: RenderPassDescriptor = {};
  if (!isCanvasTarget) {
    descriptor.colorAttachments = pass.colorAttachments.map((attachment) =>
      buildColorAttachment(plan, attachment),
    );
  }
  if (pass.depthStencilAttachment) {
    descriptor.depthStencilAttachment = buildDepthAttachment(
      plan,
      pass.depthStencilAttachment,
    );
  }
  return descriptor;
};

/** Swap handle- and view-valued entries for their physical resources. */
const resolveUniforms = (
  uniforms: PassUniforms | undefined,
  resolve: (handle: ResourceHandle) => PhysicalResource,
): Uniforms => {
  if (!uniforms) return {};

  const resolved: Uniforms = {};
  for (const [key, value] of Object.entries(uniforms)) {
    if (isResourceHandle(value)) {
      resolved[key] = resolve(value);
    } else if (isTextureViewHandle(value)) {
      resolved[key] = getTextureView(
        resolve(value.handle) as GpuTexture,
        value.descriptor,
      );
    } else {
      resolved[key] = value;
    }
  }
  return resolved;
};

// ─── Execution ───────────────────────────────────────────────────────────────

/** @internal */
export default function execute(
  ctx: GpuContext,
  state: GraphState,
  plan: CompiledPlan,
  /** Messages already logged, so a pass that throws every frame logs once. */
  reportedErrors: Set<string>,
  /** Per-pass GPU timing, when the graph is profiling. */
  profiler?: PassProfiler,
): void {
  // Bound once: the resolvers a pass is handed close over this frame's plan.
  const resolve = (handle: ResourceHandle) => {
    requirePhase(
      state,
      "executing",
      `resolving "${handle.name}"`,
      RESOLVE_HINT,
    );
    return physical(plan, handle);
  };
  const resolveTexture = ((texture: ResourceHandle | TextureViewHandle) =>
    isTextureViewHandle(texture)
      ? getTextureView(
          resolve(texture.handle) as GpuTexture,
          texture.descriptor,
        )
      : resolve(texture)) as PassContext["resolveTexture"];
  const resolveBuffer = (handle: ResourceHandle) =>
    resolve(handle) as GpuBuffer;
  // Render commands join the pass already open; compute commands open their
  // own, which is where the profiler's timestamps go.
  const submitCommand = (
    command: NonNullable<PassDeclaration["command"]>,
    uniforms: Uniforms,
    label: string,
    extra: Pick<PassContext, "timestampWrites"> | undefined,
  ) => {
    if ("dispatch" in command) {
      const computeCommand: ComputeCommand = { ...command, uniforms };
      if (extra?.timestampWrites) {
        computeCommand.pass = { label, timestampWrites: extra.timestampWrites };
      }
      submit(ctx, computeCommand);
    } else {
      submit(ctx, { ...command, uniforms } as RenderCommand);
    }
  };

  const runSubPasses = (
    pass: CompiledPass,
    extra?: Pick<PassContext, "encoder" | "timestampWrites">,
  ) => {
    state.phase = "executing";
    try {
      for (const subPass of pass.subPasses) {
        const declaration = state.passes[subPass.declarationIndex]!;
        const uniforms = resolveUniforms(declaration.uniforms, resolve);

        try {
          if (declaration.command) {
            submitCommand(declaration.command, uniforms, pass.label, extra);
          } else {
            const context: PassContext = {
              ctx,
              resolveTexture,
              resolveBuffer,
              uniforms,
              viewport: pass.viewport,
              ...extra,
            };
            if (declaration.renderView) {
              context.renderView = declaration.renderView;
            }
            declaration.execute!(context);
          }
        } catch (error) {
          const err = error instanceof Error ? error : new Error(String(error));
          if (!reportedErrors.has(err.message)) {
            reportedErrors.add(err.message);
            console.error(
              NAMESPACE,
              "frame-graph",
              `pass "${subPass.name}" crashed.`,
              err,
            );
          }
        }
      }
    } finally {
      state.phase = "compiled";
    }
  };

  for (const [index, pass] of plan.passes.entries()) {
    if (pass.type === "raw") {
      // No render or compute pass to open: the callback records straight into
      // the frame's live encoder, or hands it to a pex-gpu helper that opens
      // its own passes on it (eg. generateMipmaps) — which couldn't run nested
      // inside a pass this loop already opened.
      runSubPasses(pass, { encoder: getFrameState(ctx).encoder });
      continue;
    }

    if (pass.type === "compute") {
      // pex-gpu opens a compute pass per dispatch and there is no descriptor
      // state to share between them, so nothing is opened here — the dispatch
      // inside `execute` opens its own. Merging never folds a compute pass into
      // another (see canMerge), so there is exactly one dispatch to time and
      // handing it the writes is the only way it gets timed at all.
      const computeWrites = profiler?.writesFor(index, pass.label);
      runSubPasses(pass, {
        ...(computeWrites && { timestampWrites: computeWrites }),
      });
      continue;
    }

    // Scoped submit keeps the render pass open for the nested draws.
    const timestampWrites = profiler?.writesFor(index, pass.label);
    const command: RenderCommand = {
      label: pass.label,
      pass: {
        ...buildPassDescriptor(plan, pass),
        ...(timestampWrites && { timestampWrites }),
      },
    };

    submit(ctx, command, () => runSubPasses(pass));
  }
}
