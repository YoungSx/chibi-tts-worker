/// <reference lib="esnext.disposable" />
/* tslint:disable */
/* eslint-disable */

export class Recognizer {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * The model in the GGUF file written where `reserve` pointed.
     */
    static from_reserved(): Recognizer;
    kinds(): string;
    /**
     * 16 kHz audio -> {kana, ctc, beam, prefix, cands, sel, frames, nodes, time} as JSON.
     */
    recognize(samples: Int16Array | number[]): string;
    /**
     * 16 kHz audio through the streaming encoder -> {kana, ctc, frames, chunks} as JSON.
     */
    stream(samples: Int16Array | number[]): string;
}

export function discard_reserved(): void;

export function heap(): Float64Array;

export function reserve(length: number): number;

export function reset_peak(): void;

export function wasm_memory(): any;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_recognizer_free: (a: number, b: number) => void;
    readonly discard_reserved: () => void;
    readonly heap: () => [number, number];
    readonly recognizer_from_reserved: () => [number, number, number];
    readonly recognizer_kinds: (a: number) => [number, number];
    readonly recognizer_recognize: (a: number, b: number, c: number) => [number, number];
    readonly recognizer_stream: (a: number, b: number, c: number) => [number, number];
    readonly reserve: (a: number) => [number, number, number];
    readonly reset_peak: () => void;
    readonly wasm_memory: () => any;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_start: () => void;
}

export type SyncInitInput = BufferSource | WebAssembly.Module;

/**
 * Instantiates the given `module`, which can either be bytes or
 * a precompiled `WebAssembly.Module`.
 *
 * @param {{ module: SyncInitInput }} module - Passing `SyncInitInput` directly is deprecated.
 *
 * @returns {InitOutput}
 */
export function initSync(module: { module: SyncInitInput } | SyncInitInput): InitOutput;

/**
 * If `module_or_path` is {RequestInfo} or {URL}, makes a request and
 * for everything else, calls `WebAssembly.instantiate` directly.
 *
 * @param {{ module_or_path: InitInput | Promise<InitInput> }} module_or_path - Passing `InitInput` directly is deprecated.
 *
 * @returns {Promise<InitOutput>}
 */
export default function __wbg_init (module_or_path?: { module_or_path: InitInput | Promise<InitInput> } | InitInput | Promise<InitInput>): Promise<InitOutput>;
