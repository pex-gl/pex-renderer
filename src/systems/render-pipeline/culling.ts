import { isAABBInFrustum } from "../../utils.js";
import type { Entity } from "../../entity.js";
import type { CameraComponentOptions } from "../../components/camera.js";

/** The members this module mixes into the render pipeline system. */
export interface CullingMethods {
  cullEntities(entities: Entity[], camera: CameraComponentOptions): Entity[];
}

const isEntityInFrustum = (entity: Entity, frustum: Float32Array) =>
  entity.geometry!.culled === false ||
  isAABBInFrustum(entity.transform!.worldBounds!, frustum);

/** @internal */
export default (): CullingMethods => ({
  cullEntities: (entities: Entity[], camera: CameraComponentOptions) =>
    camera.culling
      ? entities.filter(
          (entity) =>
            !entity.geometry ||
            (entity.transform && isEntityInFrustum(entity, camera.frustum!)),
        )
      : entities,
});
