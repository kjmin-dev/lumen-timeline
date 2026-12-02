/** Reads the samples of CMAF fragments: each `moof` + `mdat` pair's timing and bytes. */
export interface FragmentSample {
    /** Decode time in the track's timescale. */
    readonly decode: number;
    readonly duration: number;
    /** Composition offset. */
    readonly offset: number;
    readonly sync: boolean;
    readonly data: Uint8Array;
}
/** The track defaults of an initialization segment's `trex`: duration, size and flags. */
export declare function initDefaults(init: Uint8Array): {
    duration: number;
    size: number;
    flags: number;
};
/** Every sample of every `moof` in `data`, in order. */
export declare function fragmentSamples(data: Uint8Array, defaults: {
    readonly duration: number;
    readonly size: number;
    readonly flags: number;
}): FragmentSample[];
