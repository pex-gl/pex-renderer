import type { Color } from "../types.js";

export interface GridHelperComponentOptions {
  color?: Color;
  size?: number;
  /** Lines per axis. */
  step?: number;
}

/** Grid helper component */
export default (options?: GridHelperComponentOptions) => ({
  color: [1, 1, 1, 1],
  size: 10,
  ...options,
});
