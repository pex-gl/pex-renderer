export type LightHelperComponentOptions = Record<string, never>;

/** Draws the shape and direction of the entity's lights. */
export default (
  options?: LightHelperComponentOptions,
): LightHelperComponentOptions => ({ ...options });
