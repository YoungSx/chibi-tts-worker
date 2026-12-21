declare module "*.wasm?module" {
  const module: WebAssembly.Module;
  export default module;
}
declare module "*chibi-runtime/js/frontend.js" {
  interface Utterance { ids: number[]; stress: number[]; symbols: string[] }
  export function reader(symbols: string[]): {
    fromLayer1(symbols: string[], pitch: number[], pitchValues: number): Utterance | null;
  };
  export function finished(text: string): string;
  export function sentences(text: string): string[];
  export function shorter(text: string): string[];
}

declare module '*chibi-runtime/js/layer1.mjs' {
  export function layer1(reading: string, options?: { sentence?: string }): { symbols: string[]; pitch: number[] };
}
declare module '*chibi-runtime/js/llm.mjs' {
  export function prompt(chat: { head: string; user: string; assistant: string; end: string; first_user: string; turns: number }, card: string, messages: Array<{ role: 'user' | 'assistant'; content: string }>): string;
}
