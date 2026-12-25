import { createChangelistEnvironmentAtoms } from "@t3tools/client-runtime/state/changelists";

import { connectionAtomRuntime } from "../connection/runtime";

export const changelistEnvironment = createChangelistEnvironmentAtoms(connectionAtomRuntime);
