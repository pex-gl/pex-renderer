import * as gpu from "pex-gpu";
import { shaders } from "pex-renderer";

const CANVAS_COLOR_SPACES = ["srgb", "display-p3"];
const DISPLAY_TYPES = [
  undefined,
  "srgb",
  "display-p3",
  "srgb-extended",
  "display-p3-extended",
  "rec2100-pq",
  "rec2100-hlg",
];
const TONE_MAPS = [null, ...shaders.postProcessing.TONE_MAP_OPERATORS];

export const addDisplayColumn = (
  gui,
  ctx,
  { display },
  postProcessingComponents = [],
) => {
  const State = {
    toneMap: postProcessingComponents[0]?.toneMap,
    hdr: ctx.toneMapping.mode === "extended",
    colorSpace: ctx.colorSpace,
  };

  const updateCanvas = () => {
    gpu.configure(ctx, {
      format: State.hdr
        ? "rgba16float"
        : navigator.gpu.getPreferredCanvasFormat(),
      colorSpace: State.colorSpace,
      toneMapping: { mode: State.hdr ? "extended" : "standard" },
    });
    // Standard again where the browser doesn't support extended.
    State.hdr = ctx.toneMapping.mode === "extended";
  };

  gui.addColumn("Display");
  gui.addParam("HDR Canvas", State, "hdr", null, updateCanvas);
  gui.addLabel(
    `HDR screen: ${matchMedia("(dynamic-range: high)").matches ? "yes" : "no"}`,
  );
  gui.addRadioList(
    "Canvas Color Space",
    State,
    "colorSpace",
    CANVAS_COLOR_SPACES.map((value) => ({ name: value, value })),
    updateCanvas,
  );
  gui.addRadioList(
    "Display Type",
    display,
    "type",
    DISPLAY_TYPES.map((value) => ({ name: value ?? "canvas", value })),
  );
  gui.addParam("Peak (nits)", display, "peak", { min: 100, max: 4000 });
  gui.addParam("Reference White (nits)", display, "referenceWhite", {
    min: 80,
    max: 500,
  });
  if (!postProcessingComponents.length) return;

  gui.addRadioList(
    "Tone Map",
    State,
    "toneMap",
    TONE_MAPS.map((value) => ({ name: value ?? "none", value })),
    (toneMap) => {
      for (const component of postProcessingComponents) {
        component.toneMap = toneMap;
      }
    },
  );
};
