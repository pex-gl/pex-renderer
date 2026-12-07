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
} from "../../frame-graph/types.js";
import { resolvePassFormat } from "./render-textures.js";

import type {
  ComputeCommand,
  ComputePipeline,
  RenderCommand,
  RenderPipeline,
} from "pex-gpu";
import type {
  CameraRenderView,
  RenderPipelineSystem,
  RenderViewContext,
  RenderViewPassMethods,
  SystemOptions,
} from "../../types.js";
import type { RenderTextures } from "./render-textures.js";
import type {
  PassDeclaration,
  PassUniforms,
  ResourceHandle,
  TextureViewHandle,
} from "../../frame-graph/index.js";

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

/** An output of {@link ComputePassOptions}, bound as a storage texture. */
export interface PassWrite extends PassOutput {
  binding: string;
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
  writes: PassWrite[];
  dispatch: ComputeCommand["dispatch"];
}

interface PassPipelineVariantBase {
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

const toResourceHandle = (texture: ResourceHandle | TextureViewHandle) =>
  isTextureViewHandle(texture) ? texture.handle : texture;

const getOutputLabel = (name: string, viewId: number, index: number) => {
  const suffix = index ? `[${index}]` : "";
  return `${name}${suffix}.${viewId}`;
};

const getPassTexture = (
  frameGraph: SystemOptions["frameGraph"],
  { renderView, textures }: PassScope,
  label: string,
  { texture, publish }: PassOutput,
): ResourceHandle | TextureViewHandle => {
  if (isResourceHandle(texture) || isTextureViewHandle(texture)) return texture;

  const {
    size = [renderView.viewport[2], renderView.viewport[3]],
    format,
    mipLevelCount = 1,
  } = texture;
  return frameGraph.createTexture({
    label,
    width: Math.max(1, Math.trunc(size[0]!)),
    height: Math.max(1, Math.trunc(size[1]!)),
    format:
      format ??
      resolvePassFormat(textures, {
        replacesColor: toPublishedNames(publish).includes("color"),
      }),
    mipLevelCount,
  });
};

/** At the mip level written, not the texture's base size. */
const getPassViewportSize = (
  frameGraph: SystemOptions["frameGraph"],
  renderView: CameraRenderView,
  texture: ResourceHandle | TextureViewHandle | undefined,
): number[] => {
  const descriptor = texture && frameGraph.describe(toResourceHandle(texture));
  if (!descriptor || !isTextureDescriptor(descriptor)) {
    return [renderView.viewport[2], renderView.viewport[3]];
  }
  const level = isTextureViewHandle(texture)
    ? (texture.descriptor.baseMipLevel ?? 0)
    : 0;
  return [
    Math.max(1, descriptor.width >> level),
    Math.max(1, descriptor.height >> level),
  ];
};

const publishOutputs = (
  textures: RenderTextures,
  outputs: Pick<PassOutput, "publish">[],
  handles: ResourceHandle[],
) => {
  for (const [index, { publish }] of outputs.entries()) {
    for (const name of toPublishedNames(publish)) {
      textures.set(name, handles[index]!);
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

/** The passes a render view declares through its context. */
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
  ): ResourceHandle[] {
    const { renderView, textures } = scope;
    const viewId = renderView.cameraEntity.id;

    const attachments = colorAttachments.map((attachment, index) =>
      getPassTexture(
        frameGraph,
        scope,
        getOutputLabel(name, viewId, index),
        attachment,
      ),
    );
    const handles = attachments.map(toResourceHandle);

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
    if (!frameGraph.addPass(declaration)) return handles;

    publishOutputs(textures, colorAttachments, handles);
    if (depthStencilAttachment) {
      publishOutputs(
        textures,
        [depthStencilAttachment],
        [toResourceHandle(depthStencilAttachment.texture)],
      );
    }
    return handles;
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
      writes,
      dispatch,
    }: ComputePassOptions,
  ): ResourceHandle[] {
    const { renderView, textures } = scope;
    const viewId = renderView.cameraEntity.id;

    const outputs = writes.map((write, index) =>
      getPassTexture(
        frameGraph,
        scope,
        getOutputLabel(name, viewId, index),
        write,
      ),
    );
    const handles = outputs.map(toResourceHandle);

    const pipeline = this.getPassPipeline(name, {
      compute,
      defines,
      constants,
    });

    const declared = frameGraph.addPass({
      name: `${name}.${viewId}`,
      type: "compute",
      // Several bindings may write views of one texture: one write each.
      writes: [...new Set(handles)],
      uniforms: {
        uPass: {
          viewportSize: getPassViewportSize(frameGraph, renderView, outputs[0]),
          time: this.time,
        },
        ...uniforms,
        ...Object.fromEntries(
          writes.map(({ binding }, index) => [binding, outputs[index]!]),
        ),
      },
      renderView,
      command: {
        label: name,
        pipeline: pipeline as ComputePipeline,
        dispatch,
      },
    });
    if (declared) publishOutputs(textures, writes, handles);

    return handles;
  },
});
