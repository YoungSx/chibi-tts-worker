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
