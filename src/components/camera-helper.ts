import type { Color } from "../types.js";

/**
 * The frustum is drawn in other cameras' views; `crossHair`, `thirds` and
 * `safeAreas` are framing guides drawn in the camera's own view.
 */
export interface CameraHelperComponentOptions {
  color?: Color;
  /** Cross at the frame centre. */
  crossHair?: boolean;
  /** Rule-of-thirds grid. */
  thirds?: boolean;
  /** Action (93%) and title (90%) safe areas, after EBU R 95. */
  safeAreas?: boolean;
}

/** A camera helper component: its options, with the factory defaults applied. */
export type CameraHelperComponent = CameraHelperComponentOptions &
  Required<Pick<CameraHelperComponentOptions, "color">>;

/** Camera helper component */
export default (
  options?: CameraHelperComponentOptions,
): CameraHelperComponent => ({
  color: [1, 1, 1, 1],
  ...options,
});
