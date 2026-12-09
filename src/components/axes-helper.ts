export type AxesHelperComponentOptions = Record<string, never>;

/** Draws the entity's local X, Y and Z axes. */
export default (
  options?: AxesHelperComponentOptions,
): AxesHelperComponentOptions => ({ ...options });
