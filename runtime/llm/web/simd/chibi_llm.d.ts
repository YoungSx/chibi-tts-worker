/// <reference lib="esnext.disposable" />
/* tslint:disable */
/* eslint-disable */

export class Llm {
    private constructor();
    free(): void;
    [Symbol.dispose](): void;
    /**
     * Feeds the prompt, keeping what the cache shares with it, and returns how many tokens were fed.
     */
    begin(prompt: Uint32Array | number[]): number;
    bos(): number;
    context_size(): number;
    decode(ids: Uint32Array | number[]): string;
    defaults(): string;
    encode(text: string): Uint32Array;
    eos(): number;
    /**
     * The chat format and the sampling settings of the model file, as JSON: {chat: {head, user, assistant, end,
     * first_user, turns}, sampling: {temperature, top_k, top_p, repetition_penalty, max_new_tokens}}.
     */
    external_cache(enabled: boolean): void;
    /**
     * The model in the GGUF file written where `reserve` pointed.
     */
    static from_reserved(seed: number): Llm;
    kinds(): string;
    /**
     * The logits at every position of `ids`, from an empty cache, which is left empty.
     */
    logits_all(ids: Uint32Array | number[]): Float32Array;
    /**
     * The next token, fed into the cache; -1 at eos, which is not fed, and once the cache is full.
     */
    next(temperature: number, top_k: number, top_p: number, penalty: number): number;
    prefill(ids: Uint32Array | number[]): Float32Array;
    /**
     * A reply to `prompt`, keeping what the cache shares with it, as JSON:
     * {tokens, text, prefill_tokens, prefill_ms, step_ms (one per token), cache_bytes}.
     */
    reply(prompt: Uint32Array | number[], max: number, temperature: number, top_k: number, top_p: number, penalty: number): string;
    reset(): void;
}

export function discard_reserved(): void;

export function heap(): Float64Array;

export function reserve(length: number): number;

export function reset_peak(): void;

export function wasm_memory(): any;

export type InitInput = RequestInfo | URL | Response | BufferSource | WebAssembly.Module;

export interface InitOutput {
    readonly memory: WebAssembly.Memory;
    readonly __wbg_llm_free: (a: number, b: number) => void;
    readonly discard_reserved: () => void;
    readonly heap: () => [number, number];
    readonly llm_begin: (a: number, b: number, c: number) => [number, number, number];
    readonly llm_bos: (a: number) => number;
    readonly llm_context_size: (a: number) => number;
    readonly llm_decode: (a: number, b: number, c: number) => [number, number];
    readonly llm_defaults: (a: number) => [number, number];
    readonly llm_encode: (a: number, b: number, c: number) => [number, number];
    readonly llm_eos: (a: number) => number;
    readonly llm_external_cache: (a: number, b: number) => void;
    readonly llm_from_reserved: (a: number) => [number, number, number];
    readonly llm_kinds: (a: number) => [number, number];
    readonly llm_logits_all: (a: number, b: number, c: number) => [number, number, number, number];
    readonly llm_next: (a: number, b: number, c: number, d: number, e: number) => [number, number, number];
    readonly llm_prefill: (a: number, b: number, c: number) => [number, number, number, number];
    readonly llm_reply: (a: number, b: number, c: number, d: number, e: number, f: number, g: number, h: number) => [number, number, number, number];
    readonly llm_reset: (a: number) => void;
    readonly reserve: (a: number) => [number, number, number];
    readonly reset_peak: () => void;
    readonly wasm_memory: () => any;
    readonly __wbindgen_malloc: (a: number, b: number) => number;
    readonly __wbindgen_free: (a: number, b: number, c: number) => void;
    readonly __wbindgen_externrefs: WebAssembly.Table;
    readonly __externref_table_dealloc: (a: number) => void;
    readonly __wbindgen_realloc: (a: number, b: number, c: number, d: number) => number;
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
