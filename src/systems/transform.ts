import { mat4, vec3 } from "pex-math";
import { aabb } from "pex-geom";

import { TEMP_AABB, TEMP_MAT4, TEMP_BOUNDS_POINTS } from "../utils.js";

import type { AABB } from "pex-geom";
import type { Mat4, Vec3 } from "pex-math";
import type { TransformComponentOptions } from "../components/transform.js";
import type { Entity, EntityId } from "../entity.js";
import type { MaterialComponentOptions } from "../components/material.js";
import type { System, SystemDispose } from "../types.js";

/** Transform state cached per entity by the transform system. */
export interface TransformCache {
  transform: TransformComponentOptions;
  modelMatrix: Mat4;
  /** Last frame's `modelMatrix`, for reprojecting between frames. */
  previousModelMatrix: Mat4;
  /** Cleared once the first `modelMatrix` has been copied into the previous. */
  hasPreviousModelMatrix: boolean;
  localModelMatrix: Mat4;
  worldPosition: Vec3;
  /** World bounds of the entity's own geometry, without its descendants'. */
  geometryWorldBounds: AABB;
}

function updateModelMatrix(matrix: Mat4, transform: TransformComponentOptions) {
  mat4.identity(matrix);
  if (transform.position) mat4.translate(matrix, transform.position);
  if (transform.rotation) {
    mat4.mult(matrix, mat4.fromQuat(TEMP_MAT4, transform.rotation));
  }
  if (transform.scale) mat4.scale(matrix, transform.scale);
}

// Normals can point anywhere: pad every axis by the furthest offset.
function getDisplacedBounds(
  bounds: AABB,
  material: MaterialComponentOptions | undefined,
): AABB {
  if (!material?.displacementTexture) return bounds;
  const midlevel = material.displacementMidlevel ?? 0.5;
  const extent =
    Math.abs(material.displacementScale ?? 1) *
    Math.max(midlevel, 1 - midlevel);
  aabb.set(TEMP_AABB, bounds);
  const min = TEMP_AABB[0]!;
  const max = TEMP_AABB[1]!;
  for (let i = 0; i < 3; i++) {
    min[i] = min[i]! - extent;
    max[i] = max[i]! + extent;
  }
  return TEMP_AABB;
}

/** Computes world matrices and bounds down the transform hierarchy. */
export interface TransformSystem extends System {
  cache: Record<EntityId, TransformCache>;
  debug: boolean;
  /** @internal */
  updateModelMatrix: (
    matrix: Mat4,
    transform: TransformComponentOptions,
  ) => void;
  /** @internal */
  sort: (entities: Entity[]) => void;
  /** @internal */
  updateModelMatrixHierarchy: (
    matrix: Mat4,
    transform: TransformComponentOptions,
  ) => void;
  /** @internal */
  updateTransformEntity: (entity: Entity) => void;
  /** @internal */
  updateBoundingBox: (transform: TransformComponentOptions) => void;
  dispose: SystemDispose;
}

/**
 * Adds:
 *
 * - "worldBounds", "dirty" and "aabbDirty" to transform components
 * - "_transform" to entities as reference to internal cache
 */
export default (): TransformSystem => ({
  type: "transform-system",
  cache: {},
  debug: false,
  updateModelMatrix,
  sort(entities: Entity[]) {
    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i]!;
      let parent = entity.transform;
      let depth = 0;
      while (parent) {
        parent = parent.parent;
        if (parent) depth++;
      }
      entity.transform!.depth = depth;
    }
    entities.sort((a, b) => a.transform!.depth! - b.transform!.depth!);
  },
  updateModelMatrixHierarchy(
    matrix: Mat4,
    transform: TransformComponentOptions,
  ) {
    mat4.identity(matrix);

    const parents: TransformComponentOptions[] = [];
    let parent: TransformComponentOptions | undefined = transform;

    while (parent) {
      // && this.cache[parent.entity.id].localModelMatrix) {
      parents.unshift(parent); // TODO: GC
      parent = parent.parent;
    }

    for (let i = 0; i < parents.length; i++) {
      const parent = parents[i]!;
      //TODO: there are transforms without entities ?
      if (parent.entity) {
        const cachedTransform = this.cache[parent.entity.id];
        //TODO: how this can be null
        if (cachedTransform) {
          mat4.mult(matrix, cachedTransform.localModelMatrix);
        } else {
          console.error(this.type, "missing cachedTransform", parent);
        }
      } else {
        console.error(this.type, "missing entity", parent);
      }
    }
  },
  updateTransformEntity(entity: Entity) {
    const transform = entity.transform!;
    let isNotCached = false;

    if (!this.cache[entity.id]) {
      this.cache[entity.id] = {
        transform,
        modelMatrix: mat4.create(),
        // Last frame's world matrix, for anything reprojecting between frames.
        // Seeded from the first computed one rather than left at identity, so a
        // newly added entity does not report a frame of motion from the origin.
        previousModelMatrix: mat4.create(),
        hasPreviousModelMatrix: false,
        localModelMatrix: mat4.create(),
        worldPosition: vec3.create(),
        geometryWorldBounds: aabb.create(),
      };
      isNotCached = true;
    }

    const cached = this.cache[entity.id]!;

    // TODO: why is it not in this.cache[entity.id]?
    transform.worldBounds ||= aabb.create();
    // TODO: is this ever used?
    // transform.worldPosition ||= vec3.create();

    if (!(
      // TODO: do we need to check object props in detail or that would be too expensive?
      cached.transform !== transform || isNotCached || transform.dirty
    )) {
      return;
    }

    transform.dirty = false;
    cached.transform = transform;

    if (this.debug) {
      // console.debug(NAMESPACE, this.type, "update", transform);
    }

    updateModelMatrix(cached.localModelMatrix, transform);
  },
  updateBoundingBox(transform: TransformComponentOptions) {
    const cached = transform.entity && this.cache[transform.entity.id];
    if (cached) aabb.empty(cached.geometryWorldBounds);

    // Get worldBounds from geometry bound and transforming them to world space
    if (
      transform.entity &&
      transform.entity.geometry &&
      transform.entity.geometry.bounds &&
      !aabb.isEmpty(transform.entity.geometry.bounds)
    ) {
      aabb.getCorners(
        getDisplacedBounds(
          transform.entity.geometry.bounds,
          transform.entity.material,
        ),
        TEMP_BOUNDS_POINTS,
      );
      for (let i = 0; i < TEMP_BOUNDS_POINTS.length; i++) {
        vec3.multMat4(
          TEMP_BOUNDS_POINTS[i]!,
          this.cache[transform.entity.id]!.modelMatrix,
        );
      }
      aabb.fromPoints(TEMP_AABB, TEMP_BOUNDS_POINTS);
      if (cached) aabb.set(cached.geometryWorldBounds, TEMP_AABB);
      aabb.includeAABB(transform.worldBounds!, TEMP_AABB);
    }
    // TODO: what if transform is immutable?
    // Add local worldBounds to parent worldBounds
    if (transform.parent?.worldBounds) {
      aabb.includeAABB(transform.parent.worldBounds, transform.worldBounds!);
    }

    // TODO: remove? Already done after updateModelMatrixHierarchy
    // vec3.scale(this.cache[transform.entity.id].worldPosition, 0);
    // vec3.multMat4(
    //   this.cache[transform.entity.id].worldPosition,
    //   this.cache[transform.entity.id].modelMatrix
    // );
  },
  update(entities: Entity[]) {
    const transformEntities = entities.filter((entity) => entity.transform);

    // Update local matrix
    for (let i = 0; i < transformEntities.length; i++) {
      const entity = transformEntities[i]!;
      //TODO: can we use geometry component id, not entity id?
      // Self reference to give access to parent.entity.id
      entity.transform!.entity ||= entity;

      this.updateTransformEntity(entity);
      entity._transform = this.cache[entity.id]!;
    }

    //Note: this is fine as long our components are sorted by depth
    for (let i = 0; i < transformEntities.length; i++) {
      const entity = transformEntities[i]!;
      const cached = this.cache[entity.id]!;

      // Captured before this frame overwrites it. Held for the whole frame: a
      // temporal resolve reads it during execute, long after this runs.
      mat4.set(cached.previousModelMatrix, cached.modelMatrix);

      // Update world matrix
      if (entity.transform!.parent) {
        mat4.set(
          cached.modelMatrix,
          // TODO: can we only store entity id instead of full reference?
          this.cache[entity.transform!.parent.entity!.id]!.modelMatrix,
        );
      } else {
        mat4.identity(cached.modelMatrix);
      }

      mat4.mult(cached.modelMatrix, cached.localModelMatrix);

      this.updateModelMatrixHierarchy(cached.modelMatrix, entity.transform!);

      if (!cached.hasPreviousModelMatrix) {
        cached.hasPreviousModelMatrix = true;
        mat4.set(cached.previousModelMatrix, cached.modelMatrix);
      }

      // Update world position
      vec3.scale(cached.worldPosition, 0);
      vec3.multMat4(cached.worldPosition, cached.modelMatrix);

      // Reset worldBounds
      aabb.empty(entity.transform!.worldBounds!);
    }

    // Update worldBounds, going backwards from leaves to root
    for (let i = transformEntities.length - 1; i >= 0; i--) {
      const entity = transformEntities[i]!;
      //TODO: can we not do updateBoundingBox every frame?
      //TODO: check for dirty
      if (
        entity.transform!.worldBounds
        // && (entity.transform.aabbDirty || entity.transform.aabbDirty == undefined)
        // && aabb.isEmpty(entity.transform.worldBounds)) {
      ) {
        entity.transform!.aabbDirty = false;
        this.updateBoundingBox(entity.transform!);
      }
    }
  },
  dispose(entities?: Entity[]) {
    if (entities) {
      for (let i = 0; i < entities.length; i++) {
        const entity = entities[i]!;
        if (entity.transform) delete this.cache[entity.id];
      }
    } else {
      this.cache = {};
    }
  },
});
