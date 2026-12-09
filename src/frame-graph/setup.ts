/**
 * Declaration helpers: record resources and the edges between them into a
 * {@link GraphState}. {@link FrameGraph} holds the API that calls them.
 *
 * Handles identify a resource, not a version of it — reads bind to the latest
 * write declared before them. Versioning lives in the edges recorded here.
 */

import { NAMESPACE } from "../utils.js";
import { isResourceHandle, isTextureViewHandle } from "./handles.js";

import type {
  AttachmentSite,
  ColorAttachmentEntry,
  DepthStencilAttachmentEntry,
  GraphState,
  PassEntry,
  ResourceEntry,
  WriteSite,
} from "./state.js";
import type {
  AccessDeclaration,
  PassDeclaration,
  PassUniforms,
  PhysicalResource,
  ResourceHandle,
  TextureViewHandle,
} from "./types.js";

const createHandle = (index: number, name: string): ResourceHandle =>
  Object.freeze({ __frameGraphResource: true as const, index, name });

/** @internal */
export const addResource = (
  state: GraphState,
  name: string,
  kind: ResourceEntry["kind"],
  descriptor: ResourceEntry["descriptor"],
  imported?: PhysicalResource,
): ResourceHandle => {
  const index = state.resources.length;
  const handle = createHandle(index, name);
  const entry: ResourceEntry = {
    index,
    name,
    kind,
    descriptor,
    handle,
    exported: false,
    usage: 0,
    lastWriter: -1,
    currentReaders: [],
    refCount: 0,
  };
  if (imported) {
    entry.imported = imported;
    // Someone else's resource, so always observable: nothing writing it culls.
    entry.exported = true;
    entry.refCount = 1;
  }
  state.resources.push(entry);
  return handle;
};

/** @internal */
export const getAttachmentSite = (
  texture: ResourceHandle | TextureViewHandle,
): AttachmentSite => {
  if (!isTextureViewHandle(texture)) {
    return { handle: texture, view: undefined, layer: 0, level: 0 };
  }
  const { handle, descriptor } = texture;
  return {
    handle,
    view: descriptor,
    layer: descriptor.baseArrayLayer ?? 0,
    level: descriptor.baseMipLevel ?? 0,
  };
};

/** @internal */
export interface UniformReads {
  reads: ResourceHandle[];
  /** Views of resources the pass writes: sampled, but not a read edge. */
  writtenViews: ResourceHandle[];
}

/**
 * Resource indices a pass writes, by how it writes them.
 *
 * @internal
 */
export interface PassWrites {
  attachments: ReadonlySet<number>;
  storage: ReadonlySet<number>;
}

/**
 * Handle-valued entries in a uniform bag are read edges, except where they
 * name what the pass writes:
 *
 * - a handle in `writes` is the storage binding the pass writes through;
 * - a view of a written resource reads another sub-resource, which the
 *   write-after-write edge already orders.
 *
 * A plain handle to an attachment stays a read, so it is reported: a pass can't
 * sample its own attachment.
 *
 * @internal
 */
export const collectUniformReads = (
  uniforms: PassUniforms | undefined,
  written: PassWrites,
  into: UniformReads,
): void => {
  if (!uniforms) return;
  for (const value of Object.values(uniforms)) {
    if (isResourceHandle(value)) {
      if (!written.storage.has(value.index)) into.reads.push(value);
    } else if (isTextureViewHandle(value)) {
      const { handle } = value;
      if (
        written.attachments.has(handle.index) ||
        written.storage.has(handle.index)
      ) {
        into.writtenViews.push(handle);
      } else {
        into.reads.push(handle);
      }
    }
  }
};

/** @internal */
export const readResource = (
  state: GraphState,
  pass: PassEntry,
  handle: ResourceHandle,
  usage: GPUFlagsConstant,
): void => {
  const resource = state.resources[handle.index];
  if (!resource) throw new Error(`${NAMESPACE}: unknown resource handle`);

  if (pass.reads.includes(handle.index)) return;

  resource.usage |= usage;
  resource.refCount++;
  resource.currentReaders.push(pass.index);
  pass.reads.push(handle.index);

  if (resource.lastWriter >= 0) pass.dependencies.add(resource.lastWriter);
};

/** @internal */
export const writeResource = (
  state: GraphState,
  pass: PassEntry,
  handle: ResourceHandle,
  usage: GPUFlagsConstant,
  site?: Pick<AttachmentSite, "layer" | "level"> &
    Partial<Pick<ColorAttachmentEntry, "resolveTarget">>,
): void => {
  const resource = state.resources[handle.index];
  if (!resource) throw new Error(`${NAMESPACE}: unknown resource handle`);

  if (pass.reads.includes(handle.index)) {
    throw new Error(
      `${NAMESPACE}: pass "${pass.name}" both reads and writes "${resource.name}". WebGPU forbids sampling a texture that is an attachment of the same pass; use a separate target.`,
    );
  }

  resource.usage |= usage;

  // Write-after-read and write-after-write: run after everyone who observed
  // the previous contents.
  for (const reader of resource.currentReaders) pass.dependencies.add(reader);
  if (resource.lastWriter >= 0) pass.dependencies.add(resource.lastWriter);

  resource.lastWriter = pass.index;
  resource.currentReaders = [];

  const write: WriteSite = {
    resource: handle.index,
    layer: site?.layer ?? 0,
    level: site?.level ?? 0,
  };
  if (site?.resolveTarget) write.resolveTarget = site.resolveTarget.index;
  pass.writes.push(write);
};

/** @internal */
export const createPassEntry = (
  index: number,
  declaration: PassDeclaration,
): PassEntry => {
  const pass: PassEntry = {
    index,
    name: declaration.name,
    type: declaration.type ?? "render",
    colorAttachments: (declaration.colorAttachments ?? []).map(
      (attachment): ColorAttachmentEntry => ({
        ...getAttachmentSite(attachment.texture),
        clearValue: attachment.clearValue,
        resolveTarget: attachment.resolveTarget,
      }),
    ),
    reads: [],
    writes: [],
    neverCull: declaration.neverCull ?? false,
    dependencies: new Set<number>(),
    refCount: 0,
    culled: false,
  };
  const depthStencil = declaration.depthStencilAttachment;
  if (depthStencil) {
    pass.depthStencilAttachment = {
      ...getAttachmentSite(depthStencil.texture),
      depthClearValue: depthStencil.depthClearValue,
      stencilClearValue: depthStencil.stencilClearValue,
    } satisfies DepthStencilAttachmentEntry;
  }
  if (declaration.uniforms) pass.uniforms = declaration.uniforms;
  if (declaration.renderView) pass.renderView = declaration.renderView;
  if (declaration.execute) pass.execute = declaration.execute;
  if (declaration.command) pass.command = declaration.command;
  return pass;
};

/** @internal */
export type Access = ResourceHandle | AccessDeclaration;

const getAccessHandle = (access: Access): ResourceHandle =>
  isResourceHandle(access) ? access : access.handle;

/** A bare handle's usage: `textureUsage` for a texture, `STORAGE` for a buffer. */
const getAccessUsage = (
  state: GraphState,
  access: Access,
  textureUsage: GPUFlagsConstant,
): GPUFlagsConstant => {
  if (!isResourceHandle(access)) return access.usage;
  return state.resources[access.index]?.kind === "buffer"
    ? GPUBufferUsage.STORAGE
    : textureUsage;
};

const getPassWrites = (
  pass: PassEntry,
  writes: PassDeclaration["writes"],
): PassWrites => {
  const attachments = new Set<number>();
  for (const attachment of pass.colorAttachments) {
    attachments.add(attachment.handle.index);
    if (attachment.resolveTarget) {
      attachments.add(attachment.resolveTarget.index);
    }
  }
  if (pass.depthStencilAttachment) {
    attachments.add(pass.depthStencilAttachment.handle.index);
  }
  const storage = new Set(
    (writes ?? []).map((write) => getAccessHandle(write).index),
  );
  return { attachments, storage };
};

/** @internal */
export const recordPassReads = (
  state: GraphState,
  pass: PassEntry,
  declaration: PassDeclaration,
): void => {
  // Explicit reads first: `readResource` keeps a resource's first usage, so a
  // storage read is not also flagged as sampled by its uniform binding.
  for (const read of declaration.reads ?? []) {
    readResource(
      state,
      pass,
      getAccessHandle(read),
      getAccessUsage(state, read, GPUTextureUsage.TEXTURE_BINDING),
    );
  }
  const uniformReads: UniformReads = { reads: [], writtenViews: [] };
  collectUniformReads(
    declaration.uniforms,
    getPassWrites(pass, declaration.writes),
    uniformReads,
  );
  for (const handle of uniformReads.reads) {
    readResource(
      state,
      pass,
      handle,
      getAccessUsage(state, handle, GPUTextureUsage.TEXTURE_BINDING),
    );
  }
  // Bound in a pass that writes another of its sub-resources. Sampled or a
  // storage view, which only the shader knows, so sampling is assumed.
  for (const handle of uniformReads.writtenViews) {
    state.resources[handle.index]!.usage |= GPUTextureUsage.TEXTURE_BINDING;
  }
};

/** @internal */
export const recordPassWrites = (
  state: GraphState,
  pass: PassEntry,
  writes: PassDeclaration["writes"],
): void => {
  for (const attachment of pass.colorAttachments) {
    writeResource(
      state,
      pass,
      attachment.handle,
      GPUTextureUsage.RENDER_ATTACHMENT,
      attachment,
    );
    // A resolve writes its target too; without this its lifetime would not
    // cover the pass.
    if (attachment.resolveTarget) {
      writeResource(
        state,
        pass,
        attachment.resolveTarget,
        GPUTextureUsage.RENDER_ATTACHMENT,
      );
    }
  }
  if (pass.depthStencilAttachment) {
    writeResource(
      state,
      pass,
      pass.depthStencilAttachment.handle,
      GPUTextureUsage.RENDER_ATTACHMENT,
      pass.depthStencilAttachment,
    );
  }
  for (const write of writes ?? []) {
    writeResource(
      state,
      pass,
      getAccessHandle(write),
      getAccessUsage(state, write, GPUTextureUsage.STORAGE_BINDING),
    );
  }
};
