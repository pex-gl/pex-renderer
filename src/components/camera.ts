import { mat4 } from "pex-math";
import { lens } from "cameras";
import type { CameraView, FrustumBounds, SensorFit } from "cameras";
import type { Mat4, Vec2 } from "pex-math";
import type { Color, Viewport } from "../types.js";

export interface CameraComponentOptions {
  projection?: "perspective" | "orthographic";
  /**
   * Default: 0.01 m. Reversed-Z makes depth precision independent of `near`, so
   * it only sets what clips: at the default fov, a subject down to ~1 cm can
   * fill the frame.
   *
   * Post-processing reads depth as a positive distance from the camera, so an
   * orthographic `near` below 0 leaves what is behind the camera to ambient
   * occlusion, depth of field and motion blur as negative depths.
   */
  near?: number;
  /**
   * `Infinity` for an infinite perspective projection, as glTF asks for when
   * `zfar` is undefined: nothing is clipped, the background reads as infinitely
   * far, and culling keeps no far plane. Finite under an orthographic
   * projection, whose depth is linear between near and far.
   */
  far?: number;
  /** Magnification: values above 1 zoom in. */
  zoom?: number;
  backgroundColor?: Color;
  culling?: boolean;
  /** Vertical field of view in radians. Derived when `focalLength` is set. */
  fov?: number;
  /** Focal length of the camera lens in mm. Leave undefined to drive `fov`. */
  focalLength?: number;
  /** Orthographic half of the vertical extent at zoom 1. */
  size?: number;
  /**
   * Orthographic frustum `[left, right, bottom, top]` at zoom 1, used as is:
   * overrides `size` and the aspect ratio.
   */
  bounds?: FrustumBounds;
  /**
   * Ratio of camera lens opening, f-number, f/N, aperture [1.2 - 32] in mm.
   *
   * Drives both the depth of field and the exposure — one opening, as on a real
   * camera: stopping down for a deeper focus also darkens the image.
   *
   * The default is the exposure's f/16, not a bokeh-friendly one. A shot that
   * wants shallow focus opens up and re-meters on `shutterSpeed` or `iso`.
   */
  fStop?: number;
  /** Time the sensor is exposed for, in seconds (1/125, not 125). */
  shutterSpeed?: number;
  /** Sensor sensitivity, in ISO. */
  iso?: number;
  /**
   * Stops of exposure on top of the one metered from the optics — positive
   * brightens. Unlike the post-processing grading exposure, this is part of the
   * camera, so it changes what bloom, lens flare and depth of field see.
   *
   * Also how a scene lit in relative rather than physical units is metered:
   * there is no unitless exposure mode, so such a scene compensates the ~15
   * stops between its own scale and a lux-and-lumens one here.
   */
  exposureCompensation?: number;
  /** Physical camera sensor or film size [sensorWidth, sensorHeight] in mm. */
  sensorSize?: [number, number];
  /** Matching of camera frame to sensor frame. */
  sensorFit?: SensorFit;
  /** Sub-rectangle of a larger view, for tiled or multi-screen rendering. */
  view?: CameraView;
  /** Region of the target this camera renders into. */
  viewport?: Viewport;
  /**
   * Draw the final image into `viewport` on the canvas. `render()` returns it
   * either way. Default: true.
   */
  blit?: boolean;
  // Runtime, maintained every frame by the camera system.
  /** From `view.totalSize`, else from the viewport. */
  aspect?: number;
  projectionMatrix?: Mat4;
  viewMatrix?: Mat4;
  inverseViewMatrix?: Mat4;
  frustum?: Float32Array;
  /** Sensor height spanning the viewport height after `sensorFit`, in mm. */
  _sensorHeight?: number;
  /** Focal length matching the zoomed field of view on `_sensorHeight`, in mm. */
  _focalLength?: number;
  /** Inverse of `projectionMatrix`, for reconstructing view position. */
  _inverseProjectionMatrix?: Mat4;
  /**
   * Sub-pixel NDC offset for this frame while temporal antialiasing is on, zero
   * otherwise. Applied after projection, so `projectionMatrix` stays unjittered
   * for everything reconstructing view position from it.
   */
  _jitter?: Vec2;
  /**
   * The resolved exposure, pre-multiplied into everything that writes scene
   * colour. Added by the camera system.
   */
  _exposure?: number;
  /** `projectionMatrix * viewMatrix`, this frame and last. Never jittered. */
  _viewProjectionMatrix?: Mat4;
  _previousViewProjectionMatrix?: Mat4;
  /** `viewMatrix` last frame, for view depth across frames. */
  _previousViewMatrix?: Mat4;
  /** Cleared once a real view-projection has been seeded into the previous. */
  _hasPreviousViewProjectionMatrix?: boolean;
  /** Inverse of `_viewProjectionMatrix`, for reconstructing world position. */
  _inverseViewProjectionMatrix?: Mat4;
  /**
   * Set for the one frame following `cameraSystem.resetTemporal(entity)`, and
   * read by anything accumulating across frames: this frame does not continue
   * from the last, so its history describes somewhere else.
   */
  _temporalReset?: boolean;
}

/** The options, with the factory defaults applied. */
export type CameraComponent = CameraComponentOptions &
  Required<
    Pick<
      CameraComponentOptions,
      | "projection"
      | "near"
      | "far"
      | "zoom"
      | "fov"
      | "size"
      | "backgroundColor"
      | "culling"
      | "blit"
      | "sensorSize"
      | "sensorFit"
      | "fStop"
      | "shutterSpeed"
      | "iso"
      | "exposureCompensation"
      | "aspect"
      | "projectionMatrix"
      | "viewMatrix"
      | "inverseViewMatrix"
      | "frustum"
    >
  >;

/** A view the render engine draws, with its projection and exposure. */
export default (options?: CameraComponentOptions): CameraComponent => ({
  projection: "perspective",
  near: 0.01,
  far: 1000,
  zoom: 1,
  fov: lens.DEFAULT_FOV,
  size: 1,
  backgroundColor: [0, 0, 0, 1],
  culling: false,
  blit: true,

  sensorSize: [...lens.FULL_FRAME],
  sensorFit: "vertical",
  fStop: 16,

  // Always metered, no unitless mode: relative lighting adjusts with
  // `exposureCompensation`.
  // Sunny 16 (f/16 at 1/ISO): an 18% grey card reads 0.198 under the default
  // sun and sky. Opening up for bokeh needs re-metering.
  shutterSpeed: 1 / 125, // s
  iso: 100,
  exposureCompensation: 0, // stops

  aspect: 1,
  projectionMatrix: mat4.create(),
  viewMatrix: mat4.create(),
  inverseViewMatrix: mat4.create(),
  frustum: new Float32Array(24),
  ...options,
});
