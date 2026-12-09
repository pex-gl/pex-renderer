import type { Entity } from "../entity.js";
import type { System } from "../types.js";

/**
 * Adds:
 *
 * - "_layer" to entities: own layer or closest ancestor's
 */
export default (): System => ({
  type: "layer-system",
  update(entities: Entity[]) {
    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i]!;

      let layer = entity.layer;
      let parentTransform = entity.transform?.parent;
      while (!layer && parentTransform) {
        layer = parentTransform.entity?.layer;
        parentTransform = parentTransform.parent;
      }
      entity._layer = layer;
    }
  },
});
