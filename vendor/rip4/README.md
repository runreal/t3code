# Perforce client packages

`@rip4/p4`, `@rip4/p4-native` and `@rip4/swarm` from [runreal/rip4](https://github.com/runreal/rip4) (MIT), packed
with `vp run package:npm` there. They hold JavaScript only.

The native library, `@rip4/libp4x-<platform>-<arch>`, is not here. Until it is on npm, point
`RIP4_LIBP4X_PATH` at a local build of it. Without it the server uses the `p4` command.

Replace the `file:` entries in `apps/server/package.json` and `pnpm-workspace.yaml` with versions once
the packages are published, and delete this folder.
