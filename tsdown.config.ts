import { rmSync } from "node:fs";

import { defineConfig } from "tsdown";

export default defineConfig({
  entry: {
    index: "src/index.ts",
    cli: "src/cli/index.ts",
  },
  format: ["esm"],
  dts: true,
  clean: true,
  sourcemap: true,
  target: "node22",
  platform: "node",
  onSuccess() {
    rmSync("dist/cli.d.mts", { force: true });
  },
});
