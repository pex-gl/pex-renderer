/**
 * One morphable attribute, blended element-wise: flat attribute data, as the
 * glTF loader produces, or one scalar or vector per vertex.
 */
export type MorphAttribute =
  | Int8Array
  | Uint8Array
  | Int16Array
  | Uint16Array
  | Uint32Array
  | Float32Array
  | (number | number[])[];

export interface MorphComponentOptions {
  /**
   * The unmorphed geometry attributes, keyed the way the geometry component
   * keys them.
   */
  sources: Record<string, MorphAttribute>;
  /**
   * Morph targets keyed by attribute, each holding one array per target — the
   * transpose of glTF's `mesh.primitive.targets`, which is an array of
   * attribute dictionaries. Same word, different shape.
   */
  targets: Record<string, MorphAttribute[]>;
  /** `sources` blended by `weights`, written each update; seeded from `sources`. */
  current?: Record<string, MorphAttribute>;
  weights?: number[];
}

/** The options, with the factory defaults applied. */
export type MorphComponent = MorphComponentOptions &
  Required<Pick<MorphComponentOptions, "weights" | "current">>;

/** Morph targets blended into the geometry by their weights. */
export default (options: MorphComponentOptions): MorphComponent => ({
  weights: [],
  current:
    options.current ||
    Object.keys(options.sources).reduce(
      (current: Record<string, MorphAttribute>, attribute) => {
        //TODO: MARCIN: is that cloning arrays per attribute? what if they are typed?
        current[attribute] = [...options.sources[attribute]!];
        return current;
      },
      {},
    ),
  ...options,
});
