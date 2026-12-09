export type LightHelperComponentOptions = Record<string, never>;

/** Light helper component */
export default (
  options?: LightHelperComponentOptions,
): LightHelperComponentOptions => ({ ...options });
