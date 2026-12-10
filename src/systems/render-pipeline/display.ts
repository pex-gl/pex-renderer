import type { GpuContext } from "pex-gpu";
import type { Gamut } from "../../shaders/gamut.js";

/**
 * - `"srgb"`, `"display-p3"`: SDR
 * - `"srgb-extended"`, `"display-p3-extended"`: HDR, as an `"extended"` canvas
 *   takes it
 * - `"rec2100-pq"`, `"rec2100-hlg"`: HDR video and stills
 */
export type DisplayType =
  | "srgb"
  | "display-p3"
  | "srgb-extended"
  | "display-p3-extended"
  | "rec2100-pq"
  | "rec2100-hlg";

/** What the frame is produced for. */
export interface Display {
  /** Follows the canvas when omitted. Set it to export something else. */
  type?: DisplayType | undefined;
  /** Nits of the brightest value. HDR only. */
  peak: number;
  /** Nits of a value of 1, the white of a page. HDR only. */
  referenceWhite: number;
}

/**
 * What display-referred `"color"` holds: linear values, 1 being reference
 * white.
 *
 * @internal
 */
export interface DisplayOutput {
  format: GPUTextureFormat;
  gamut: Gamut;
  /** The brightest value, as a multiple of reference white: 1 in SDR. */
  headroom: number;
}

/** @internal */
export interface DisplayTypeDescription {
  gamut: Gamut;
  hdr: boolean;
}

const DISPLAY_TYPES: Record<DisplayType, DisplayTypeDescription> = {
  srgb: { gamut: "srgb", hdr: false },
  "display-p3": { gamut: "display-p3", hdr: false },
  "srgb-extended": { gamut: "srgb", hdr: true },
  "display-p3-extended": { gamut: "display-p3", hdr: true },
  "rec2100-pq": { gamut: "rec2020", hdr: true },
  "rec2100-hlg": { gamut: "rec2020", hdr: true },
};

/** 203 nits is the reference white of ITU-R BT.2408. */
export const DEFAULT_DISPLAY: Readonly<Display> = {
  peak: 1000,
  referenceWhite: 203,
};

/** @internal */
export const getCanvasDisplayType = ({
  colorSpace,
  toneMapping,
}: Pick<GpuContext, "colorSpace" | "toneMapping">): DisplayType => {
  const gamut = colorSpace === "display-p3" ? "display-p3" : "srgb";
  return toneMapping.mode === "extended" ? `${gamut}-extended` : gamut;
};

/** @internal */
export const getCanvasGamut = (ctx: GpuContext): Gamut =>
  DISPLAY_TYPES[getCanvasDisplayType(ctx)].gamut;

/** @internal */
export const resolveDisplayOutput = (
  ctx: GpuContext,
  { type, peak, referenceWhite }: Display,
): DisplayOutput => {
  const { gamut, hdr } = DISPLAY_TYPES[type ?? getCanvasDisplayType(ctx)];
  // A type is set to export, where 8 bits would be the limit of the file.
  const float = hdr || !!type || ctx.format === "rgba16float";
  return {
    format: float ? "rgba16float" : "rgba8unorm-srgb",
    gamut,
    headroom: hdr ? Math.max(1, peak / referenceWhite) : 1,
  };
};
