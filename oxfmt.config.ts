import { defineConfig } from "oxfmt";
import config from "ultracite/oxfmt";

export default defineConfig({
  ...config,
  ignorePatterns: ["dist/**", "coverage/**"],
});
