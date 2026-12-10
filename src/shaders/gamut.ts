/** RGB primaries, by their CSS `color()` names. */
export type Gamut = "srgb" | "display-p3" | "rec2020";

const GAMUT_NAMES: Record<Gamut, string> = {
  srgb: "Srgb",
  "display-p3": "P3",
  rec2020: "Rec2020",
};

/** Name of the pex-shaders `gamut` function converting linear RGB. */
export const getGamutFunction = (from: Gamut, to: Gamut): string | undefined =>
  from === to
    ? undefined
    : `linear${GAMUT_NAMES[from]}ToLinear${GAMUT_NAMES[to]}`;
