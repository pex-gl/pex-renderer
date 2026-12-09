import { resolveTexture } from "../texture.js";

import type * as GLTF from "types-gltf";
import type { GpuContext } from "../../../types.js";
import type { ResolvedGltf, ResolvedMaterial } from "../types.js";

/** @internal */
export type Displacement = Pick<
  ResolvedMaterial,
  "displacementTexture" | "displacementScale" | "displacementMidlevel"
>;

/** @internal */
export interface PexMaterialsDisplacementExtension {
  displacementTexture: GLTF.TextureInfo;
  displacementScale?: number;
  displacementMidlevel?: number;
}

/** @internal */
export function resolveDisplacement(
  material: GLTF.Material,
  gltf: ResolvedGltf,
  ctx: GpuContext,
  samplerCache: Map<number, GPUSampler>,
): Displacement | null {
  const ext = material.extensions?.PEX_materials_displacement as
    PexMaterialsDisplacementExtension | undefined;
  if (!ext) return null;

  return {
    displacementTexture: resolveTexture(
      ext.displacementTexture,
      gltf,
      ctx,
      samplerCache,
    ),
    displacementScale: ext.displacementScale ?? 1,
    displacementMidlevel: ext.displacementMidlevel ?? 0.5,
  };
}
