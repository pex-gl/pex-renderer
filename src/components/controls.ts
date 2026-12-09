import {
  FirstPersonControls,
  FlyControls,
  MapControls,
  OrbitControls,
  TrackballControls,
} from "cameras";
import type {
  FirstPersonControlsOptions,
  FlyControlsOptions,
  KeyboardManagerOptions,
  OrbitControlsOptions,
  PointerManagerOptions,
  TrackballControlsOptions,
} from "cameras";

/** Keyboard input of a controls component. */
export interface ControlsKeyboardOptions extends KeyboardManagerOptions {
  /**
   * Listened to for keys. An element only hears them while focused, so it needs
   * a `tabindex`. Defaults to `window`.
   */
  target?: EventTarget;
}

/** Pointer and keyboard input shared by the controls components. */
export interface ControlsInputOptions {
  /** Element listened to for pointer input. Defaults to the canvas. */
  element?: HTMLElement;
  /** Pointer manager options. `interactiveArea` defaults to the camera viewport. */
  pointer?: PointerManagerOptions;
  /**
   * Keyboard manager options. Set by the first person and fly factories; `null`
   * disables the keys.
   */
  keyboard?: ControlsKeyboardOptions | null;
}

/** A controls component: the controller to create, its options and the input. */
export type ControlsComponent<Controller, Options> = {
  /** Instantiated by the controls system. */
  controller: Controller;
} & Omit<Options, "lens"> &
  ControlsInputOptions;

export type OrbitControlsComponentOptions = ControlsComponent<
  typeof OrbitControls,
  OrbitControlsOptions
>;

export type MapControlsComponentOptions = ControlsComponent<
  typeof MapControls,
  OrbitControlsOptions
>;

export type TrackballControlsComponentOptions = ControlsComponent<
  typeof TrackballControls,
  TrackballControlsOptions
>;

export type FirstPersonControlsComponentOptions = ControlsComponent<
  typeof FirstPersonControls,
  FirstPersonControlsOptions
>;

export type FlyControlsComponentOptions = ControlsComponent<
  typeof FlyControls,
  FlyControlsOptions
>;

/**
 * Declares a controller for a camera entity. `position` defaults to the
 * transform position; `controller`, `position`, `target`, `up`, `bindings` and
 * the input options are read when the controller is created, other settings
 * whenever they change.
 */
export type ControlsComponentOptions =
  | OrbitControlsComponentOptions
  | MapControlsComponentOptions
  | TrackballControlsComponentOptions
  | FirstPersonControlsComponentOptions
  | FlyControlsComponentOptions;

// Separate exports, re-exported as a namespace: a bundle only keeps the
// controllers it calls a factory for.

/** Orbits the camera around a target. */
export const orbit = (
  options?: Partial<OrbitControlsComponentOptions>,
): OrbitControlsComponentOptions => ({ controller: OrbitControls, ...options });

/** Map controls component: orbit preset for top-down scenes. */
/** Orbit for maps and top-down scenes: dragging moves along the ground. */
export const map = (
  options?: Partial<MapControlsComponentOptions>,
): MapControlsComponentOptions => ({ controller: MapControls, ...options });

/** Rotates the camera around a target with no fixed up axis. */
export const trackball = (
  options?: Partial<TrackballControlsComponentOptions>,
): TrackballControlsComponentOptions => ({
  controller: TrackballControls,
  ...options,
});

/** Steers the camera from its own position, like walking. */
export const firstPerson = (
  options?: Partial<FirstPersonControlsComponentOptions>,
): FirstPersonControlsComponentOptions => ({
  controller: FirstPersonControls,
  keyboard: {},
  ...options,
});

/** Steers the camera from its own position, rolling included. */
export const fly = (
  options?: Partial<FlyControlsComponentOptions>,
): FlyControlsComponentOptions => ({
  controller: FlyControls,
  keyboard: {},
  ...options,
});
