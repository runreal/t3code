import * as NodeModule from "node:module";

/**
 * The Perforce packages, loaded on first use: most servers never see a Perforce workspace. They
 * stay outside the bundle, and a single executable cannot `import()` what is outside it.
 */
const require = NodeModule.createRequire(import.meta.url);

export type P4Module = typeof import("@rip4/p4");
export type P4NativeModule = typeof import("@rip4/p4-native");
export type SwarmModule = typeof import("@rip4/swarm");

export const loadP4 = () => require("@rip4/p4") as P4Module;
export const loadP4Native = () => require("@rip4/p4-native") as P4NativeModule;
export const loadSwarm = () => require("@rip4/swarm") as SwarmModule;
