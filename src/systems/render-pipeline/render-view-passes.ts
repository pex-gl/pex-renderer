import { submit } from "pex-gpu";

import { compareStrings, definesKey, mapValues } from "../../utils.js";
import createFullscreenGeometry from "../../fullscreen-geometry.js";
import {
  GAUSSIAN_PYRAMID_RADIUS,
  GAUSSIAN_PYRAMID_SIGMA,
  gaussianBlurShader,
} from "../../shaders/gaussian-pyramid.js";
import { isTextureDescriptor } from "../../frame-graph/state.js";
import {
  isResourceHandle,
  isTextureViewHandle,
  toResourceHandle,
} from "../../frame-graph/handles.js";
import { resolvePassFormat } from "./render-textures.js";

import type {
  ComputeCommand,
  ComputePipeline,
  RenderCommand,
  RenderPipeline,
} from "pex-gpu";
import type { CameraRenderView, SystemOptions } from "../../types.js";
import type { RenderTextures } from "./render-textures.js";
import type {
  AccessDeclaration,
  PassDeclaration,
  PassUniforms,
  ResourceHandle,
  TextureDescriptor,
  TextureViewHandle,
} from "../../frame-graph/types.js";
import type {
  RenderPipelineSystem,
  RenderViewContext,
} from "./render-pipeline.js";

/** The members this module mixes into the render pipeline system. */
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

/**
 * A texture for the pass to allocate. `size` defaults to the viewport, `format`
 * to {@link resolvePassFormat}'s.
 */
export interface PassTextureDescriptor {
  size?: number[];
  format?: GPUTextureFormat;
  mipLevelCount?: number;
}

export type PassTexture =
  ResourceHandle | TextureViewHandle | PassTextureDescriptor;

export interface PassOutput {
  texture: PassTexture;
  /** Register names, such as `"dof.main"` or `"color"`. */
  publish?: string | string[] | undefined;
}

/** An output of {@link RenderPassOptions}, at `@location(index)`. */
export interface PassColorAttachment extends PassOutput {
  blend?: GPUBlendState;
  clearValue?: GPUColor;
}

export interface PassDepthStencilAttachment {
  texture: ResourceHandle | TextureViewHandle;
  depthClearValue?: number;
  publish?: PassOutput["publish"];
}

/**
 * A storage texture of {@link ComputePassOptions}.
 *
 * An allocated texture inheriting `"color"`'s display-referred `-srgb` format
 * is allocated without the suffix, since `-srgb` formats can't be storage: the
 * shader writes sRGB-encoded values (`encode(color, SRGB)`), and the `-srgb`
 * view is what is returned and published, so readers decode as before.
 */
export interface PassStorageTexture extends PassOutput {
  /** The WGSL variable name, as a `uniforms` key. */
  binding: string;
  /** Must match the WGSL declaration. `"write-only"` by default. */
  access?: GPUStorageTextureAccess;
}

/** A storage buffer of {@link ComputePassOptions}. */
export interface PassStorageBuffer {
  /** The WGSL variable name, as a `uniforms` key. */
  binding: string;
  buffer: ResourceHandle;
  /** Must match the WGSL declaration. `"storage"` by default. */
  type?: Exclude<GPUBufferBindingType, "uniform">;
}

export interface PassOptions {
  /** The full pass name, such as `"dof.main"`. The view id is appended. */
  name: string;
  defines?: Set<string>;
  /** WGSL `override` values. Part of the pipeline variant key. */
  constants?: Record<string, number | boolean>;
  uniforms?: PassUniforms;
}

/** One triangle covering the first attachment. */
export interface RenderPassOptions extends PassOptions {
  /** WGSL generator, same contract as the renderer shaders. */
  shader: (defines: Set<string>) => string;
  colorAttachments: PassColorAttachment[];
  depthStencilAttachment?: PassDepthStencilAttachment;
  depthWriteEnabled?: boolean;
  depthCompare?: GPUCompareFunction;
}

export interface ComputePassOptions extends PassOptions {
  /** WGSL generator, same contract as the renderer shaders. */
  compute: (defines: Set<string>) => string;
  storageTextures: PassStorageTexture[];
  storageBuffers?: PassStorageBuffer[];
  dispatch: ComputeCommand["dispatch"];
}

/** @internal */
export interface PassPipelineVariantBase {
  defines?: Set<string> | undefined;
  constants?: Record<string, number | boolean> | undefined;
}

export interface RenderPassPipelineVariant extends PassPipelineVariantBase {
  shader: RenderPassOptions["shader"];
  blend?: RenderPipeline["blend"] | undefined;
  depthWriteEnabled?: boolean | undefined;
  depthCompare?: GPUCompareFunction | undefined;
}

export interface ComputePassPipelineVariant extends PassPipelineVariantBase {
  compute: ComputePassOptions["compute"];
}

export type PassPipelineVariant =
  RenderPassPipelineVariant | ComputePassPipelineVariant;

export interface PassScope {
  renderView: CameraRenderView;
  textures: RenderTextures;
}

const NO_DEFINES = new Set<string>();

const constantsKey = (constants: Record<string, number | boolean>) =>
  Object.keys(constants)
    .toSorted(compareStrings)
    .map((key) => `${key}=${constants[key]}`)
    .join("|");

// Weak, so an effect module never loaded again is not held alive.
const programIds = new WeakMap<object, number>();
let nextProgramId = 0;
const programId = (program: object) =>
  programIds.getOrInsertComputed(program, () => nextProgramId++);

// Bounds the variants a dragged slider mints, well above the working set.
const PASS_PIPELINE_LIMIT = 128;

// The program is in the key: ssao's "ssao.main" switches generator on `type`.
const getVariantKey = (key: string, variant: PassPipelineVariant) => {
  const { defines = NO_DEFINES, constants = {} } = variant;
  const shared = `${key}|${definesKey(defines)}|${constantsKey(constants)}`;
  if ("compute" in variant) return `${shared}|${programId(variant.compute)}`;

  const { shader, blend, depthWriteEnabled = false, depthCompare } = variant;
  return `${shared}|${programId(shader)}|${depthWriteEnabled}|${depthCompare ?? ""}|${blend ? JSON.stringify(blend) : ""}`;
};

const createPassPipeline = (
  variant: PassPipelineVariant,
): RenderPipeline | ComputePipeline => {
  const { defines = NO_DEFINES, constants = {} } = variant;
  // GPUPipelineConstantValue is a double: coerce boolean overrides.
  const specialization = Object.keys(constants).length
    ? { constants: mapValues(constants, Number) }
    : {};

  if ("compute" in variant) {
    return { compute: variant.compute(defines), ...specialization };
  }

  const { shader, blend, depthWriteEnabled = false, depthCompare } = variant;
  const pipeline: RenderPipeline = {
    shader: shader(defines),
    depthWriteEnabled,
    ...specialization,
  };
  if (depthCompare) pipeline.depthCompare = depthCompare;
  if (blend) pipeline.blend = blend;
  return pipeline;
};

const toPublishedNames = (publish: PassOutput["publish"]): string[] => {
  if (publish === undefined) return [];
  return typeof publish === "string" ? [publish] : publish;
};

const getOutputLabel = (name: string, viewId: number, index: number) => {
  const suffix = index ? `[${index}]` : "";
  return `${name}${suffix}.${viewId}`;
};

const isPassTextureDescriptor = (
  texture: PassTexture,
): texture is PassTextureDescriptor =>
  !isResourceHandle(texture) && !isTextureViewHandle(texture);

const getPassTextureDescriptor = (
  { renderView, textures }: PassScope,
  label: string,
  descriptor: PassTextureDescriptor,
  publish: PassOutput["publish"],
): TextureDescriptor & { format: GPUTextureFormat } => {
  const {
    size = [renderView.viewport[2], renderView.viewport[3]],
    format,
    mipLevelCount = 1,
  } = descriptor;
  return {
    label,
    width: Math.max(1, Math.trunc(size[0]!)),
    height: Math.max(1, Math.trunc(size[1]!)),
    format:
      format ??
      resolvePassFormat(textures, {
        replacesColor: toPublishedNames(publish).includes("color"),
      }),
    mipLevelCount,
  };
};

/**
 * The texture a storage binding writes, and the form readers sample.
 *
 * @internal
 */
export interface StorageTextureBinding {
  bound: ResourceHandle | TextureViewHandle;
  output: ResourceHandle | TextureViewHandle;
}

const SRGB_SUFFIX = "-srgb";

const getStorageTextureBinding = (
  frameGraph: SystemOptions["frameGraph"],
  scope: PassScope,
  label: string,
  { texture, publish }: PassStorageTexture,
): StorageTextureBinding => {
  if (!isPassTextureDescriptor(texture)) {
    return { bound: texture, output: texture };
  }

  const descriptor = getPassTextureDescriptor(scope, label, texture, publish);
  const { format } = descriptor;
  if (!format.endsWith(SRGB_SUFFIX)) {
    const handle = frameGraph.createTexture(descriptor);
    return { bound: handle, output: handle };
  }

  const handle = frameGraph.createTexture({
    ...descriptor,
    format: format.slice(0, -SRGB_SUFFIX.length) as GPUTextureFormat,
    viewFormats: [format],
  });
  return {
    bound: handle,
    output: frameGraph.getTextureView(handle, { format }),
  };
};

/** The size of the level written, from the first attachment or storage texture. */
const getPassViewportSize = (
  frameGraph: SystemOptions["frameGraph"],
  renderView: CameraRenderView,
  texture: ResourceHandle | TextureViewHandle | undefined,
): number[] => {
  const descriptor = texture && frameGraph.describe(texture);
  return descriptor && isTextureDescriptor(descriptor)
    ? [descriptor.width, descriptor.height]
    : [renderView.viewport[2], renderView.viewport[3]];
};

const publishOutputs = (
  textures: RenderTextures,
  outputs: Pick<PassOutput, "publish">[],
  written: (ResourceHandle | TextureViewHandle)[],
) => {
  for (const [index, { publish }] of outputs.entries()) {
    for (const name of toPublishedNames(publish)) {
      textures.set(name, written[index]!);
    }
  }
};

const levelSize = (size: number, level: number) => Math.max(1, size >> level);

const BLUR_X = {
  axis: [1, 0],
  sigma: GAUSSIAN_PYRAMID_SIGMA,
  radius: GAUSSIAN_PYRAMID_RADIUS,
};
const BLUR_Y = { ...BLUR_X, axis: [0, 1] };

/**
 * Fill levels 1+ of `texture` from level 0 with a Gaussian pyramid: each level
 * is level N-1 blurred along x, then along y, downsampling as it goes. Unlike a
 * box mip chain, a level does not snap to a 2^N grid, so it doesn't look blocky
 * or shimmer as its content moves.
 *
 * `name` prefixes the pass names, which must be unique within the frame.
 *
 * Reference: Filament `PostProcessManager::generateGaussianMipmap`
 * https://github.com/google/filament/blob/main/filament/src/PostProcessManager.cpp
 */
export const declareGaussianPyramid = (
  { frameGraph, samplers, addRenderPass }: RenderViewContext,
  texture: ResourceHandle,
  name: string,
): void => {
  const descriptor = frameGraph.describe(texture);
  if (!descriptor || !isTextureDescriptor(descriptor)) return;

  // pex-gpu's default, so the scratch matches what `texture` was allocated as.
  const {
    width,
    height,
    format = "rgba8unorm",
    mipLevelCount = 1,
  } = descriptor;

  for (let level = 1; level < mipLevelCount; level++) {
    // Scratch at the destination's width: the x pass downsamples x only.
    const [blurredX] = addRenderPass({
      name: `${name}.blurX[${level}]`,
      shader: gaussianBlurShader,
      uniforms: {
        uTexture: frameGraph.getTextureView(texture, {
          baseMipLevel: level - 1,
        }),
        uTextureSampler: samplers.linear,
        uGaussianBlur: BLUR_X,
      },
      colorAttachments: [
        {
          texture: {
            size: [levelSize(width, level), levelSize(height, level - 1)],
            format,
          },
        },
      ],
    });

    addRenderPass({
      name: `${name}.blurY[${level}]`,
      shader: gaussianBlurShader,
      uniforms: {
        uTexture: blurredX!,
        uTextureSampler: samplers.linear,
        uGaussianBlur: BLUR_Y,
      },
      colorAttachments: [
        {
          texture: frameGraph.getTextureView(texture, { baseMipLevel: level }),
        },
      ],
    });
  }
};

/**
 * The passes a render view declares through its context.
 *
 * @internal
 */
export default ({
  ctx,
  frameGraph,
  // eslint-disable-next-line sonarjs/no-useless-intersection -- ThisType types `this`, it has no members by design
}: SystemOptions): RenderViewPassMethods & ThisType<RenderPipelineSystem> => ({
  fullscreen: createFullscreenGeometry(ctx),
  passPipelines: new Map<string, RenderPipeline | ComputePipeline>(),

  /** The fullscreen triangle, drawn by whatever the command asks for. */
  drawFullscreen(command: RenderCommand) {
    submit(ctx, {
      attributes: this.fullscreen.triangle.attributes,
      count: this.fullscreen.triangle.count,
      ...command,
    });
  },

  /**
   * One stable descriptor per variant: pex-gpu caches compiled pipelines in a
   * WeakMap keyed by descriptor, so evicting one here frees it.
   */
  getPassPipeline(key: string, variant: PassPipelineVariant) {
    const variantKey = getVariantKey(key, variant);

    const existing = this.passPipelines.get(variantKey);
    if (existing) {
      // Re-insert as most recently used: Map iterates in insertion order.
      this.passPipelines.delete(variantKey);
      this.passPipelines.set(variantKey, existing);
      return existing;
    }

    const pipeline = createPassPipeline(variant);
    this.passPipelines.set(variantKey, pipeline);
    if (this.passPipelines.size > PASS_PIPELINE_LIMIT) {
      const oldest = this.passPipelines.keys().next().value!;
      this.passPipelines.delete(oldest);
    }
    return pipeline;
  },

  /** {@link RenderViewContext.addRenderPass}. */
  addRenderPass(
    scope: PassScope,
    {
      name,
      shader,
      defines,
      constants,
      uniforms,
      colorAttachments,
      depthStencilAttachment,
      depthWriteEnabled,
      depthCompare,
    }: RenderPassOptions,
  ): (ResourceHandle | TextureViewHandle)[] {
    const { renderView, textures } = scope;
    const viewId = renderView.cameraEntity.id;

    const attachments = colorAttachments.map(({ texture, publish }, index) =>
      isPassTextureDescriptor(texture)
        ? frameGraph.createTexture(
            getPassTextureDescriptor(
              scope,
              getOutputLabel(name, viewId, index),
              texture,
              publish,
            ),
          )
        : texture,
    );

    const blend = colorAttachments.some((attachment) => attachment.blend)
      ? colorAttachments.map((attachment) => attachment.blend)
      : undefined;
    const pipeline = this.getPassPipeline(name, {
      shader,
      defines,
      constants,
      blend,
      depthWriteEnabled,
      depthCompare,
    });

    const declaration: PassDeclaration = {
      name: `${name}.${viewId}`,
      colorAttachments: attachments.map((texture, index) => {
        const { clearValue } = colorAttachments[index]!;
        return clearValue === undefined ? { texture } : { texture, clearValue };
      }),
      uniforms: {
        uPass: {
          viewportSize: getPassViewportSize(
            frameGraph,
            renderView,
            attachments[0] ?? depthStencilAttachment?.texture,
          ),
          time: this.time,
        },
        ...uniforms,
      },
      renderView,
      command: {
        label: name,
        pipeline: pipeline as RenderPipeline,
        attributes: this.fullscreen.triangle.attributes,
        count: this.fullscreen.triangle.count,
      },
    };
    if (depthStencilAttachment) {
      const { texture, depthClearValue } = depthStencilAttachment;
      declaration.depthStencilAttachment =
        depthClearValue === undefined
          ? { texture }
          : { texture, depthClearValue };
    }

    // Dropped by an override: nothing wrote them.
    if (!frameGraph.addPass(declaration)) return attachments;

    publishOutputs(textures, colorAttachments, attachments);
    if (depthStencilAttachment) {
      publishOutputs(
        textures,
        [depthStencilAttachment],
        [depthStencilAttachment.texture],
      );
    }
    return attachments;
  },

  /** {@link RenderViewContext.addComputePass}. */
  addComputePass(
    scope: PassScope,
    {
      name,
      compute,
      defines,
      constants,
      uniforms,
      storageTextures,
      storageBuffers = [],
      dispatch,
    }: ComputePassOptions,
  ): (ResourceHandle | TextureViewHandle)[] {
    const { renderView, textures } = scope;
    const viewId = renderView.cameraEntity.id;

    const bindings = storageTextures.map((storageTexture, index) =>
      getStorageTextureBinding(
        frameGraph,
        scope,
        getOutputLabel(name, viewId, index),
        storageTexture,
      ),
    );
    const handles = bindings.map(({ bound }) => toResourceHandle(bound));
    const isRead = (index: number) =>
      storageTextures[index]!.access === "read-only";

    // Several bindings may write levels of one texture: one write each.
    const writes = new Set(handles.filter((_, index) => !isRead(index)));
    // A level of a texture the pass also writes is ordered by that write, and
    // already flagged as storage by it.
    const reads: AccessDeclaration[] = [
      ...new Set(
        handles.filter((handle, index) => isRead(index) && !writes.has(handle)),
      ),
    ].map((handle) => ({ handle, usage: GPUTextureUsage.STORAGE_BINDING }));

    const storageUniforms: PassUniforms = {};
    storageTextures.forEach(({ binding }, index) => {
      storageUniforms[binding] = bindings[index]!.bound;
    });
    for (const { binding, buffer, type = "storage" } of storageBuffers) {
      storageUniforms[binding] = buffer;
      if (type === "storage") {
        writes.add(buffer);
      } else {
        reads.push({ handle: buffer, usage: GPUBufferUsage.STORAGE });
      }
    }

    const pipeline = this.getPassPipeline(name, {
      compute,
      defines,
      constants,
    });

    const declared = frameGraph.addPass({
      name: `${name}.${viewId}`,
      type: "compute",
      reads,
      writes: [...writes],
      uniforms: {
        uPass: {
          viewportSize: getPassViewportSize(
            frameGraph,
            renderView,
            bindings[0]?.bound,
          ),
          time: this.time,
        },
        ...uniforms,
        ...storageUniforms,
      },
      renderView,
      command: {
        label: name,
        pipeline: pipeline as ComputePipeline,
        dispatch,
      },
    });

    const outputs = bindings.map(({ output }) => output);
    if (declared) publishOutputs(textures, storageTextures, outputs);
    return outputs;
  },
});
