import { vec3 } from "pex-math";
import { aabb } from "pex-geom";

import type { AABB } from "pex-geom";
import type { Mat4, Vec3 } from "pex-math";
import type { Entity } from "../../entity.js";
import type { CameraComponentOptions } from "../../components/camera.js";

/** The members this module mixes into the render pipeline system. */
export interface SortingMethods {
  sortEntities(entities: Entity[], camera: CameraComponentOptions): Entity[];
}

/** Transmissive entities sharing one grab, and the transparents over them. */
export interface TransmissionLayer {
  transmitted: Entity[];
  /** In front of `transmitted`, so the next layer's grab holds them. */
  transparents: Entity[];
}

/**
 * A view's transparents split around its transmission layers.
 *
 * @internal
 */
export interface TransmissionLayers {
  /** Behind every layer, drawn before any grab. */
  transparents: Entity[];
  layers: TransmissionLayer[];
}

/** @internal */
export interface DrawKey {
  renderOrder: number;
  /** World bounds of the entity's own geometry, undefined when unbounded. */
  bounds?: AABB | undefined;
  center: Vec3;
  /** View z of the bounds centre: lower is further. */
  depth: number;
  /** View z range of the bounds, empty (far +∞, near −∞) when unbounded. */
  far: number;
  near: number;
  /** Normalised device rectangle: minX, minY, maxX, maxY. */
  rect: number[];
}

// Reused across frames: only valid for the camera of the last sortEntities.
const drawKeys = new WeakMap<Entity, DrawKey>();

const TEMP_CORNERS = Array.from({ length: 8 }, () => vec3.create());

const setFullScreen = (rect: number[]) => {
  rect[0] = rect[1] = -Infinity;
  rect[2] = rect[3] = Infinity;
};

const setScreenRect = (rect: number[], bounds: AABB, m: Mat4) => {
  aabb.getCorners(bounds, TEMP_CORNERS);
  rect[0] = rect[1] = Infinity;
  rect[2] = rect[3] = -Infinity;
  for (let i = 0; i < TEMP_CORNERS.length; i++) {
    const corner = TEMP_CORNERS[i]!;
    const x = corner[0]!;
    const y = corner[1]!;
    const z = corner[2]!;
    const w = m[3]! * x + m[7]! * y + m[11]! * z + m[15]!;
    // Crossing the camera plane has no finite rectangle.
    if (w <= 0) return setFullScreen(rect);
    const ndcX = (m[0]! * x + m[4]! * y + m[8]! * z + m[12]!) / w;
    const ndcY = (m[1]! * x + m[5]! * y + m[9]! * z + m[13]!) / w;
    rect[0] = Math.min(rect[0], ndcX);
    rect[1] = Math.min(rect[1], ndcY);
    rect[2] = Math.max(rect[2], ndcX);
    rect[3] = Math.max(rect[3], ndcY);
  }
};

const updateDrawKey = (entity: Entity, camera: CameraComponentOptions) => {
  let key = drawKeys.get(entity);
  if (!key) {
    key = {
      renderOrder: 0,
      bounds: undefined,
      center: vec3.create(),
      depth: 0,
      far: 0,
      near: 0,
      rect: [0, 0, 0, 0],
    };
    drawKeys.set(entity, key);
  }
  key.renderOrder = entity.material?.renderOrder ?? 0;

  // Not transform.worldBounds: it includes the descendants' bounds.
  const bounds = entity._transform?.geometryWorldBounds;
  if (!bounds || aabb.isEmpty(bounds)) {
    key.bounds = undefined;
    key.depth = -Infinity;
    key.far = Infinity;
    key.near = -Infinity;
    setFullScreen(key.rect);
    return;
  }

  key.bounds = bounds;
  aabb.center(bounds, key.center);

  // Exact view z of the centre, and of the box projected on the view z axis.
  const viewMatrix = camera.viewMatrix!;
  const min = bounds[0]!;
  const max = bounds[1]!;
  let depth = viewMatrix[14]!;
  let radius = 0;
  for (let i = 0; i < 3; i++) {
    const row = viewMatrix[2 + i * 4]!;
    depth += row * key.center[i]!;
    radius += (Math.abs(row) * (max[i]! - min[i]!)) / 2;
  }
  key.depth = depth;
  key.far = depth - radius;
  key.near = depth + radius;
  setScreenRect(key.rect, bounds, camera._viewProjectionMatrix!);
};

// Two unbounded entities give NaN, which sorting treats as equal.
const compareDrawKeys = (a: DrawKey, b: DrawKey) =>
  a.renderOrder - b.renderOrder || a.depth - b.depth;

// Inside the glass' bounds counts as behind it whatever the view: drawn after,
// the glass' depth would hide it.
const isRefractedBy = (transparent: DrawKey, glass: DrawKey) =>
  compareDrawKeys(transparent, glass) < 0 ||
  (transparent.renderOrder === glass.renderOrder &&
    !!transparent.bounds &&
    !!glass.bounds &&
    aabb.containsPoint(glass.bounds, transparent.center));

const isOverlapping = (a: number[], b: number[]) =>
  a[0]! <= b[2]! && b[0]! <= a[2]! && a[1]! <= b[3]! && b[1]! <= a[3]!;

// Cut where the groups separate best: at renderOrder changes first, then where
// the two sides are furthest apart in depth.
const groupTransmitted = (transmitted: Entity[], maxGroups: number) => {
  const keys = transmitted.map((entity) => drawKeys.get(entity)!);
  const nearestBefore: number[] = [];
  const farthestAfter: number[] = [];
  for (let i = 0, near = -Infinity; i < keys.length; i++) {
    nearestBefore[i] = near = Math.max(near, keys[i]!.near);
  }
  for (let i = keys.length - 1, far = Infinity; i >= 0; i--) {
    farthestAfter[i] = far = Math.min(far, keys[i]!.far);
  }

  const cuts = keys
    .slice(1)
    .map((key, i) => {
      const before = nearestBefore[i]!;
      const after = farthestAfter[i + 1]!;
      return {
        index: i + 1,
        orderChange: key.renderOrder !== keys[i]!.renderOrder,
        // Negative when the sides interleave in depth. A side without bounds
        // has no depth to separate by.
        separation:
          Number.isFinite(before) && Number.isFinite(after)
            ? after - before
            : -Infinity,
      };
    })
    .toSorted(
      (a, b) =>
        Number(b.orderChange) - Number(a.orderChange) ||
        b.separation - a.separation,
    )
    .slice(0, Math.max(0, maxGroups - 1))
    .map(({ index }) => index)
    .toSorted((a, b) => a - b);
  return [0, ...cuts].map((start, i) =>
    transmitted.slice(start, cuts[i] ?? transmitted.length),
  );
};

/**
 * Splits `sorted` (from sortEntities) into at most `maxLayers` transmission
 * layers. A transparent entity follows the last layer before the first one
 * holding glass that refracts it on screen, so no other glass covers it. Those
 * behind every layer are returned apart, drawn before any grab.
 *
 * @internal
 */
export function getTransmissionLayers(
  sorted: Entity[],
  maxLayers: number,
): TransmissionLayers {
  const transparents: Entity[] = [];
  const transmitted: Entity[] = [];
  for (const entity of sorted) {
    (entity.material?.transmission ? transmitted : transparents).push(entity);
  }
  const layers: TransmissionLayer[] = transmitted.length
    ? groupTransmitted(transmitted, maxLayers).map((group) => ({
        transmitted: group,
        transparents: [],
      }))
    : [];

  const behind: Entity[] = [];
  for (const entity of transparents) {
    const key = drawKeys.get(entity)!;
    const index = layers.findIndex((layer) =>
      layer.transmitted.some((glass) => {
        const glassKey = drawKeys.get(glass)!;
        return (
          isRefractedBy(key, glassKey) && isOverlapping(key.rect, glassKey.rect)
        );
      }),
    );
    const before = index === -1 ? layers.at(-1) : layers[index - 1];
    (before?.transparents ?? behind).push(entity);
  }
  return { transparents: behind, layers };
}

/** @internal */
export default (): SortingMethods => ({
  // Furthest first, so blended surfaces composite over what is behind them. A
  // copy: the input is shared with the view's other passes.
  sortEntities(entities: Entity[], camera: CameraComponentOptions) {
    for (const entity of entities) updateDrawKey(entity, camera);
    return entities.toSorted((a, b) =>
      compareDrawKeys(drawKeys.get(a)!, drawKeys.get(b)!),
    );
  },
});
