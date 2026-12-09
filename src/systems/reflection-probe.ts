import { mat3, vec3 } from "pex-math";
import {
  submit,
  createTexture,
  createBuffer,
  createSampler,
  copyExternalImage,
} from "pex-gpu";

import { getEnvironmentRotation, getSkyboxEnvMap } from "../utils.js";
import {
  ROUGHNESS_LEVELS,
  SH_COEFFICIENT_COUNT,
  PREFILTER_SAMPLE_COUNT_DEFAULT,
  reflectionProbeSHShader,
  reflectionProbeEquirectToCubeShader,
  reflectionProbeDownsampleShader,
  reflectionProbePrefilterShader,
} from "../shaders/reflection-probe.js";

import type { Mat3, Mat4, Vec3 } from "pex-math";
import type { GpuBuffer, GpuTexture } from "pex-gpu";
import type { ResourceHandle } from "../frame-graph/types.js";
import type { SystemOptions, System, SystemDispose } from "../types.js";
import type { Entity, EntityId } from "../entity.js";
import type { ReflectionProbePrebakedData } from "../components/reflection-probe.js";

/**
 * Baked image-based lighting resources for a reflection probe entity. Field
 * naming follows the glTF `EXT_lights_image_based` vocabulary (specular
 * cubemap
 *
 * - Irradiance coefficients) so a future loader maps onto it directly.
 */
export interface ReflectionProbeCache {
  /** Prefiltered specular radiance cubemap (roughness mapped to mip level). */
  specularTexture: GpuTexture;
  /** L2 spherical harmonics diffuse irradiance coefficients (9 × vec4f). */
  irradianceCoefficients: GpuBuffer;
  /** Trilinear sampler for the specular cubemap. */
  sampler: GPUSampler;
  /**
   * Mip levels in specularTexture; drives the shader's roughness-to-lod
   * mapping.
   */
  roughnessLevels: number;
  /** Rotation applied to the sampled reflection/normal directions. */
  rotation?: Mat3 | undefined;
  /** Multiplier applied to the probe's indirect diffuse + specular output. */
  intensity?: number | undefined;
}

// Base cube face size; the prefiltered roughness levels are its mip chain.
const CUBEMAP_SIZE = 256;
// Full mip chain of the radiance cube — the pre-blurred source the prefilter
// samples from for filtered importance sampling.
const RADIANCE_MIP_COUNT = 1 + Math.floor(Math.log2(CUBEMAP_SIZE));
// Matches @workgroup_size(8, 8) in the compute shaders.
const WORKGROUP_SIZE = 8;

// Angular radius of the sun disc the analytic sky draws, from the
// sunAngularDiameterCos its shader uses (pex-shaders' sky chunk).
const SUN_ANGULAR_RADIUS = Math.acos(0.9999566769464484);
// Texels of slack around it when masking the disc out of the SH projection.
// Sampling is bilinear, so a hot texel reaches one texel out; two clears it
// with room for the disc landing off-centre within its own texel.
const SUN_MASK_TEXELS = 2;
// dot() can never exceed 1, so nothing is masked.
const NO_SUN_MASK = 2;
const NO_SUN_DIRECTION: Vec3 = [0, 1, 0];

/** @internal */
export type ComputePipeline = { compute: string; entryPoint: string };

/** @internal */
export interface ProbeCacheEntry {
  resources: ProbeResources;
  envMap: GpuTexture | null;
  /** Calibration the probe was last baked with; a change forces a rebake. */
  luminanceScale?: number;
  /** Identity of the pre-baked payload this cache entry was built from. */
  data?: ReflectionProbePrebakedData | undefined;
  /** A bake the graph has not run yet. Only the bake itself clears it. */
  needsBake?: boolean;
  /** Direction of the analytic sky's sun, masked out of the SH projection. */
  sunDirection?: Vec3;
  /** Cos of the masked cone's radius; NO_SUN_MASK when there is no sun. */
  sunCosCutoff?: number;
}

/** @internal */
export interface ProbeResources {
  specularTexture: ReturnType<typeof createTexture>;
  irradianceCoefficients: ReturnType<typeof createBuffer>;
  sampler: GPUSampler;
  /** Mip levels in specularTexture; forwarded to entity._reflectionProbe. */
  roughnessLevels: number;
}

/** Filters the scene's environment into image-based lighting. */
export interface ReflectionProbeSystem extends System {
  cache: Record<EntityId, ProbeCacheEntry>;
  debug: boolean;
  /** @internal */
  shPipeline: ComputePipeline | null;
  /** @internal */
  equirectToCubePipeline: ComputePipeline | null;
  /** @internal */
  downsamplePipeline: ComputePipeline | null;
  /** @internal */
  prefilterPipeline: ComputePipeline | null;
  /** @internal */
  envSampler: GPUSampler | null;
  /** @internal */
  createResources: () => ProbeResources;
  /** @internal */
  createPrebakedResources: (
    data: ReflectionProbePrebakedData,
  ) => ProbeResources;
  /** @internal */
  disposeResources: (resources: ProbeResources) => void;
  /** @internal */
  declareBake: (entity: Entity, cached: ProbeCacheEntry) => void;
  /** @internal */
  updateReflectionProbeEntity: (
    entity: Entity,
    envMap: GpuTexture,
    luminanceScale: number,
    sunPosition: Vec3 | undefined,
    dirty: boolean,
  ) => void;
  /** @internal */
  updatePrebakedReflectionProbeEntity: (entity: Entity) => void;
  /** @internal */
  declareReflectionProbes: (entities: Entity[]) => boolean;
  /** @internal */
  updateRotation: (entity: Entity, modelMatrix: Mat4 | undefined) => void;
  dispose: SystemDispose;
}

/**
 * Filters the scene's environment (a skybox's user envMap or its analytic
 * `_skyTexture`, both equirectangular HDR) into image-based lighting, entirely
 * in compute:
 *
 * - Diffuse irradiance projected into L2 spherical harmonics (9 coefficients)
 * - Specular radiance prefiltered into a native cubemap mip chain (split-sum)
 *
 * Adds to reflectionProbe components:
 *
 * - "_reflectionProbe": `{ specularTexture, irradianceCoefficients, sampler }`
 *   consumed by the standard renderer's `USE_REFLECTION_PROBES` bindings.
 *
 * `update` is CPU only. `declareReflectionProbes` records the probe's outputs
 * and its bake into the frame's graph, once per frame rather than per camera.
 */
export default ({ ctx, frameGraph }: SystemOptions): ReflectionProbeSystem => ({
  type: "reflection-probe-system",
  cache: {},
  debug: false,
  shPipeline: null,
  equirectToCubePipeline: null,
  downsamplePipeline: null,
  prefilterPipeline: null,
  envSampler: null,

  createResources(): ProbeResources {
    const specularTexture = createTexture(ctx, {
      label: "reflectionProbeSpecularCubemap",
      width: CUBEMAP_SIZE,
      height: CUBEMAP_SIZE,
      depth: 6,
      viewDimension: "cube",
      mipLevelCount: ROUGHNESS_LEVELS,
      format: "rgba16float",
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.STORAGE_BINDING |
        GPUTextureUsage.COPY_DST,
    });

    // 9 vec4f: array<vec3f> has a 16-byte std430 stride, so coefficients are
    // stored (and declared in WGSL) as vec4f with an unused w.
    const irradianceCoefficients = createBuffer(ctx, {
      label: "reflectionProbeIrradianceCoefficients",
      usage: "storage",
      size: SH_COEFFICIENT_COUNT * 4 * Float32Array.BYTES_PER_ELEMENT,
    });

    // Trilinear so roughness interpolates smoothly across prefiltered mips.
    const sampler = createSampler(ctx, {
      filter: "linear",
      addressMode: "clamp-to-edge",
    });

    return {
      specularTexture,
      irradianceCoefficients,
      sampler,
      roughnessLevels: ROUGHNESS_LEVELS,
    };
  },

  /**
   * Builds probe resources from pre-baked IBL data (e.g. a glTF
   * `EXT_lights_image_based` light): uploads the file's specular mips and SH
   * coefficients as-is, with no compute-shader bake pass. The mip count comes
   * from the data itself rather than the fixed ROUGHNESS_LEVELS constant, so
   * the specular cubemap's own size is what the shader is told to sample
   * against (see systems/renderer/standard.ts's ROUGHNESS_LEVELS override).
   */
  createPrebakedResources(data: ReflectionProbePrebakedData): ProbeResources {
    const roughnessLevels = data.specularImages.length;

    const specularTexture = createTexture(ctx, {
      label: "reflectionProbeSpecularCubemapPrebaked",
      width: data.specularImageSize,
      height: data.specularImageSize,
      depth: 6,
      viewDimension: "cube",
      mipLevelCount: roughnessLevels,
      // Assumes LDR (non-float) source images, matching the glTF-IBL-Sampler
      // tool's default PNG output for EXT_lights_image_based.
      format: "rgba8unorm",
      // copyExternalImageToTexture (see copyExternalImage below) requires
      // RENDER_ATTACHMENT on the destination in addition to COPY_DST.
      usage:
        GPUTextureUsage.TEXTURE_BINDING |
        GPUTextureUsage.COPY_DST |
        GPUTextureUsage.RENDER_ATTACHMENT,
    });
    for (let level = 0; level < roughnessLevels; level++) {
      const faces = data.specularImages[level]!;
      // Each level's images are already sized for that level — copyExternalImage
      // defaults to shrinking the source by 2^mipLevel (for the common case of
      // reusing one full-res source across levels), which would double-shrink
      // these; pass the level's actual size to override that.
      const faceSize = Math.max(1, data.specularImageSize >> level);
      for (let face = 0; face < faces.length; face++) {
        copyExternalImage(ctx, specularTexture, faces[face]!, {
          origin: [0, 0, face],
          mipLevel: level,
          width: faceSize,
          height: faceSize,
          // glTF-IBL-Sampler bakes EXT_lights_image_based faces for the WebGL
          // reference viewer's bottom-left texture origin; WebGPU's is top-left.
          flipY: true,
        });
      }
    }

    // 9 vec4f: array<vec3f> has a 16-byte std430 stride (see createResources).
    const irradianceData = new Float32Array(SH_COEFFICIENT_COUNT * 4);
    for (let i = 0; i < SH_COEFFICIENT_COUNT; i++) {
      const [r = 0, g = 0, b = 0] = data.irradianceCoefficients[i] ?? [];
      irradianceData[i * 4] = r;
      irradianceData[i * 4 + 1] = g;
      irradianceData[i * 4 + 2] = b;
    }
    const irradianceCoefficients = createBuffer(ctx, {
      label: "reflectionProbeIrradianceCoefficientsPrebaked",
      usage: "storage",
      data: irradianceData,
    });

    const sampler = createSampler(ctx, {
      filter: "linear",
      addressMode: "clamp-to-edge",
    });

    return {
      specularTexture,
      irradianceCoefficients,
      sampler,
      roughnessLevels,
    };
  },

  disposeResources(resources: ProbeResources) {
    resources.specularTexture.dispose();
    resources.irradianceCoefficients.dispose();
  },

  /**
   * Records one probe's bake into this frame's graph: SH projection, the
   * radiance pyramid, and the GGX prefilter of every roughness level.
   */
  declareBake(entity: Entity, cached: ProbeCacheEntry) {
    const { resources, envMap } = cached;
    const luminanceScale = cached.luminanceScale ?? 1;

    const shPipeline = (this.shPipeline ||= {
      compute: reflectionProbeSHShader(),
      entryPoint: "computeMain",
    });
    const equirectToCubePipeline = (this.equirectToCubePipeline ||= {
      compute: reflectionProbeEquirectToCubeShader(),
      entryPoint: "computeMain",
    });
    const downsamplePipeline = (this.downsamplePipeline ||= {
      compute: reflectionProbeDownsampleShader(),
      entryPoint: "computeMain",
    });
    const prefilterPipeline = (this.prefilterPipeline ||= {
      compute: reflectionProbePrefilterShader(),
      entryPoint: "computeMain",
    });
    const envSampler = (this.envSampler ||= createSampler(ctx, {
      filter: "linear",
      addressModeU: "repeat",
      addressModeV: "clamp-to-edge",
    }));

    const scope = entity.id;
    // Imported, not graph-owned: these outlive the bake that fills them, and
    // the renderers bind them straight off the component. Importing is interned
    // per frame, so the render pipeline reaches the same nodes when it declares
    // the scene passes' reads.
    const specular = frameGraph.importTexture(
      resources.specularTexture,
      `reflectionProbeSpecular.${scope}`,
    );
    const irradiance = frameGraph.importBuffer(
      resources.irradianceCoefficients,
      `reflectionProbeIrradiance.${scope}`,
    );
    const environment = frameGraph.importTexture(
      envMap!,
      `reflectionProbeEnvMap.${scope}`,
    );

    // Box-filtered mip pyramid of the environment, sampled per GGX sample at the
    // mip matching its solid angle (filtered importance sampling). Graph-owned
    // rather than imported: it lives only for the length of a bake, so the pool
    // reclaims it once the probe settles.
    const radiance = frameGraph.createTexture({
      label: `reflectionProbeRadiance.${scope}`,
      width: CUBEMAP_SIZE,
      height: CUBEMAP_SIZE,
      depth: 6,
      viewDimension: "cube",
      mipLevelCount: RADIANCE_MIP_COUNT,
      format: "rgba16float",
    });

    const dispatch2d = (faceSize: number): [number, number, number] => {
      const groups = Math.ceil(faceSize / WORKGROUP_SIZE);
      return [groups, groups, 6];
    };

    // All six faces of one mip, write-only: what a single dispatch covers.
    const getStorageView = (handle: ResourceHandle, level: number) =>
      frameGraph.getTextureView(handle, {
        dimension: "2d-array",
        baseMipLevel: level,
      });

    // Diffuse: project the environment into L2 SH (single workgroup reduction).
    frameGraph.addPass({
      name: `reflectionProbeSH.${scope}`,
      type: "compute",
      writes: [irradiance],
      uniforms: {
        uEnvMap: environment,
        uEnvMapSampler: envSampler,
        uParams: {
          luminanceScale,
          sunCosCutoff: cached.sunCosCutoff ?? NO_SUN_MASK,
          sunDirection: cached.sunDirection ?? NO_SUN_DIRECTION,
        },
        uIrradianceCoefficients: irradiance,
      },
      command: { pipeline: shPipeline, dispatch: 1 },
    });

    // Radiance cube mip 0 from the equirect environment.
    frameGraph.addPass({
      name: `reflectionProbeEquirectToCube.${scope}`,
      type: "compute",
      writes: [radiance],
      uniforms: {
        uEnvMap: environment,
        uEnvMapSampler: envSampler,
        uParams: { faceSize: CUBEMAP_SIZE, luminanceScale },
        uOutput: getStorageView(radiance, 0),
      },
      command: {
        pipeline: equirectToCubePipeline,
        dispatch: dispatch2d(CUBEMAP_SIZE),
      },
    });

    for (let level = 1; level < RADIANCE_MIP_COUNT; level++) {
      const faceSize = CUBEMAP_SIZE >> level;
      frameGraph.addPass({
        name: `reflectionProbeDownsample${level}.${scope}`,
        type: "compute",
        // Samples level - 1 while writing level: ordered by the
        // write-after-write edge to the level before, and the implicit barrier
        // between two compute passes.
        writes: [radiance],
        uniforms: {
          uParams: { faceSize },
          uSource: frameGraph.getTextureView(radiance, {
            dimension: "cube",
            baseMipLevel: level - 1,
          }),
          uSourceSampler: resources.sampler,
          uOutput: getStorageView(radiance, level),
        },
        command: {
          pipeline: downsamplePipeline,
          dispatch: dispatch2d(faceSize),
        },
      });
    }

    // Specular: GGX-prefilter one roughness level per pass from the radiance cube.
    for (let level = 0; level < ROUGHNESS_LEVELS; level++) {
      const faceSize = CUBEMAP_SIZE >> level;
      const isLastLevel = level === ROUGHNESS_LEVELS - 1;

      frameGraph.addPass({
        name: `reflectionProbePrefilter${level}.${scope}`,
        type: "compute",
        writes: [specular],
        uniforms: {
          uRadianceCube: radiance,
          uRadianceCubeSampler: resources.sampler,
          uParams: {
            faceSize,
            roughness: level / (ROUGHNESS_LEVELS - 1),
            sampleCount: PREFILTER_SAMPLE_COUNT_DEFAULT,
            cubeResolution: CUBEMAP_SIZE,
          },
          uOutput: getStorageView(specular, level),
        },
        execute: ({ uniforms, timestampWrites }) => {
          submit(ctx, {
            label: `reflectionProbePrefilterCmd${level}`,
            pipeline: prefilterPipeline,
            uniforms,
            dispatch: dispatch2d(faceSize),
            ...(timestampWrites && {
              pass: {
                label: `reflectionProbePrefilter${level}.${scope}`,
                timestampWrites,
              },
            }),
          });

          // Cleared on the last level, not at declaration: a bake that never
          // runs stays pending rather than being lost.
          if (isLastLevel) cached.needsBake = false;
        },
      });
    }
  },

  updateReflectionProbeEntity(
    entity: Entity,
    envMap: GpuTexture,
    luminanceScale: number,
    sunPosition: Vec3 | undefined,
    dirty: boolean,
  ) {
    let cached = this.cache[entity.id];
    // A cache entry with `data` set came from createPrebakedResources(): its
    // specular cubemap carries the file's mip count and format, so rebuild
    // rather than bake into it.
    if (!cached || cached.data !== undefined) {
      if (cached) this.disposeResources(cached.resources);
      const resources = this.createResources();
      cached = this.cache[entity.id] = { resources, envMap: null };
      entity._reflectionProbe = {
        specularTexture: resources.specularTexture,
        irradianceCoefficients: resources.irradianceCoefficients,
        sampler: resources.sampler,
        roughnessLevels: resources.roughnessLevels,
      };
      dirty = true;
    }

    if (cached.envMap !== envMap) {
      cached.envMap = envMap;
      dirty = true;
    }

    // The calibration is baked into the SH + radiance cube (v6 filters the raw
    // env map rather than re-rendering the exposed skybox, as v5 did), so a
    // change has to rebake for lit materials to track it.
    if (cached.luminanceScale !== luminanceScale) {
      cached.luminanceScale = luminanceScale;
      dirty = true;
    }

    // Tracks the sky it is baked from rather than forcing a rebake of its own:
    // the sun only moves by the sky being redrawn, which already dirties this.
    cached.sunDirection ??= vec3.create();
    if (sunPosition) {
      vec3.normalize(vec3.set(cached.sunDirection, sunPosition));
      cached.sunCosCutoff = Math.cos(
        SUN_ANGULAR_RADIUS + (SUN_MASK_TEXELS * Math.PI) / envMap.height,
      );
    } else {
      cached.sunCosCutoff = NO_SUN_MASK;
    }

    // `dirty` is the input; `needsBake` is the pending work only the bake
    // clears.
    if (!dirty) return;
    entity.reflectionProbe!.dirty = false;
    cached.needsBake = true;
  },

  /**
   * Pre-baked path (e.g. glTF `EXT_lights_image_based`): uploads once per
   * distinct `data` payload and otherwise leaves entity._reflectionProbe
   * untouched — never matched against a skybox, so it can't be overwritten by
   * the bake path even if an unrelated skybox+reflectionProbe pair exists
   * elsewhere in the scene.
   */
  updatePrebakedReflectionProbeEntity(entity: Entity) {
    const { data } = entity.reflectionProbe!;
    const cached = this.cache[entity.id];

    if (!cached || cached.data !== data) {
      if (cached) this.disposeResources(cached.resources);
      const resources = this.createPrebakedResources(data!);
      this.cache[entity.id] = { resources, envMap: null, data };

      entity._reflectionProbe = {
        specularTexture: resources.specularTexture,
        irradianceCoefficients: resources.irradianceCoefficients,
        sampler: resources.sampler,
        roughnessLevels: resources.roughnessLevels,
        intensity: data!.intensity,
      };
    }

    entity.reflectionProbe!.dirty = false;
  },

  update(entities: Entity[]) {
    const skyboxEntities = entities.filter((e) => e.skybox);

    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i]!;
      if (!entity.reflectionProbe) continue;

      if (entity.reflectionProbe.data) {
        this.updatePrebakedReflectionProbeEntity(entity);
      } else {
        const skyboxEntity = skyboxEntities.find(
          (s) => !entity._layer || entity._layer == s._layer,
        );
        if (!skyboxEntity) continue;

        const skybox = skyboxEntity.skybox!;
        const envMap = getSkyboxEnvMap(skybox);
        if (!envMap) continue;

        // Rebake when the user marks the probe dirty or the sky is about to.
        this.updateReflectionProbeEntity(
          entity,
          envMap,
          skybox._luminanceScale ?? 1,
          // A user envMap hides the analytic sky, and nothing says where its
          // sun is, so only the generated sky gets its disc masked.
          skybox.envMap ? undefined : skybox.sunPosition,
          !!entity.reflectionProbe.dirty || !!skybox._skyTextureChanged,
        );
      }

      this.updateRotation(entity, entity._transform?.modelMatrix);
    }
  },

  /**
   * Records every probe's outputs into this frame's graph, and the bake for
   * those whose environment changed under them.
   *
   * Returns whether a bake was declared.
   */
  declareReflectionProbes(entities: Entity[]): boolean {
    let declared = false;
    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i]!;
      const cached = this.cache[entity.id];

      // A pre-baked probe never bakes: `update` uploaded its data and there is
      // nothing to filter.
      if (!entity.reflectionProbe || !cached?.needsBake || !cached.envMap) {
        continue;
      }
      this.declareBake(entity, cached);
      declared = true;
    }
    return declared;
  },

  updateRotation(entity: Entity, modelMatrix: Mat4 | undefined) {
    const probe = entity._reflectionProbe;
    if (!probe) return;
    probe.rotation = getEnvironmentRotation(
      probe.rotation ?? mat3.create(),
      modelMatrix,
    );
  },

  dispose(entities?: Entity[]) {
    if (entities) {
      for (let i = 0; i < entities.length; i++) {
        const entity = entities[i]!;
        const cached = this.cache[entity.id];
        if (cached) {
          this.disposeResources(cached.resources);
          delete this.cache[entity.id];
        }
      }
    } else {
      this.cache = {};
    }
  },
});
