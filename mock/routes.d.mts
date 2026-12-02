import type { Profile } from "../src/gate.js";

export interface CompiledRoute {
  method: string;
  re: RegExp;
}
export function compileRoutes(profile: Profile, tool: string): CompiledRoute[] | null;
export function outsideRoutes(routes: CompiledRoute[], method: string, url: string): string | null;
