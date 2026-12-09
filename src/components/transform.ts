import type { Mat4, Quat, Vec3 } from "pex-math";
import type { AABB } from "pex-geom";
import type { Entity } from "../entity.js";

export interface TransformComponentOptions {
  position?: Vec3;
  rotation?: Quat;
  scale?: Vec3;
  // Runtime, added by the transform system.
  parent?: TransformComponent | undefined;
  entity?: Entity;
  depth?: number;
  worldBounds?: AABB;
  worldPosition?: Vec3;
  modelMatrix?: Mat4;
  dirty?: boolean;
  aabbDirty?: boolean;
}

/** A transform component: its options, with the factory defaults applied. */
export type TransformComponent = TransformComponentOptions &
  Required<Pick<TransformComponentOptions, "position" | "rotation" | "scale">>;

/** Transform component */
export default (options?: TransformComponentOptions): TransformComponent => ({
  position: [0, 0, 0],
  rotation: [0, 0, 0, 1],
  scale: [1, 1, 1],
  // parent,
  // worldBounds,
  // aabbDirty,
  // dirty,
  ...options,
});
