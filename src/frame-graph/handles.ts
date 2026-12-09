import type { ResourceHandle, TextureViewHandle } from "./types.js";

export const isResourceHandle = (value: unknown): value is ResourceHandle =>
  typeof value === "object" &&
  value !== null &&
  (value as ResourceHandle).__frameGraphResource === true;

export const isTextureViewHandle = (
  value: unknown,
): value is TextureViewHandle =>
  typeof value === "object" &&
  value !== null &&
  (value as TextureViewHandle).__frameGraphTextureView === true;

/** The resource a handle or a view refers to. */
export const toResourceHandle = (
  texture: ResourceHandle | TextureViewHandle,
): ResourceHandle => (isTextureViewHandle(texture) ? texture.handle : texture);
