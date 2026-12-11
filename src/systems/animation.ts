import { vec3, vec4, quat } from "pex-math";

import { TEMP_QUAT, TEMP_VEC3 } from "../utils.js";
import type { SystemUpdateOptions, System } from "../types.js";
import type {
  AnimationChannel,
  AnimationComponentOptions,
} from "../components/animation.js";
import type { Entity } from "../entity.js";

function updateAnimationTime(
  animation: AnimationComponentOptions,
  channels: AnimationChannel[],
  deltaTime?: number,
) {
  if (!animation.prevTime) {
    animation.time = 0;
    animation.prevTime = performance.now();
    animation.playing = true;
  }

  if (!animation.playing) return;

  const animationLength = animation.duration || channels[0]!.input.at(-1)!;
  const now = performance.now();
  deltaTime ||= (now - animation.prevTime) / 1000;

  animation.prevTime = now;
  animation.time = (animation.time ?? 0) + deltaTime;
  if (animation.time > animationLength) {
    if (animation.loop) {
      animation.time %= animationLength;
    } else {
      animation.time = 0;
      animation.playing = false;
    }
  }

  animation.needsUpdate = true;
}

const getKeyframeSpan = (
  input: Float32Array,
  prevIndex: number,
  nextIndex: number,
) => input[nextIndex]! - input[prevIndex]! || 1;

function sampleStep({ path, output }: AnimationChannel, prevIndex: number) {
  if (path === "rotation") {
    quat.set(TEMP_QUAT, output[prevIndex]!);
  } else {
    vec3.set(TEMP_VEC3, output[prevIndex]!);
  }
}

function sampleLinear(
  { path, output }: AnimationChannel,
  prevIndex: number,
  nextIndex: number,
  t: number,
) {
  if (path === "rotation") {
    quat.slerp(quat.set(TEMP_QUAT, output[prevIndex]!), output[nextIndex]!, t);
  } else {
    vec3.lerp(vec3.set(TEMP_VEC3, output[prevIndex]!), output[nextIndex]!, t);
  }
}

function sampleCubicSpline(
  { path, input, output }: AnimationChannel,
  prevIndex: number,
  nextIndex: number,
  t: number,
) {
  const isRotation = path === "rotation";
  // Same component-wise operations either way; the two modules differ
  // only in how many components they touch.
  const vec = (isRotation ? vec4 : vec3) as typeof vec3;
  const scale = getKeyframeSpan(input, prevIndex, nextIndex);
  const tt = t * t;
  const ttt = tt * t;

  // Each input value corresponds to three output values of the same type: in-tangent, data point, and out-tangent.
  // p0
  const prevPosition = vec.copy(output[prevIndex * 3 + 1]!);

  // p1
  const nextPos = vec.copy(output[nextIndex * 3 + 1]!);

  // m0 = (tk+1 - tk)bk
  const prevOutTangent = prevIndex
    ? vec.scale(vec.copy(output[prevIndex * 3 + 2]!), scale)
    : vec.create();

  // m1 = (tk+1 - tk)ak+1
  const nextInTangent =
    nextIndex === input.length - 1
      ? vec.create()
      : vec.scale(vec.copy(output[prevIndex * 3]!), scale);

  // p(t) = (2t³ - 3t² + 1)p0 + (t³ - 2t² + t)m0 + (-2t³ + 3t²)p1 + (t³ - t²)m1
  const p0 = vec.scale(prevPosition, 2 * ttt - 3 * tt + 1);
  const m0 = vec.scale(prevOutTangent, ttt - 2 * tt + t);
  const p1 = vec.scale(nextPos, -2 * ttt + 3 * tt);
  const m1 = vec.scale(nextInTangent, ttt - tt);

  if (isRotation) {
    quat.set(
      TEMP_QUAT,
      quat.normalize([
        p0[0]! + m0[0]! + p1[0]! + m1[0]!,
        p0[1]! + m0[1]! + p1[1]! + m1[1]!,
        p0[2]! + m0[2]! + p1[2]! + m1[2]!,
        p0[3]! + m0[3]! + p1[3]! + m1[3]!,
      ]),
    );
  } else {
    vec3.set(TEMP_VEC3, vec3.add(vec3.add(vec3.add(p0, m0), p1), m1));
  }
}

function applyChannel(
  { path, output, target }: AnimationChannel,
  nextIndex: number,
) {
  const transform = target.transform!;

  switch (path) {
    case "rotation": {
      quat.set(transform.rotation, TEMP_QUAT);
      transform.dirty = true;

      break;
    }
    case "translation": {
      vec3.set(transform.position, TEMP_VEC3);
      transform.dirty = true;

      break;
    }
    case "scale": {
      vec3.set(transform.scale, TEMP_VEC3);
      transform.dirty = true;

      break;
    }
    case "weights": {
      target.morph!.weights = output[nextIndex]!.slice();

      break;
    }
    // No default
  }
}

function updateAnimation(
  animation: AnimationComponentOptions,
  deltaTime?: number,
) {
  const channels = animation.channels ?? [];

  updateAnimationTime(animation, channels, deltaTime);

  if (!animation.needsUpdate) return;
  animation.needsUpdate = false;

  const time = animation.time ?? 0;

  for (let i = 0; i < channels.length; i++) {
    const channel = channels[i]!;
    const inputData = channel.input;

    let prevIndex: number | undefined;
    let nextIndex = 0;

    for (let j = 0; j < inputData.length; j++) {
      nextIndex = j;
      if (inputData[j]! >= time) break;
      prevIndex = nextIndex;
    }

    if (prevIndex === undefined) continue;

    const t =
      (time - inputData[prevIndex]!) /
      getKeyframeSpan(inputData, prevIndex, nextIndex);

    switch (channel.interpolation) {
      case "STEP":
        sampleStep(channel, prevIndex);
        break;
      case "CUBICSPLINE":
        sampleCubicSpline(channel, prevIndex, nextIndex, t);
        break;
      default:
        // LINEAR
        sampleLinear(channel, prevIndex, nextIndex, t);
    }

    applyChannel(channel, nextIndex);
  }
}

/** Plays animation channels into the transforms and morph weights they target. */
export interface AnimationSystem extends System {
  /** @internal */
  updateAnimation: (
    animation: AnimationComponentOptions,
    deltaTime?: number,
  ) => void;
}

/**
 * Advances `time` on animation components and writes their channels into the
 * targeted transforms and morph weights.
 */
export default (): AnimationSystem => ({
  type: "animation-system",
  updateAnimation,
  update(entities: Entity[], { deltaTime }: SystemUpdateOptions = {}) {
    for (let i = 0; i < entities.length; i++) {
      const entity = entities[i]!;

      if (entity.animations) {
        for (let j = 0; j < entity.animations.length; j++) {
          updateAnimation(entity.animations[j]!, deltaTime);
        }
      } else if (entity.animation) {
        updateAnimation(entity.animation, deltaTime);
      }
    }
  },
});
