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

export default (): SortingMethods => ({
  // Furthest first, by the view-space depth of each entity's bounds centre, so
  // blended surfaces composite over what is behind them. A copy: the input is
  // shared with the view's other passes.
  sortEntities(entities: Entity[], camera: CameraComponentOptions) {
    for (const entity of entities) {
      viewDepths.set(entity, getViewDepth(entity, camera.viewMatrix!));
    }
    const sorted = entities.toSorted(
      (a, b) => viewDepths.get(a)! - viewDepths.get(b)!,
    );
    viewDepths.clear();
    return sorted;
  },
});
