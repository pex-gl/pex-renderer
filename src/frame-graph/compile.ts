import { getTextureByteSize } from "pex-gpu/internals";

import { NAMESPACE } from "../utils.js";
import { isTextureDescriptor } from "./state.js";

import { ResourcePool } from "./pool.js";
import type { GpuTexture } from "pex-gpu";
import type {
  AttachmentSite,
  GraphState,
  PassEntry,
  ResourceEntry,
  WriteSite,
} from "./state.js";
import type {
  CompiledColorAttachment,
  CompiledDepthStencilAttachment,
  CompiledPass,
  CompiledPlan,
  CulledPass,
  CompiledResource,
  PhysicalResource,
} from "./types.js";

/** Memoryless attachments, Chrome 146+. Undefined where unsupported. */
const TRANSIENT_ATTACHMENT: GPUTextureUsageFlags | undefined = (
  GPUTextureUsage as unknown as Record<string, GPUTextureUsageFlags>
).TRANSIENT_ATTACHMENT;

/**
 * What compilation works out about one resource.
 *
 * @internal
 */
export interface ResourceCompilation {
  entry: ResourceEntry;
  /** Merged pass indices bounding every use. -1 when never used. */
  firstUse: number;
  lastUse: number;
  bytes: number;
  transient: boolean;
  /** The entry's own flags, plus TRANSIENT_ATTACHMENT when transient. */
  usage: ResourceEntry["usage"];
  physical?: PhysicalResource;
}

/**
 * Only the allocation surface, so a stub pool needs nothing else.
 *
 * @internal
 */
export type CompilePool = Pick<
  ResourcePool,
  | "acquireTexture"
  | "acquirePersistentTexture"
  | "acquireBuffer"
  | "releaseTexture"
>;

/** Attachments are tracked per layer and mip: cube faces are independent chains. */
const siteKey = (site: Pick<WriteSite, "resource" | "layer" | "level">) =>
  `${site.resource}:${site.layer}:${site.level}`;

const isSameSite = (a: AttachmentSite, b: AttachmentSite): boolean =>
  a.handle.index === b.handle.index &&
  a.layer === b.layer &&
  a.level === b.level &&
  a.view?.format === b.view?.format;

const attachmentsMatch = (a: PassEntry, b: PassEntry): boolean => {
  if (a.colorAttachments.length !== b.colorAttachments.length) return false;
  for (let i = 0; i < a.colorAttachments.length; i++) {
    const left = a.colorAttachments[i]!;
    const right = b.colorAttachments[i]!;
    if (
      !isSameSite(left, right) ||
      left.resolveTarget?.index !== right.resolveTarget?.index
    ) {
      return false;
    }
  }
  const leftDepth = a.depthStencilAttachment;
  const rightDepth = b.depthStencilAttachment;
  return leftDepth && rightDepth
    ? isSameSite(leftDepth, rightDepth)
    : leftDepth === rightDepth;
};

/**
 * Same attachments and no data flowing between them: one render pass. WebGPU
 * has no subpasses, so merging is the only way to avoid a tile store/reload.
 */
const canMerge = (previous: PassEntry, next: PassEntry): boolean => {
  if (previous.type !== "render" || next.type !== "render") return false;
  // A clear is a real operation on the attachment; folding it away would drop it.
  if (
    next.colorAttachments.some(
      (attachment) => attachment.clearValue !== undefined,
    )
  ) {
    return false;
  }
  if (next.depthStencilAttachment?.depthClearValue !== undefined) return false;
  if (!attachmentsMatch(previous, next)) return false;
  // Non-attachment data flow (a storage write consumed by the next pass) needs
  // the passes kept apart so WebGPU inserts a barrier between them.
  const previousWrites = new Set(
    previous.writes.map((write) => write.resource),
  );
  return next.reads.every((resource) => !previousWrites.has(resource));
};

/** Drops one reference to `pass`, and to what it reads once nothing is left. */
const releasePass = (
  pass: PassEntry,
  resources: ResourceEntry[],
  unreferenced: number[],
) => {
  if (pass.neverCull || --pass.refCount !== 0) return;
  for (const read of pass.reads) {
    if (--resources[read]!.refCount === 0) unreferenced.push(read);
  }
};

const toCulledPass = (
  pass: PassEntry,
  resources: ResourceEntry[],
): CulledPass => ({
  name: pass.name,
  writes: [
    ...new Set(
      pass.writes.map(
        (write) =>
          resources[write.resource]?.name ?? `resource${write.resource}`,
      ),
    ),
  ],
});

/** Marks passes whose writes nothing reads as culled, and returns them. */
const cullPasses = (
  passes: PassEntry[],
  resources: ResourceEntry[],
): CulledPass[] => {
  const writersByResource: number[][] = resources.map(() => []);
  for (const pass of passes) {
    const written = new Set<number>();
    for (const write of pass.writes) written.add(write.resource);
    pass.refCount = written.size;
    for (const resource of written)
      writersByResource[resource]!.push(pass.index);
  }

  const unreferenced: number[] = [];
  for (const resource of resources) {
    if (resource.refCount === 0) unreferenced.push(resource.index);
  }
  while (unreferenced.length) {
    for (const writerIndex of writersByResource[unreferenced.pop()!]!) {
      releasePass(passes[writerIndex]!, resources, unreferenced);
    }
  }

  const culledPasses: CulledPass[] = [];
  for (const pass of passes) {
    pass.culled = pass.refCount === 0 && !pass.neverCull;
    if (pass.culled) culledPasses.push(toCulledPass(pass, resources));
  }
  return culledPasses;
};

const mergePasses = (live: PassEntry[]): PassEntry[][] => {
  const groups: PassEntry[][] = [];
  for (const pass of live) {
    const previousGroup = groups.at(-1);
    if (previousGroup && canMerge(previousGroup.at(-1)!, pass)) {
      previousGroup.push(pass);
    } else {
      groups.push([pass]);
    }
  }
  return groups;
};

const createResourceCompilations = (
  resources: ResourceEntry[],
): ResourceCompilation[] =>
  resources.map((entry) => ({
    entry,
    firstUse: -1,
    lastUse: -1,
    bytes: isTextureDescriptor(entry.descriptor)
      ? getTextureByteSize({
          ...entry.descriptor,
          mipLevelCount: ResourcePool.resolveMipLevelCount(entry.descriptor),
        })
      : 0,
    transient: false,
    // A resource read outside the graph has no pass to declare that read in,
    // and the only way to read a texture out there is to sample it — so the
    // usage has to come from the export itself. Covers persistent resources
    // too: `createTexture({ persistent: true })` exports by definition.
    usage:
      entry.usage |
      (entry.exported && entry.kind === "texture"
        ? GPUTextureUsage.TEXTURE_BINDING
        : 0),
    ...(entry.imported && { physical: entry.imported }),
  }));

const touchResource = (record: ResourceCompilation, group: number) => {
  if (record.firstUse === -1) record.firstUse = group;
  record.lastUse = group;
};

/** Lifetimes over the merged timeline. */
const updateLifetimes = (
  records: ResourceCompilation[],
  groups: PassEntry[][],
) => {
  for (let group = 0; group < groups.length; group++) {
    for (const pass of groups[group]!) {
      for (const read of pass.reads) touchResource(records[read]!, group);
      for (const write of pass.writes) {
        touchResource(records[write.resource]!, group);
      }
    }
  }
};

/** @internal */
export type PassAttachments = Pick<
  CompiledPass,
  "colorAttachments" | "depthStencilAttachment"
>;

/**
 * A group's attachments are the first sub-pass's (merging requires identity),
 * so ops are derived per group, not per declaration.
 */
const getPassAttachments = (
  head: PassEntry,
  group: number,
  records: ResourceCompilation[],
  writtenBefore: Set<string>,
): PassAttachments => {
  const getLoadStoreOps = (
    site: AttachmentSite,
    cleared: boolean,
  ): Pick<CompiledColorAttachment, "loadOp" | "storeOp"> => {
    const record = records[site.handle.index]!;
    const { entry } = record;
    const key = siteKey({
      resource: site.handle.index,
      layer: site.layer,
      level: site.level,
    });
    // First touch has no contents worth loading: clearing is cheaper than a
    // tile reload.
    const loadOp: GPULoadOp =
      !cleared && (writtenBefore.has(key) || entry.imported) ? "load" : "clear";

    // Stored only if something after this group can observe it.
    const storeOp: GPUStoreOp =
      entry.exported || entry.imported || record.lastUse > group
        ? "store"
        : "discard";

    writtenBefore.add(key);
    return { loadOp, storeOp };
  };

  const colorAttachments = head.colorAttachments.map(
    (attachment): CompiledColorAttachment => ({
      handle: attachment.handle,
      view: attachment.view,
      resolveTarget: attachment.resolveTarget,
      clearValue: attachment.clearValue,
      ...getLoadStoreOps(attachment, attachment.clearValue !== undefined),
    }),
  );

  const depth = head.depthStencilAttachment;
  const depthStencilAttachment: CompiledDepthStencilAttachment | undefined =
    depth && {
      handle: depth.handle,
      view: depth.view,
      depthClearValue: depth.depthClearValue,
      stencilClearValue: depth.stencilClearValue,
      ...getLoadStoreOps(depth, depth.depthClearValue !== undefined),
    };

  return depthStencilAttachment
    ? { colorAttachments, depthStencilAttachment }
    : { colorAttachments };
};

/**
 * Transient: whole life in one render pass, never sampled, copied or
 * exported.
 */
const markTransientAttachments = (records: ResourceCompilation[]) => {
  if (TRANSIENT_ATTACHMENT === undefined) return;
  for (const record of records) {
    const { entry } = record;
    record.transient =
      record.firstUse !== -1 &&
      !entry.imported &&
      !entry.exported &&
      entry.usage === GPUTextureUsage.RENDER_ATTACHMENT &&
      record.firstUse === record.lastUse;

    if (record.transient) record.usage |= TRANSIENT_ATTACHMENT;
  }
};

const isPooledTexture = (entry: ResourceEntry): boolean =>
  !entry.imported && !entry.persistent && entry.kind === "texture";

/** Returns the texture bytes it took from the pool. */
const acquireResource = (
  record: ResourceCompilation,
  pool: CompilePool,
): number => {
  const { entry } = record;
  if (entry.imported) return 0;

  const { descriptor } = entry;
  if (!isTextureDescriptor(descriptor)) {
    record.physical = pool.acquireBuffer(descriptor);
    return 0;
  }

  record.physical = entry.persistent
    ? pool.acquirePersistentTexture(entry.name, descriptor, record.usage)
    : pool.acquireTexture(descriptor, record.usage);
  return record.bytes;
};

/** Hands out physical resources by lifetime. Returns the peak texture bytes. */
const allocateResources = (
  records: ResourceCompilation[],
  groupCount: number,
  pool: CompilePool,
): number => {
  let liveBytes = 0;
  let peakBytes = 0;

  // Which resources come from the pool at each group, and go back after it.
  const acquireAt: ResourceCompilation[][] = Array.from(
    { length: groupCount },
    () => [],
  );
  const releaseAfter: ResourceCompilation[][] = Array.from(
    { length: groupCount },
    () => [],
  );
  for (const record of records) {
    if (record.firstUse === -1) continue;
    acquireAt[record.firstUse]!.push(record);
    releaseAfter[record.lastUse]!.push(record);
  }

  for (let group = 0; group < groupCount; group++) {
    for (const record of acquireAt[group]!) {
      liveBytes += acquireResource(record, pool);
      if (liveBytes > peakBytes) peakBytes = liveBytes;
    }

    for (const record of releaseAfter[group]!) {
      // Read after the graph finishes, so returning it now would let a later
      // pass overwrite what the caller is about to read.
      if (!isPooledTexture(record.entry) || record.entry.exported) continue;
      pool.releaseTexture(record.physical as GpuTexture);
      liveBytes -= record.bytes;
    }
  }

  return peakBytes;
};

/**
 * Released only after allocation: contents survive until something re-acquires
 * and draws into them, which cannot happen before the next frame's execute.
 */
const releaseExportedTextures = (
  records: ResourceCompilation[],
  pool: CompilePool,
) => {
  for (const { entry, physical } of records) {
    if (isPooledTexture(entry) && entry.exported && physical) {
      pool.releaseTexture(physical as GpuTexture);
    }
  }
};

const toCompiledResource = ({
  entry,
  firstUse,
  lastUse,
  bytes,
  transient,
  usage,
  physical,
}: ResourceCompilation): CompiledResource => ({
  index: entry.index,
  name: entry.name,
  kind: entry.kind,
  imported: !!entry.imported,
  descriptor: entry.descriptor,
  usage,
  transient,
  persistent: !!entry.persistent,
  culled: firstUse === -1,
  firstUse,
  lastUse,
  bytes,
  ...(physical && { physicalId: physical.id }),
});

/**
 * The attachment's own grid, so a pass writing mip N of a pyramid is told that
 * level's size rather than the texture's.
 */
const getPassViewport = (
  head: PassEntry,
  records: ResourceCompilation[],
): CompiledPass["viewport"] => {
  const first = head.colorAttachments[0] ?? head.depthStencilAttachment;
  if (!first) return [0, 0, 0, 0];

  const target = records[first.handle.index]!.entry.descriptor;
  if (!isTextureDescriptor(target)) return [0, 0, 0, 0];

  return [
    0,
    0,
    Math.max(1, target.width >> first.level),
    Math.max(1, target.height >> first.level),
  ];
};

const toCompiledPass = (
  group: PassEntry[],
  attachments: PassAttachments,
  records: ResourceCompilation[],
): CompiledPass => {
  const head = group[0]!;
  const reads = new Set<number>();
  const writes = new Set<number>();
  for (const pass of group) {
    for (const read of pass.reads) reads.add(read);
    for (const write of pass.writes) writes.add(write.resource);
  }

  return {
    name: head.name,
    label: group.map((pass) => pass.name).join(" + "),
    type: head.type,
    ...attachments,
    subPasses: group.map((pass) => ({
      name: pass.name,
      declarationIndex: pass.index,
    })),
    reads: [...reads],
    writes: [...writes],
    ...(head.renderView && { renderView: head.renderView }),
    viewport: getPassViewport(head, records),
  };
};

/** @internal */
export interface CompileOptions {
  debug?: boolean;
  /**
   * Mark single-pass attachments memoryless. See
   * `FrameGraph.transientAttachments`.
   */
  transientAttachments?: boolean;
}

/**
 * Turn the declared graph into an execution plan: cull, merge, derive
 * load/store ops and usage flags, then hand out physical resources by
 * lifetime.
 *
 * Declaration order is preserved: setup is sequential, so every dependency
 * already points backwards and no topological sort is needed.
 *
 * @internal
 */
export default function compile(
  state: GraphState,
  pool: CompilePool,
  options: CompileOptions = {},
): CompiledPlan {
  const { passes, resources } = state;

  const culledPasses = cullPasses(passes, resources);
  const live = passes.filter((pass) => !pass.culled);
  const groups = mergePasses(live);

  const records = createResourceCompilations(resources);
  updateLifetimes(records, groups);

  const writtenBefore = new Set<string>();
  const groupAttachments = groups.map((group, index) =>
    getPassAttachments(group[0]!, index, records, writtenBefore),
  );

  if (options.transientAttachments) markTransientAttachments(records);
  const peakBytes = allocateResources(records, groups.length, pool);
  releaseExportedTextures(records, pool);

  let naiveBytes = 0;
  for (const record of records) {
    if (record.firstUse !== -1 && !record.entry.imported) {
      naiveBytes += record.bytes;
    }
  }

  if (options.debug && culledPasses.length) {
    console.debug(
      NAMESPACE,
      "frame-graph",
      `culled ${culledPasses.length} pass(es):`,
      culledPasses
        .map(
          ({ name, writes }) => `${name} (nothing reads ${writes.join(", ")})`,
        )
        .join("; "),
    );
  }

  return {
    passes: groups.map((group, index) =>
      toCompiledPass(group, groupAttachments[index]!, records),
    ),
    resources: records.map(toCompiledResource),
    physical: records.map((record) => record.physical),
    culledPasses,
    stats: {
      declaredPasses: passes.length,
      culledPasses: culledPasses.length,
      mergedPasses: live.length - groups.length,
      peakBytes,
      naiveBytes,
    },
  };
}
