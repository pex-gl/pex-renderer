import type { Vec2, Vec3 } from "pex-math";
import type { GpuTexture } from "pex-gpu";
import type { Color } from "../types.js";

export interface SSAOComponentOptions {
  type?: "sao" | "gtao";
  /**
   * How far to take the term towards full occlusion: 0 leaves surfaces
   * unoccluded, 1 applies the estimate as computed.
   */
  mix?: number;
  /** World (view space) size of the occlusion sphere, in meters. */
  radius?: number;
  brightness?: number;
  contrast?: number;

  /** SAO: samples per pixel. */
  saoSamples?: number;
  /**
   * SAO: scales the occlusion sum before the anti-tone map; useful range is
   * roughly 0.1 to 1. GTAO uses `finalValuePower`.
   */
  intensity?: number;
  /** SAO: bias against occlusion in smooth corners, in meters. */
  bias?: number;
  /** SAO: turns of the sampling spiral. Prime, so taps don't line up. */
  spiralTurns?: number;
  /**
   * SAO: reach of the bilateral blur either side of a pixel, in pixels, or
   * negative to leave the estimate raw. Nine taps span it.
   */
  blurRadius?: number;
  /** SAO: how sharply the bilateral blur rejects a depth difference. */
  blurSharpness?: number;

  /**
   * GTAO: azimuthal slices of the horizon search, and the only control over the
   * low-frequency blotching a spatial denoiser cannot remove. Three is enough
   * alongside `taa`, which rotates the azimuths per frame and averages the
   * error between them; without it, raise this rather than `denoisePasses` when
   * the occlusion reads as a pattern instead of grain.
   */
  slices?: number;
  /** GTAO: steps along each slice. The total tap count is `slices` times it. */
  stepsPerSlice?: number;
  /**
   * GTAO: also estimate the average unoccluded direction, which then drives the
   * irradiance lookup and the specular occlusion cone instead of the surface
   * normal and the flat visibility term. Costs the buffer's other three
   * channels and a handful of transcendentals per slice.
   */
  bentNormals?: boolean;
  /**
   * GTAO: lets the tuned radius differ from the ground-truth one, countering
   * biases screen-space gathering has no way to avoid. Expected range [0.3,
   * 3.0].
   */
  radiusMultiplier?: number;
  /** GTAO: fraction of the radius over which a sample fades out. [0, 1] */
  falloffRange?: number;
  /**
   * GTAO: 1 spreads samples evenly along a slice, higher pulls them towards the
   * center, where the small crevices are. Expected range [1, 3].
   */
  sampleDistributionPower?: number;
  /**
   * GTAO: discards samples behind the center sooner, countering a depth buffer
   * that holds no thickness information. Expected range [0, 0.7].
   */
  thinOccluderCompensation?: number;
  /** GTAO: `occlusion = pow(occlusion, finalValuePower)`. [0.5, 5.0] */
  finalValuePower?: number;
  /**
   * GTAO: trades memory bandwidth against temporal stability and thin-object
   * accuracy — higher reads a coarser depth mip at the same offset. [0, 30]
   */
  depthMipSamplingOffset?: number;
  /** GTAO: edge-aware denoise passes. 0 leaves the estimate raw. */
  denoisePasses?: number;
  /** GTAO: the denoiser's center tap weight. Higher blurs less. */
  denoiseBlurBeta?: number;
}

export interface DoFComponentOptions {
  /**
   * Take the circle of confusion from the camera's own optics — `focalLength`,
   * `fStop` and the sensor height the camera system fitted to the viewport.
   *
   * False swaps in {@link DoFComponentOptions.blurriness},
   * {@link DoFComponentOptions.focusRange} and
   * {@link DoFComponentOptions.focusFalloff}, which describe the same curve for
   * a scene that has no camera to speak of. Both produce a radius in the same
   * units through the same cap, so switching changes the curve and never the
   * scale.
   *
   * An orthographic camera has no lens: it defocuses as the one its `fov`
   * describes would, zoom included. Either way depth is measured from the
   * camera, so moving an orthographic camera along its axis changes the blur
   * but not the framing.
   */
  physical?: boolean;
  /** The point to focus on in meters. */
  focusDistance?: number;
  /**
   * Read the depth buffer to find the first intersecting object to focus on
   * instead of a fixed focus distance.
   *
   * A median over a small cross rather than one texel, so a thin object
   * crossing the reticle does not rack the whole image's focus onto it.
   */
  focusOnScreenPoint?: boolean;
  /** The normalized screen point to focus on when "focusOnScreenPoint" is true. */
  screenPoint?: Vec2;
  /**
   * Multiplier on the circle of confusion, when `physical`. The f-stop and the
   * focal length decide the blur; this is the artistic override for a shot that
   * wants more of it than the lens gives.
   */
  focusScale?: number;
  /**
   * Background blur at infinity, as a fraction of viewport height, when
   * `physical` is false. The foreground's is unbounded and stops at
   * {@link DoFComponentOptions.maxCoCRadius}, which is how a real lens behaves.
   */
  blurriness?: number;
  /**
   * Depth of the in-focus zone around the focus distance in meters, when
   * `physical` is false.
   */
  focusRange?: number;
  /**
   * How sharply blur ramps outside that zone, when `physical` is false. 1 is
   * linear, above holds focus longer then blurs faster, below leaves the zone
   * immediately.
   */
  focusFalloff?: number;
  /**
   * Largest circle of confusion radius, as a fraction of viewport height.
   *
   * A cap, and also the sample budget: the gather spends
   * {@link DoFComponentOptions.nearRings}, {@link DoFComponentOptions.farRings}
   * and {@link DoFComponentOptions.samples} taps over whatever radius the
   * neighbourhood asks for, so this decides how thinly they can ever be spread.
   * A fraction of height rather than pixels, which is what keeps one setting
   * blurring over the same fraction of the image at every resolution.
   */
  maxCoCRadius?: number;
  /**
   * Most concentric rings the near field's gather may spend. Quality, not
   * radius.
   *
   * A cap rather than a count: one ring per pixel of radius resolves a disc
   * exactly, so the gather takes that many until this binds. Below it a small
   * circle of confusion costs proportionally fewer taps; above it the rings
   * spread and the mip chain covers the gap, which shows as coverage falling
   * off in steps one ring apart.
   *
   * Rings are evenly spaced and carry samples in proportion to their
   * circumference, so tap density is uniform per unit area and one mip level
   * serves the whole kernel. Raising this converges on a flat disc; it does not
   * change how far the blur reaches.
   *
   * Separate from {@link DoFComponentOptions.farRings} because the two spans are
   * not comparable: a foreground scatters in from wherever it is, so the near
   * field is sized by the neighbourhood, where the far field is sized by one
   * pixel's own defocus. The near field is therefore the one a shared cap
   * starves.
   */
  nearRings?: number;
  /**
   * Most concentric rings the far field's gather may spend. Quality, not
   * radius. See {@link DoFComponentOptions.nearRings}.
   */
  farRings?: number;
  /**
   * Samples in the first ring; ring i carries i times this. Quality, not
   * radius.
   */
  samples?: number;
  /**
   * Let each ring of the far field occlude the rings beyond it, approximating a
   * depth ordering within the background: two background surfaces at different
   * depths then read as two surfaces rather than one average. Off is the plain
   * weighted sum, where the further one bleeds through.
   *
   * Only within the background. How far the background bleeds over the geometry
   * in front of it is capped by that geometry's own defocus, which is
   * unconditional and not this.
   */
  ringOcclusion?: boolean;
  /**
   * Filter the gathered fields before compositing, which is what removes the
   * ring structure a modest sample budget leaves behind. One pass and two half
   * resolution textures.
   */
  postFilter?: boolean;
  /**
   * Blur the sharp image by its own small radius where the half-resolution
   * gather is too coarse to describe one — about one to three pixels.
   *
   * What stops focus racking from popping as content crosses that width. Three
   * extra full-resolution taps.
   */
  transitionBlur?: boolean;
  /**
   * Per-channel displacement of the bokeh, as a fraction of its radius. 0 skips
   * the three taps it costs.
   *
   * Only the fringing that scales with the circle of confusion belongs here.
   * The lateral kind scales with distance from the optical centre instead,
   * which is a different function of a different variable and belongs with
   * distortion and vignetting, after the tone map.
   */
  chromaticAberration?: number;
  /**
   * Threshold for out of focus highlights, on the luma of the exposed image —
   * the units bloom thresholds in, so the two effects agree on what counts as
   * bright.
   */
  luminanceThreshold?: number;
  /**
   * Extra punch for out of focus highlights, as a multiplier approaching `1 +
   * luminanceGain`. Artistic, and off by default.
   *
   * Not an energy correction, despite what the control is usually called
   * elsewhere: a normalised gather of unclamped radiance already spreads a
   * highlight over its disc correctly, since a point of radiance `L` covering
   * one pixel over a disc of area `A` arrives at `L / A` per pixel on its own.
   * The boost older depth of field carries exists because a clamped pipeline
   * destroyed the highlight's real intensity before the blur ran. Nothing is
   * clamped here, so raising this makes bokeh brighter than the lens would —
   * which is a look, not a fix.
   */
  luminanceGain?: number;
  /**
   * Half-width of the ramp into the highlight boost, as a fraction of
   * {@link DoFComponentOptions.luminanceThreshold}. 0 is a hard cutoff, 0.5 a
   * wide fade.
   *
   * The boost is multiplied by a per-pixel circle of confusion, which is never
   * perfectly steady, so a hard cutoff turns a highlight sitting at the
   * threshold into one that blinks instead of one that fades in as it
   * defocuses.
   */
  luminanceKnee?: number;
  /**
   * Show the circle of confusion instead of the image: near red, far blue, the
   * tile's gather radius green.
   */
  debug?: boolean;
}

export interface MSAAComponentOptions {
  /** Multisample anti-aliasing samples: 1 or 4. */
  sampleCount?: number;
}

export interface FXAAComponentOptions {
  /** For edge luma threshold: 0 to 4. */
  quality?: number;
  /** Higher = softer. Helps mitigate fireflies but will blur small details. */
  subPixelQuality?: number;
}

export interface SMAAComponentOptions {
  /** 0 to 3 (60/80/95/99% of the quality). */
  quality?: number;
  edges?: "luma" | "color" | "depth";
  /**
   * Lower the luma or color edge threshold where the depth buffer has an edge,
   * scaling it up everywhere else: geometry stays antialiased while texture
   * detail is left alone.
   */
  predication?: boolean;
  /** Depth difference counting as an edge for predication. */
  predicationThreshold?: number;
  /** How much predication scales the edge threshold up: 1 to 5. */
  predicationScale?: number;
  /** How much predication lowers the threshold at depth edges: 0 to 1. */
  predicationStrength?: number;
  /**
   * `"t2x"` jitters the camera between two sub-pixel positions and resolves
   * each frame with the previous one. Temporal antialiasing supersedes it: with
   * `taa` on, this runs as 1x.
   */
  mode?: "1x" | "t2x";
  /**
   * T2x only: reproject the previous frame through the velocity buffer rather
   * than blending it in place, which ghosts anything moving.
   */
  reprojection?: boolean;
  /**
   * T2x reprojection: the higher, the sooner a pixel whose motion changed stops
   * blending with its history. 0 to 80.
   */
  reprojectionWeightScale?: number;
}

export interface MotionBlurComponentOptions {
  /**
   * Fraction of the frame the shutter is open, scaling the motion that is
   * smeared along. 1 blurs the whole frame's motion; 0 skips the effect.
   */
  intensity?: number;
  /** Samples gathered per pixel. The reference uses 35. */
  samples?: number;
  /**
   * Tile size in pixels, and so the longest motion the filter can represent:
   * the neighbourhood pass reaches exactly one tile out, and anything moving
   * further arrives from a tile nothing looked at. Raising it widens the
   * longest streak and coarsens where streaks begin and end.
   */
  tileSize?: number;
  /**
   * Bias on the unblurred centre sample's weight. Higher keeps more of the
   * original pixel, which is what stops thin features thinning out.
   */
  centerWeightBias?: number;
  /**
   * How quickly sampling swings from across the dominant motion to along the
   * pixel's own as that motion grows.
   */
  directionBlend?: number;
  /** Baseline jitter in pixels, divided by the sample count. */
  jitterScale?: number;
  /**
   * How far from a tile border a pixel starts borrowing the neighbouring tile's
   * motion, trading a visible seam between tiles for noise.
   */
  tileBlend?: number;
}

export interface TAAComponentOptions {
  /**
   * Paint what the resolve decided rather than what it produced: red where
   * there is no history to blend, orange where reprojection was rejected,
   * yellow where the depth test called it a disocclusion, magenta where the
   * history was off-screen, and otherwise blue with green rising as the
   * neighbourhood clip had to overrule the history.
   *
   * Published as `"taa.debug"` from a pass of its own, so reading it does not
   * disturb the accumulator.
   */
  debug?: boolean;
  /**
   * Weight given to the current frame, so roughly one over the number of frames
   * accumulated. Lower converges further and ghosts more; the jitter sequence
   * is eight frames long, so below ~0.05 the window outruns it.
   */
  blendFactor?: number;
  /**
   * Half-width of the variance term of the history clipping box, in standard
   * deviations of the 3x3 neighbourhood.
   *
   * It can only widen that box, never narrow it: the floor is the
   * neighbourhood's own rounded min/max extent, which a converged history lies
   * inside by construction. So raising it lets more ghosting survive on noisy
   * content whose real range exceeds one 3x3, and lowering it does nothing
   * below ~1.
   */
  varianceGamma?: number;
  /**
   * Contrast-adaptive sharpening applied after the resolve, winning back the
   * softness that resampling the history every frame introduces. 0 skips the
   * pass; 1 is the reference's strongest setting.
   */
  sharpness?: number;
  /**
   * How far the depth recorded where a pixel reprojects to may differ from the
   * depth that pixel's surface would have had there, as a fraction of it,
   * before the history is taken to describe something else and thrown away.
   *
   * This is what catches a surface that was hidden last frame and is visible
   * now: neighbourhood clipping only asks whether the history looks plausible
   * beside its neighbours, which an occluder of similar colour passes while
   * being entirely the wrong surface. Costs one full-screen pass and one
   * half-float texture kept between frames; 0 skips both.
   */
  disocclusionTolerance?: number;
}

export interface FogComponentOptions {
  color?: Color;
  start?: number;
  density?: number;
  /**
   * Opacity the fog never exceeds, so the background stays visible at any
   * distance — infinitely far under an infinite far plane, where it would
   * otherwise turn entirely into the fog colour.
   */
  maxOpacity?: number;
  /**
   * Distance from the camera, in meters, past which nothing is fogged. Excludes
   * the background, e.g. a sky that already holds its own haze, once larger
   * than the scene. Infinite by default: everything is fogged.
   */
  cutoffDistance?: number;
  sunPosition?: Vec3;
  sunDispertion?: number;
  sunIntensity?: number;
  sunColor?: Color;
  inscatteringCoeffs?: Vec3;
}

export interface BloomComponentOptions {
  /** The bloom quality: 0 or 1 (0 is faster but flickers). */
  quality?: number;
  /** The function used to determine the brightness of a pixel for the threshold. */
  colorFunction?: "luma" | "luminance" | "average";
  /** The brightness value at which pixels are filtered out for the threshold. */
  threshold?: number;
  /**
   * Half-width of the ramp into the glare, as a fraction of
   * {@link BloomComponentOptions.threshold}. 0 is a hard cutoff, 0.5 a wide
   * fade.
   *
   * Content sitting at the threshold is what it is for: a hard cutoff turns any
   * few-percent wobble in such a pixel — a temporal resolve's residual, a thin
   * line's coverage — into a swing across the whole cutoff, which reads as
   * flicker in the glare.
   */
  softKnee?: number;
  /**
   * The source texture for the threshold. `false` adds the emissive target to
   * the color one.
   */
  source?: false | "color" | "emissive";
  /** The strength of the bloom effect. */
  intensity?: number;
  /**
   * Per-level gain applied as the pyramid is built: how much glare gets blended
   * in, not how far it spreads. {@link BloomComponentOptions.levels} is what
   * sets the extent.
   */
  radius?: number;
  /**
   * Levels in the downsample pyramid, each doubling how far the glare spreads.
   *
   * Omitted means as many as the viewport has texels for — the widest, haziest
   * bloom, and the only choice that is resolution-independent. A lower count is
   * the tighter, more contained look, and nothing else exposes it.
   */
  levels?: number;
}

export interface LensFlareComponentOptions {
  /** Overall strength, applied where the flare is added to the image. */
  intensity?: number;
  /** Multiplies every family. A lens coating tints what it fails to transmit. */
  tint?: number[];
  /**
   * Brightness above which a pixel flares, after exposure.
   *
   * Well above bloom's: bloom glares off anything past the display's white,
   * while a ghost is a source bright enough to reflect twice off coated glass
   * and still register. A low value here puts faint copies of the whole image
   * across the frame.
   */
  threshold?: number;
  /** Half-width of the ramp into the flare, as a fraction of the threshold. */
  softKnee?: number;
  /**
   * "bloom" reads bloom's pyramid instead of thresholding again, which costs
   * nothing in a scene that already pays for bloom — at the price of the cutoff
   * and the softness both becoming bloom's, and of
   * {@link LensFlareComponentOptions.blur} selecting a pyramid level rather than
   * running a filter.
   *
   * Falls back to its own bright pass whenever bloom is off.
   */
  source?: false | "bloom";
  /**
   * Ceiling on the bright pass, in exposed units, applied before the threshold.
   *
   * A flare spreads a source's energy over an area, so what survives at a given
   * distance is the source's value times a falloff — and since display white is
   * a fixed number, the distance at which a flare stops being visible grows
   * with the source. Without a ceiling a bright enough highlight draws spikes
   * across the whole frame. Raise it for more reach, not
   * {@link LensFlareComponentOptions.streakLength}.
   */
  clamp?: number;
  /**
   * Dual-filter blur levels applied to the bright pass before the ghosts and
   * the halo resample it, and so how soft they are.
   *
   * They magnify what they read — a ghost at scale three covers nine times the
   * area of its source — and no filter recovers detail a quarter-resolution
   * pass never had, so the softness has to be in the texture. Nearly free: each
   * level is a quarter the area of the one above it.
   *
   * The streaks read the unblurred pass instead. A spike is the diffraction of
   * a peak, and a blurred peak diffracts into a band.
   */
  blur?: number;
  /**
   * Ghosts per family. Each is the aperture imaged by one pair of internal
   * reflections, so the count is how many surface pairs the lens is standing in
   * for.
   */
  ghosts?: number;
  /** Ghosts on the far side of the optical axis from their source. */
  ghostIntensity?: number;
  /** Ghosts on the source's own side, from an odd number of reflections. */
  reversedIntensity?: number;
  /**
   * Ghosts wrapped around the axis in polar coordinates, so a bright point
   * draws an arc rather than a disc. The family that reads as a lens rather
   * than as a row of discs.
   */
  warpedIntensity?: number;
  /**
   * Scale of the first ghost, as a multiple of the source's distance from the
   * axis.
   */
  ghostStart?: number;
  /**
   * Exponent the scales grow by. Above 1 the ghosts crowd near the axis and
   * spread towards the frame edge, which is what a real ghost series does; 1 is
   * an even march no lens produces.
   */
  ghostSpacing?: number;
  /** Multiplied in per ghost, so the series fades as it marches out. */
  ghostDimmer?: number;
  /** The ring drawn by everything at a fixed distance from the optical axis. */
  haloIntensity?: number;
  /** That distance, in screen heights. */
  haloRadius?: number;
  /**
   * Radial dispersion, as a fraction of the frame.
   *
   * Lateral: it grows with distance from the optical axis and vanishes on it,
   * so it fringes the frame edges and never the middle. Past a few percent the
   * families separate into three coloured copies instead of fringing.
   */
  chromaticAberration?: number;
  /** Steps in the spectral sweep. Under three the sweep bands visibly. */
  chromaticSamples?: number;
  /**
   * How strongly flares are suppressed near the optical axis, 0 to 1.
   *
   * Every family's coordinates converge there, so without it a source draws
   * every ghost on top of itself.
   */
  vignette?: number;
  /**
   * The diaphragm's diffraction spikes.
   *
   * Needs a diaphragm: with {@link PostProcessingComponentOptions.blades} under
   * three the aperture is round and produces none, unless
   * {@link LensFlareComponentOptions.streakDirections} names axes directly.
   */
  streakIntensity?: number;
  /**
   * Length of a whole spike, as a fraction of viewport width — it reaches half
   * of this in each direction from the source. 0.5 spans half the frame; 2 runs
   * off both edges, which a bright enough source really does.
   */
  streakLength?: number;
  /**
   * Brightness a pixel needs to spike, on top of the flare threshold.
   *
   * Its own cutoff because a spike is the peak's artifact: what should streak
   * is the few sources bright enough to diffract visibly, not everything that
   * cleared the threshold for a ghost.
   */
  streakThreshold?: number;
  /** Rotates the spikes, in radians, on top of the diaphragm's own rotation. */
  streakRotation?: number;
  /**
   * Passes the streak filter is allowed, each six taps at an eighth resolution.
   *
   * A budget, not a length: how many are used follows from
   * {@link LensFlareComponentOptions.streakLength}, because the stride can only
   * grow so far between passes before the spike breaks into beads, and reaching
   * further than that costs another pass. Set below what a length needs and the
   * spike comes out short rather than beaded.
   */
  streakIterations?: number;
  /**
   * Spike axes, or 0 to take them from the diaphragm.
   *
   * 1 is the single streak a cylindrical anamorphic element gives, which is not
   * the aperture's doing and so has no blade count behind it. Each axis is
   * bidirectional, so it draws two spikes.
   */
  streakDirections?: number;
}

export interface LutComponentOptions {
  texture: GpuTexture;
}

export interface ColorCorrectionComponentOptions {
  brightness?: number;
  contrast?: number;
  saturation?: number;
  hue?: number;
}

export interface VignetteComponentOptions {
  radius?: number;
  intensity?: number;
}

export interface FilmGrainComponentOptions {
  quality?: number;
  size?: number;
  intensity?: number;
  colorIntensity?: number;
  luminanceIntensity?: number;
  speed?: number;
}

/**
 * Dithers the output where its format rounds (8 and 10-bit), hiding banding in
 * smooth gradients. Leave off for an image meant for further editing: export
 * the float image instead.
 */
export interface DitherComponentOptions {
  /**
   * Vary the pattern every frame so it averages out on screen. Off for a static
   * one.
   */
  temporal?: boolean;
}

export interface PostProcessingComponentOptions {
  ssao?: SSAOComponent;
  dof?: DoFComponent;
  bloom?: BloomComponent;
  fog?: FogComponent;
  vignette?: VignetteComponent;
  lut?: LutComponentOptions;
  colorCorrection?: ColorCorrectionComponent;
  fxaa?: FXAAComponent;
  smaa?: SMAAComponent;
  taa?: TAAComponent;
  motionBlur?: MotionBlurComponent;
  msaa?: MSAAComponent;
  filmGrain?: FilmGrainComponent;
  dither?: DitherComponent;
  lensFlare?: LensFlareComponent;
  /**
   * Diaphragm blades. Under three the aperture is round.
   *
   * On the parent rather than on one effect because more than one images it:
   * {@link DoFComponentOptions} draws its bokeh as the opening itself, and
   * {@link LensFlareComponentOptions} draws its starburst as that opening's
   * diffraction pattern — one lens, so one description.
   *
   * The bokeh's shape holds at every defocus amount, as a real aperture's does:
   * a six-bladed diaphragm is hexagonal whether the disc is three pixels or
   * three hundred. What makes a small bokeh look round is that a three-pixel
   * hexagon cannot be resolved, which is a sampling limit rather than the shape
   * changing.
   */
  blades?: number;
  /** Diaphragm rotation in radians. */
  bladeRotation?: number;
  /**
   * Rounds the blades off, 0 straight to 1 circular.
   *
   * Rounds the starburst away with them: a curved blade has no straight edge to
   * diffract a spike off, so a fully circular diaphragm produces none.
   */
  bladeCurvature?: number;
  /**
   * Grading exposure in stops, applied after every effect and before the tone
   * map — positive brightens.
   *
   * Distinct from {@link CameraComponentOptions}' exposure, which is the
   * sensor's: this brightens the bloom and flare already in the image, where
   * opening the camera up produces more of them.
   */
  exposure?: number;
  /**
   * Tone map operator, or null to leave the image linear and un-mapped: values
   * above 1 are kept, in `rgba16float`, until the canvas clips them.
   */
  toneMap?:
    | "aces"
    | "acesHill"
    | "agx"
    | "agxGolden"
    | "agxNeedle"
    | "agxPunchy"
    | "filmic"
    | "hejl"
    | "lottes"
    | "neutral"
    | "reinhard"
    | "reinhard2"
    | "reinhardJodie"
    | "uchimura"
    | "uncharted2"
    | "unreal"
    | null;
  opacity?: number;
}

/**
 * The post-processing factory, doubling as a namespace of subcomponent
 * factories: `postProcessing.ssao`, `.dof`, ...
 */
export interface PostProcessingFactory {
  (options?: PostProcessingComponentOptions): PostProcessingComponent;
  ssao: (options?: SSAOComponentOptions) => SSAOComponent;
  dof: (options?: DoFComponentOptions) => DoFComponent;
  msaa: (options?: MSAAComponentOptions) => MSAAComponent;
  fxaa: (options?: FXAAComponentOptions) => FXAAComponent;
  smaa: (options?: SMAAComponentOptions) => SMAAComponent;
  taa: (options?: TAAComponentOptions) => TAAComponent;
  motionBlur: (options?: MotionBlurComponentOptions) => MotionBlurComponent;
  fog: (options?: FogComponentOptions) => FogComponent;
  bloom: (options?: BloomComponentOptions) => BloomComponent;
  vignette: (options?: VignetteComponentOptions) => VignetteComponent;
  lut: (options: LutComponentOptions) => LutComponentOptions;
  colorCorrection: (
    options?: ColorCorrectionComponentOptions,
  ) => ColorCorrectionComponent;
  filmGrain: (options?: FilmGrainComponentOptions) => FilmGrainComponent;
  dither: (options?: DitherComponentOptions) => DitherComponent;
  lensFlare: (options?: LensFlareComponentOptions) => LensFlareComponent;
}

/** A post-processing component: its options, with the factory defaults applied. */
export type PostProcessingComponent = PostProcessingComponentOptions &
  Required<
    Pick<
      PostProcessingComponentOptions,
      | "exposure"
      | "toneMap"
      | "opacity"
      | "blades"
      | "bladeRotation"
      | "bladeCurvature"
    >
  >;

/** Post Processing component */
const postProcessing = ((
  options?: PostProcessingComponentOptions,
): PostProcessingComponent => ({
  // msaa
  // ssao
  // dof
  // aa
  // fog
  // bloom
  // vignette
  // lut
  // colorCorrection
  // filmGrain
  // dither
  // Grading exposure, in stops, on top of the camera's — the image is already
  // exposed by the time it gets here, so this brightens the bloom and flare
  // that are in it rather than causing more of them.
  exposure: 0,
  toneMap: "aces",
  opacity: 1,

  // The diaphragm. Here rather than on one effect because two of them image it
  // and would otherwise disagree about the same lens: depth of field's bokeh is
  // the opening itself, and the lens flare's starburst is its diffraction
  // pattern. Circular under three blades.
  blades: 0,
  bladeRotation: 0,
  bladeCurvature: 0,
  ...options,
})) as PostProcessingFactory;

/** An SSAO component: its options, with the factory defaults applied. */
export type SSAOComponent = SSAOComponentOptions &
  Required<
    Pick<
      SSAOComponentOptions,
      | "type"
      | "mix"
      | "radius"
      | "brightness"
      | "contrast"
      | "saoSamples"
      | "intensity"
      | "bias"
      | "spiralTurns"
      | "blurRadius"
      | "blurSharpness"
      | "slices"
      | "stepsPerSlice"
      | "bentNormals"
      | "radiusMultiplier"
      | "falloffRange"
      | "sampleDistributionPower"
      | "thinOccluderCompensation"
      | "finalValuePower"
      | "depthMipSamplingOffset"
      | "denoisePasses"
      | "denoiseBlurBeta"
    >
  >;

/** Post Processing SSAO subcomponent */
postProcessing.ssao = (options?: SSAOComponentOptions): SSAOComponent => ({
  type: "sao", // "gtao",
  mix: 1,
  // Shared with GTAO, which scales it by radiusMultiplier.
  radius: 0.5, // m
  brightness: 0,
  contrast: 1,
  // SAO. The supplemental's NUM_SAMPLES; NUM_SPIRAL_TURNS is prime to it, so
  // the taps land on a uniform angular grid.
  saoSamples: 11,
  // The reference's defaults, and intensity transfers regardless of radius:
  // our falloff is normalized by radius^2, so the sum already carries the
  // 1/radius^6 the reference applies separately as intensityDivR6.
  intensity: 1,
  bias: 0.01, // m
  spiralTurns: 7,
  // Reference's R * SCALE: nine taps two pixels apart. Pixels rather than a
  // fraction of the viewport, because the noise it removes is per pixel — a
  // fixed reach averages a fixed number of independent estimates whatever the
  // resolution, where a fraction would spread the same nine taps thinner.
  blurRadius: 8, // px
  blurSharpness: 10,
  // GTAO. XeGTAO's own defaults, including the slice count: its "high" preset
  // takes three, which is tuned for exactly the temporal accumulation `taa`
  // provides — cycling the noise index rotates the slice azimuths and the
  // history averages the error between them out. Without `taa` three slices
  // leaves low-frequency blotching a spatial denoiser cannot remove (a 3x3
  // filter takes ~7x off the high-frequency noise but only ~1.4x off that), so
  // raise this to six there instead; nine is the reference's "ultra".
  slices: 3,
  /** Steps along each slice: the total tap count is slices * this. */
  stepsPerSlice: 3,
  bentNormals: false,
  radiusMultiplier: 1.457,
  falloffRange: 0.615,
  sampleDistributionPower: 2,
  thinOccluderCompensation: 0,
  finalValuePower: 2.2,
  depthMipSamplingOffset: 3.3,
  denoisePasses: 1,
  denoiseBlurBeta: 1.2,
  ...options,
});

/** A DoF component: its options, with the factory defaults applied. */
export type DoFComponent = DoFComponentOptions &
  Required<
    Pick<
      DoFComponentOptions,
      | "physical"
      | "focusDistance"
      | "focusOnScreenPoint"
      | "screenPoint"
      | "focusScale"
      | "blurriness"
      | "focusRange"
      | "focusFalloff"
      | "maxCoCRadius"
      | "nearRings"
      | "farRings"
      | "samples"
      | "ringOcclusion"
      | "postFilter"
      | "transitionBlur"
      | "chromaticAberration"
      | "luminanceThreshold"
      | "luminanceGain"
      | "luminanceKnee"
      | "debug"
    >
  >;

/** Post Processing DoF subcomponent */
postProcessing.dof = (options?: DoFComponentOptions): DoFComponent => ({
  // The camera's own optics. False swaps in the three artistic knobs below,
  // which describe the same curve without asking for a lens.
  physical: true,
  focusDistance: 7, // m
  focusOnScreenPoint: false,
  screenPoint: [0.5, 0.5],

  // Physical only: the f-stop and the focal length decide the blur, and this is
  // the override for a shot that wants more than the lens gives.
  focusScale: 1,

  // Artistic only.
  blurriness: 0.03,
  focusRange: 1, // m
  focusFalloff: 1,

  // Radius cap as a fraction of viewport height. The ring caps bound what the
  // gather may spend reaching it; below that the count follows the radius.
  maxCoCRadius: 0.05,
  // One per field: their spans are not comparable, so a shared cap starves the
  // near field, whose span is the neighbourhood's rather than the pixel's.
  nearRings: 8,
  farRings: 8,
  samples: 6,
  ringOcclusion: true,
  postFilter: true,
  transitionBlur: true,

  chromaticAberration: 0.05,
  luminanceThreshold: 0.7,
  // Off: an unclamped HDR gather already spreads a highlight's energy over its
  // disc correctly, so this is an artistic punch-up and not a correction.
  luminanceGain: 0,
  luminanceKnee: 0.5,
  debug: false,
  ...options,
});

/** An MSAA component: its options, with the factory defaults applied. */
export type MSAAComponent = MSAAComponentOptions &
  Required<Pick<MSAAComponentOptions, "sampleCount">>;

/** Post Processing MSAA subcomponent */
postProcessing.msaa = (options?: MSAAComponentOptions): MSAAComponent => ({
  sampleCount: 4,
  ...options,
});

/** An FXAA component: its options, with the factory defaults applied. */
export type FXAAComponent = FXAAComponentOptions &
  Required<Pick<FXAAComponentOptions, "quality" | "subPixelQuality">>;

/** Post Processing FXAA subcomponent */
postProcessing.fxaa = (options?: FXAAComponentOptions): FXAAComponent => ({
  quality: 3,
  subPixelQuality: 0.75, // (0, 1]
  ...options,
});

/** An SMAA component: its options, with the factory defaults applied. */
export type SMAAComponent = SMAAComponentOptions &
  Required<
    Pick<
      SMAAComponentOptions,
      | "quality"
      | "edges"
      | "predication"
      | "predicationThreshold"
      | "predicationScale"
      | "predicationStrength"
      | "mode"
      | "reprojection"
      | "reprojectionWeightScale"
    >
  >;

/** Post Processing SMAA subcomponent */
postProcessing.smaa = (options?: SMAAComponentOptions): SMAAComponent => ({
  quality: 2, // [0, 3]
  edges: "luma", // "depth" | "color"
  predication: false,
  predicationThreshold: 0.01,
  predicationScale: 2,
  predicationStrength: 0.4,
  mode: "1x", // "t2x"
  reprojection: true,
  reprojectionWeightScale: 30,
  ...options,
});

/** A TAA component: its options, with the factory defaults applied. */
export type TAAComponent = TAAComponentOptions &
  Required<
    Pick<
      TAAComponentOptions,
      | "blendFactor"
      | "varianceGamma"
      | "sharpness"
      | "disocclusionTolerance"
      | "debug"
    >
  >;

/** Post Processing TAA subcomponent */
postProcessing.taa = (options?: TAAComponentOptions): TAAComponent => ({
  // Ten frames of accumulation. Low enough that a disoccluded pixel is back to
  // single-frame quality within a few frames, high enough that the jitter
  // sequence completes inside the window it averages over.
  blendFactor: 0.1,
  // Widens the rounded min/max box for content whose real range exceeds one
  // 3x3; it cannot narrow it, so this is a ghosting control rather than the
  // knob that decides whether edges settle.
  varianceGamma: 1.25,
  // Off. Resampling and reblending the history every frame does soften the
  // image, and this is what wins that back — but how much is wanted depends on
  // the content, and a sharpener left at a value nobody chose is how ringing
  // gets shipped. 0.5 is a reasonable place to start.
  sharpness: 0,
  // Two percent of the depth being tested, which is loose enough that a surface
  // moving towards the camera is not mistaken for a different one — a metre per
  // second at ten metres shifts depth by well under a percent per frame — and
  // tight enough to catch an occluder giving way to what was behind it.
  disocclusionTolerance: 0.02,
  debug: false,
  ...options,
});

/** A motion blur component: its options, with the factory defaults applied. */
export type MotionBlurComponent = MotionBlurComponentOptions &
  Required<
    Pick<
      MotionBlurComponentOptions,
      | "intensity"
      | "samples"
      | "tileSize"
      | "centerWeightBias"
      | "directionBlend"
      | "jitterScale"
      | "tileBlend"
    >
  >;

/** Post Processing Motion Blur subcomponent */
postProcessing.motionBlur = (
  options?: MotionBlurComponentOptions,
): MotionBlurComponent => ({
  // The reference's own settings, which it uses unchanged across every scene
  // it reports: {N, r, rho, gamma, xi} = {35, 40, 1, 40, 27}.
  intensity: 1,
  samples: 35,
  tileSize: 40,
  centerWeightBias: 40,
  directionBlend: 1.5,
  jitterScale: 27,
  tileBlend: 1,
  ...options,
});

/** A fog component: its options, with the factory defaults applied. */
export type FogComponent = FogComponentOptions &
  Required<
    Pick<
      FogComponentOptions,
      | "color"
      | "start"
      | "density"
      | "maxOpacity"
      | "cutoffDistance"
      | "sunPosition"
      | "sunDispertion"
      | "sunIntensity"
      | "sunColor"
      | "inscatteringCoeffs"
    >
  >;

/** Post Processing Fog subcomponent */
postProcessing.fog = (options?: FogComponentOptions): FogComponent => ({
  color: [0.5, 0.5, 0.5],
  start: 5,
  density: 0.15,
  maxOpacity: 1,
  cutoffDistance: Infinity,

  sunPosition: [1, 1, 1],
  sunDispertion: 0.2,
  sunIntensity: 0.1,
  sunColor: [0.98, 0.98, 0.7],
  inscatteringCoeffs: [0.3, 0.3, 0.3],
  ...options,
});

/** A bloom component: its options, with the factory defaults applied. */
export type BloomComponent = BloomComponentOptions &
  Required<
    Pick<
      BloomComponentOptions,
      | "quality"
      | "colorFunction"
      | "threshold"
      | "softKnee"
      | "source"
      | "radius"
      | "intensity"
    >
  >;

/** Post Processing Bloom subcomponent */
postProcessing.bloom = (options?: BloomComponentOptions): BloomComponent => ({
  quality: 1,
  colorFunction: "luma", // "average" | "luminance"
  threshold: 1,
  softKnee: 0.5,
  source: false,
  radius: 1,
  intensity: 0.1,
  ...options,
});

/** A lens flare component: its options, with the factory defaults applied. */
export type LensFlareComponent = LensFlareComponentOptions &
  Required<
    Pick<
      LensFlareComponentOptions,
      | "intensity"
      | "tint"
      | "threshold"
      | "softKnee"
      | "source"
      | "clamp"
      | "blur"
      | "ghosts"
      | "ghostIntensity"
      | "reversedIntensity"
      | "warpedIntensity"
      | "ghostStart"
      | "ghostSpacing"
      | "ghostDimmer"
      | "haloIntensity"
      | "haloRadius"
      | "chromaticAberration"
      | "chromaticSamples"
      | "vignette"
      | "streakIntensity"
      | "streakLength"
      | "streakThreshold"
      | "streakRotation"
      | "streakIterations"
      | "streakDirections"
    >
  >;

/** Post Processing Lens Flare subcomponent */
postProcessing.lensFlare = (
  options?: LensFlareComponentOptions,
): LensFlareComponent => ({
  intensity: 1,
  tint: [1, 1, 1],
  // Its own cutoff rather than bloom's: bloom glares off anything above the
  // display's white, a flare only off a source bright enough to reflect between
  // lens elements, so this sits well above it.
  threshold: 3,
  softKnee: 0.5,
  source: false, // "bloom"
  // Visible flare length scales with source brightness, so an unbounded HDR
  // highlight draws spikes off the edge of the frame. Unity's bloom carries the
  // same control for the same reason.
  clamp: 50,
  // Two levels of dual-filter blur. The families magnify what they read, and a
  // quarter-resolution pass has no detail to magnify.
  blur: 2,

  // Ghosts on the far side of the optical axis, the same on the near side, and
  // the polar family. Two of the three are on: the reversed set is the same
  // discs mirrored, and having all three at full strength reads as clutter
  // rather than as more lens.
  ghosts: 4,
  ghostIntensity: 1,
  reversedIntensity: 0.5,
  warpedIntensity: 0,
  ghostStart: 1.25,
  ghostSpacing: 1.5,
  ghostDimmer: 0.8,

  haloIntensity: 0.4,
  haloRadius: 0.4,

  // Fraction of a full sweep, applied radially. Small: past a few percent the
  // families separate into three coloured copies rather than fringing.
  chromaticAberration: 0.02,
  chromaticSamples: 4,

  // Full suppression on the axis, since every family converges there.
  vignette: 1,

  // Off by default. Spikes need a diaphragm to diffract off, and `blades` is 0
  // — a round aperture — unless the scene says otherwise.
  streakIntensity: 0,
  // Whole spike, as a fraction of viewport width: half the frame, so it reaches
  // a quarter of it either side of the source.
  streakLength: 0.5,
  streakThreshold: 0,
  streakRotation: 0, // rad, added to bladeRotation
  // A ceiling on the passes, not the number of them: the length decides how
  // many are needed, and five covers the longest spike worth drawing at 4K.
  streakIterations: 5,
  // 0 takes the axes from the diaphragm and draws its starburst; 1 is the
  // single streak a cylindrical anamorphic element gives, which has no blade
  // count behind it.
  streakDirections: 0,
  ...options,
});

/** A vignette component: its options, with the factory defaults applied. */
export type VignetteComponent = VignetteComponentOptions &
  Required<Pick<VignetteComponentOptions, "radius" | "intensity">>;

/** Post Processing Vignette subcomponent */
postProcessing.vignette = (
  options?: VignetteComponentOptions,
): VignetteComponent => ({
  radius: 0.8,
  intensity: 0.2,
  ...options,
});

/** A dither component: its options, with the factory defaults applied. */
export type DitherComponent = DitherComponentOptions &
  Required<Pick<DitherComponentOptions, "temporal">>;

/** Post Processing dither subcomponent */
postProcessing.dither = (
  options?: DitherComponentOptions,
): DitherComponent => ({
  temporal: true,
  ...options,
});

/** Post Processing LUT subcomponent */
postProcessing.lut = (options: LutComponentOptions): LutComponentOptions => ({
  // texture,
  ...options,
});

/** A color correction component: its options, with the factory defaults applied. */
export type ColorCorrectionComponent = ColorCorrectionComponentOptions &
  Required<
    Pick<
      ColorCorrectionComponentOptions,
      "brightness" | "contrast" | "saturation" | "hue"
    >
  >;

/** Post Processing Color Correction subcomponent */
postProcessing.colorCorrection = (
  options?: ColorCorrectionComponentOptions,
): ColorCorrectionComponent => ({
  brightness: 0,
  contrast: 1,
  saturation: 1,
  hue: 0,
  ...options,
});

/** A film grain component: its options, with the factory defaults applied. */
export type FilmGrainComponent = FilmGrainComponentOptions &
  Required<
    Pick<
      FilmGrainComponentOptions,
      | "quality"
      | "size"
      | "intensity"
      | "colorIntensity"
      | "luminanceIntensity"
      | "speed"
    >
  >;

/** Post Processing Film Grain subcomponent */
postProcessing.filmGrain = (
  options?: FilmGrainComponentOptions,
): FilmGrainComponent => ({
  quality: 2,
  size: 1.6,
  intensity: 0.05,
  colorIntensity: 0.6,
  luminanceIntensity: 1,
  speed: 0.5,
  ...options,
});

export default postProcessing;
