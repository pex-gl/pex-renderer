import { vec3 } from "pex-math";
import { aabb } from "pex-geom";

import type { Mat4 } from "pex-math";
import type {
  CameraComponentOptions,
  Entity,
  SortingMethods,
} from "../../types.js";

const TEMP_CENTER = vec3.create();
const viewDepths = new Map<Entity, number>();

const getViewDepth = (entity: Entity, viewMatrix: Mat4) => {
  const worldBounds = entity.transform?.worldBounds;
  if (!worldBounds || aabb.isEmpty(worldBounds)) return -Infinity;
  aabb.center(worldBounds, TEMP_CENTER);
  vec3.multMat4(TEMP_CENTER, viewMatrix);
  return TEMP_CENTER[2]!;
};

// [far, near]: the centre depth plus the half extents projected on view z.
const getViewDepthRange = (entity: Entity, viewMatrix: Mat4) => {
  const depth = getViewDepth(entity, viewMatrix);
  const [min, max] = entity.transform?.worldBounds ?? [];
  if (!Number.isFinite(depth) || !min || !max) return [depth, depth] as const;
  let radius = 0;
  for (let i = 0; i < 3; i++) {
    radius += (Math.abs(viewMatrix[2 + i * 4]!) * (max[i]! - min[i]!)) / 2;
  }
  return [depth - radius, depth + radius] as const;
};

const getRenderOrder = (entity: Entity) => entity.material?.renderOrder ?? 0;

/**
 * Cuts `sorted` (from sortEntities) where layers separate best: at renderOrder
 * changes first, then where the two sides are furthest apart in depth.
 */
export function getTransmissionLayers(
  sorted: Entity[],
  maxLayers: number,
  camera: CameraComponentOptions,
) {
  const ranges = sorted.map((entity) =>
    getViewDepthRange(entity, camera.viewMatrix!),
  );
  const nearestBefore: number[] = [];
  const farthestAfter: number[] = [];
  for (let i = 0, near = -Infinity; i < ranges.length; i++) {
    nearestBefore[i] = near = Math.max(near, ranges[i]![1]);
  }
  for (let i = ranges.length - 1, far = Infinity; i >= 0; i--) {
    farthestAfter[i] = far = Math.min(far, ranges[i]![0]);
  }

  const cuts = sorted
    .slice(1)
    .map((entity, i) => ({
      index: i + 1,
      orderChange: getRenderOrder(entity) !== getRenderOrder(sorted[i]!),
      // Negative when the two sides interleave in depth.
      separation: farthestAfter[i + 1]! - nearestBefore[i]!,
    }))
    .toSorted(
      (a, b) =>
        Number(b.orderChange) - Number(a.orderChange) ||
        b.separation - a.separation,
    )
    .slice(0, maxLayers - 1)
    .map(({ index }) => index)
    .toSorted((a, b) => a - b);
  return [0, ...cuts].map((start, i) =>
    sorted.slice(start, cuts[i] ?? sorted.length),
  );
}

export default (): SortingMethods => ({
  // Furthest first, so blended surfaces composite over what is behind them. A
  // copy: the input is shared with the view's other passes.
  sortEntities(entities: Entity[], camera: CameraComponentOptions) {
    for (const entity of entities) {
      viewDepths.set(entity, getViewDepth(entity, camera.viewMatrix!));
    }
    const sorted = entities.toSorted(
      (a, b) =>
        getRenderOrder(a) - getRenderOrder(b) ||
        viewDepths.get(a)! - viewDepths.get(b)!,
    );
    viewDepths.clear();
    return sorted;
  },
});
