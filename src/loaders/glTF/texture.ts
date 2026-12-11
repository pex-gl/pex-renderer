import { loadImage, loadBlob, loadArrayBuffer } from "pex-io";
import { createTexture, createSampler } from "pex-gpu";

import { isBase64 } from "./io.js";

import type * as GLTF from "types-gltf";
import type {
  EXT_texture_webp,
  KHR_texture_basisu,
  KHR_texture_transform,
} from "types-gltf/extensions";
import type { GpuContext, GpuTexture } from "pex-gpu";
import type { ResolvedGltf, ResolvedImage } from "./types.js";
import type { MaterialTexture } from "../../components/material.js";

// https://developer.mozilla.org/en-US/docs/Web/API/WebGL_API/Constants#Textures
const GL_NEAREST = 9728;
const GL_NEAREST_MIPMAP_NEAREST = 9984;
const GL_LINEAR_MIPMAP_NEAREST = 9985;
const GL_NEAREST_MIPMAP_LINEAR = 9986;
const GL_CLAMP_TO_EDGE = 33_071;
const GL_MIRRORED_REPEAT = 33_648;

const loadImageBitmap = async (blob: Blob) =>
  await createImageBitmap(blob, {
    premultiplyAlpha: "none",
    colorSpaceConversion: "none",
  });

// pex-io's generated ImageOptions type only declares `url` (its JSDoc "rest of
// HTMLImageElement properties" spread doesn't survive TS generation) — cast to
// pass crossOrigin, which loadImage does forward at runtime.
const loadCrossOriginImage = (url: string) =>
  loadImage({ url, crossOrigin: "anonymous" } as unknown as Parameters<
    typeof loadImage
  >[0]);

// https://github.com/KhronosGroup/glTF/blob/main/specification/2.0/schema/sampler.schema.json
function magFilterToWebGPU(glFilter?: number): GPUFilterMode {
  return glFilter === GL_NEAREST ? "nearest" : "linear";
}

function minFilterToWebGPU(glFilter?: number): {
  minFilter: GPUFilterMode;
  mipmapFilter: GPUFilterMode;
  hasMipmap: boolean;
} {
  switch (glFilter) {
    case GL_NEAREST:
      return {
        minFilter: "nearest",
        mipmapFilter: "nearest",
        hasMipmap: false,
      };
    case GL_NEAREST_MIPMAP_NEAREST:
      return { minFilter: "nearest", mipmapFilter: "nearest", hasMipmap: true };
    case GL_LINEAR_MIPMAP_NEAREST:
      return { minFilter: "linear", mipmapFilter: "nearest", hasMipmap: true };
    case GL_NEAREST_MIPMAP_LINEAR:
      return { minFilter: "nearest", mipmapFilter: "linear", hasMipmap: true };
    default:
      // LINEAR, LINEAR_MIPMAP_LINEAR, and glTF's own default (unspecified).
      return { minFilter: "linear", mipmapFilter: "linear", hasMipmap: true };
  }
}

function wrapToWebGPU(glWrap?: number): GPUAddressMode {
  switch (glWrap) {
    case GL_CLAMP_TO_EDGE:
      return "clamp-to-edge";
    case GL_MIRRORED_REPEAT:
      return "mirror-repeat";
    default:
      return "repeat";
  }
}

const KTX2_MIME = "image/ktx2";

const isKtx2 = (image: GLTF.Image): boolean =>
  image.mimeType === KTX2_MIME ||
  (typeof image.uri === "string" &&
    image.uri.split("?", 1)[0]!.endsWith(".ktx2"));

/** @internal */
export interface ResolveImagesOptions {
  basePath?: string | undefined;
  supportImageBitmap?: boolean;
  /**
   * Required to transcode KHR_texture_basisu images, which needs the device's
   * compressed-texture features.
   */
  ctx?: GpuContext;
}

/**
 * Decodes every glTF image (bufferView-embedded, data URI, or external file)
 * into `image._img`, ready for texture upload.
 * https://github.com/KhronosGroup/glTF/blob/main/specification/2.0/schema/image.schema.json
 *
 * @internal
 */
export async function resolveImages(
  json: ResolvedGltf,
  options: ResolveImagesOptions,
): Promise<void> {
  if (!json.images) return;

  const bufferViews = json.bufferViews ?? [];
  const buffers = json.buffers ?? [];

  await Promise.all(
    json.images.map(async (image: ResolvedImage) => {
      // KHR_texture_basisu payloads are not decodable images: transcode them to
      // a compressed mip chain here, where async work is allowed, and let
      // resolveTexture upload it synchronously like every other image.
      if (isKtx2(image)) {
        if (!options.ctx) {
          console.warn(
            "glTF loader: KHR_texture_basisu image skipped (resolveImages needs a ctx to pick a transcode target).",
          );
          return;
        }
        const buffer =
          image.bufferView === undefined
            ? await loadArrayBuffer(
                decodeURIComponent([options.basePath, image.uri].join("/")),
              )
            : bufferViews[image.bufferView]!._data;
        const { transcodeKtx2 } = await import("pex-loaders");
        image._ktx2 = await transcodeKtx2(options.ctx, buffer);
        return;
      }

      if (image.bufferView !== undefined) {
        const bufferView = bufferViews[image.bufferView]!;
        bufferView.byteOffset = bufferView.byteOffset || 0;
        const buffer = buffers[bufferView.buffer]!;
        const data = buffer._data.slice(
          bufferView.byteOffset,
          bufferView.byteOffset + bufferView.byteLength,
        );
        const blob = new Blob([data], { type: image.mimeType ?? "" });
        image._img = options.supportImageBitmap
          ? await loadImageBitmap(blob)
          : await loadCrossOriginImage(URL.createObjectURL(blob));
      } else if (image.uri !== undefined && isBase64(image.uri)) {
        image._img = await loadCrossOriginImage(image.uri);
      } else {
        const url = decodeURIComponent([options.basePath, image.uri].join("/"));
        image._img = options.supportImageBitmap
          ? await loadImageBitmap(await loadBlob(url, { mode: "cors" }))
          : await loadCrossOriginImage(url);
      }
    }),
  );
}

/**
 * Picks the image a texture should load from.
 *
 * Extensions each nominate their own image, replacing `texture.source` — which
 * a required extension may omit entirely, since there is then no fallback to
 * describe. KHR_texture_basisu wins over EXT_texture_webp when both are
 * present: it stays GPU-compressed, where webp decodes to RGBA like any other
 * image.
 */
function resolveTextureSource(texture: GLTF.Texture): number | undefined {
  const basisu = texture.extensions?.KHR_texture_basisu as
    KHR_texture_basisu.Texture | undefined;
  const webp = texture.extensions?.EXT_texture_webp as
    EXT_texture_webp.GlTF | undefined;

  return basisu?.source ?? webp?.source ?? texture.source;
}

/**
 * A transcoded KTX2 carries its own format and mip chain: the container's
 * transfer function decides sRGB, so `pixelFormat` does not apply, and the
 * levels are uploaded rather than generated (compressed formats cannot be
 * rendered into).
 */
function createImageTexture(
  ctx: GpuContext,
  image: ResolvedImage,
  pixelFormat: GPUTextureFormat,
  samplerDef: GLTF.Sampler | undefined,
): GpuTexture | undefined {
  const label = image.uri || image.name || "glTF image";
  const { _ktx2: ktx2, _img: decoded } = image;

  if (ktx2) {
    return createTexture(ctx, {
      label,
      width: ktx2.width,
      height: ktx2.height,
      format: ktx2.format,
      mipLevels: ktx2.levels.map((level) => level.data),
    });
  }
  if (decoded) {
    return createTexture(ctx, {
      label,
      data: decoded,
      format: pixelFormat,
      mipmap: minFilterToWebGPU(samplerDef?.minFilter).hasMipmap,
    });
  }
  return undefined;
}

function createTextureSampler(
  ctx: GpuContext,
  samplerDef: GLTF.Sampler | undefined,
): GPUSampler {
  const magFilter = magFilterToWebGPU(samplerDef?.magFilter);
  const { minFilter, mipmapFilter, hasMipmap } = minFilterToWebGPU(
    samplerDef?.minFilter,
  );
  // WebGPU requires magFilter/minFilter/mipmapFilter to all be "linear"
  // when maxAnisotropy > 1 — a mixed nearest/linear sampler (common in
  // glTF test assets, e.g. BoxTextured) must skip it entirely.
  const allLinear =
    hasMipmap &&
    magFilter === "linear" &&
    minFilter === "linear" &&
    mipmapFilter === "linear";

  return createSampler(ctx, {
    magFilter,
    minFilter,
    mipmapFilter,
    addressModeU: wrapToWebGPU(samplerDef?.wrapS),
    addressModeV: wrapToWebGPU(samplerDef?.wrapT),
    ...(allLinear && { maxAnisotropy: 16 }),
  });
}

/**
 * Resolves a glTF textureInfo (`{ index, texCoord, extensions }`) into a
 * MaterialTexture: the GPU texture is uploaded once per glTF texture index and
 * cached on the texture object (`texture._tex`) — reused across every material
 * field that references it. If two fields reference the same texture index
 * requesting different pixelFormats (e.g. one sRGB, one linear), the first
 * requested format wins; this mirrors the previous WebGL loader's behavior.
 *
 * Returns undefined when no image source is usable, so the material simply
 * renders without that map rather than failing the whole load.
 * https://github.com/KhronosGroup/glTF/blob/main/specification/2.0/schema/textureInfo.schema.json
 *
 * @internal
 */
export function resolveTexture(
  materialTexture: GLTF.TextureInfo,
  gltf: ResolvedGltf,
  ctx: GpuContext,
  samplerCache: Map<number, GPUSampler>,
  pixelFormat: GPUTextureFormat = "rgba8unorm",
): MaterialTexture | undefined {
  const { textures = [], images = [], samplers } = gltf;
  const texture = textures[materialTexture.index]!;

  const source = resolveTextureSource(texture);
  if (source === undefined) {
    console.warn(
      `glTF loader: texture ${materialTexture.index} has no image source this loader supports (extensions: ${Object.keys(texture.extensions ?? {}).join(", ") || "none"}).`,
    );
    return undefined;
  }

  const image = images[source]!;
  const samplerDef =
    texture.sampler === undefined ? undefined : samplers?.[texture.sampler];
  if (!texture._tex) {
    const created = createImageTexture(ctx, image, pixelFormat, samplerDef);
    if (!created) {
      console.warn(
        `glTF loader: image ${source} was never decoded (a KHR_texture_basisu payload resolveImages had no ctx for, or a failed load).`,
      );
      return undefined;
    }
    texture._tex = created;

    if (texture.sampler !== undefined && !samplerCache.has(texture.sampler)) {
      samplerCache.set(texture.sampler, createTextureSampler(ctx, samplerDef));
    }
  }

  const sampler =
    texture.sampler === undefined
      ? undefined
      : samplerCache.get(texture.sampler);

  // https://github.com/KhronosGroup/glTF/blob/main/extensions/2.0/Khronos/KHR_texture_transform/schema/KHR_texture_transform.textureInfo.schema.json
  const textureTransform = materialTexture.extensions?.KHR_texture_transform as
    KHR_texture_transform.TextureInfo | undefined;
  const { texCoord } = materialTexture;

  if (texCoord || textureTransform || sampler) {
    return {
      texture: texture._tex,
      ...(sampler && { sampler }),
      ...textureTransform,
      // textureTransform.texCoord overrides the textureInfo's, per spec; the
      // renderer samples two UV sets, so anything beyond falls back to the first.
      texCoord: (textureTransform?.texCoord ?? texCoord) === 1 ? 1 : 0,
      // KHR_texture_transform's rotation is counter-clockwise looking at the UV
      // plane; base.ts's getTextureMatrix rotates the sampling coordinates the
      // other way round (its positive angle visually spins the sampled image
      // counter-clockwise, the opposite of rotating the UVs themselves
      // counter-clockwise) — negate here so a positive glTF rotation matches the
      // spec's visual result instead of spinning the texture backwards.
      ...(textureTransform?.rotation !== undefined && {
        rotation: -textureTransform.rotation,
      }),
    };
  }

  return texture._tex;
}
