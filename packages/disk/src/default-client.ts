import { Archil, type ArchilOptions } from "./archil.js";

// The Archil client behind the top-level functions, here and in app packages
// such as @archildata/postgres. Built from env-based config (ARCHIL_API_KEY,
// ARCHIL_REGION) unless configure() passes options; configure() also swaps
// credentials mid-process.

let options: ArchilOptions | undefined;
let instance: Archil | undefined;

export function configure(opts: ArchilOptions): void {
  options = opts;
  instance = undefined;
}

export function defaultClient(): Archil {
  instance ??= new Archil(options);
  return instance;
}
