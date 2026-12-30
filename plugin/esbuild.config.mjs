import { copyFileSync } from "node:fs";
import esbuild from "esbuild";

await esbuild.build({
  entryPoints: ["src/main.ts"],
  bundle: true,
  format: "cjs",
  target: "es2020",
  platform: "browser",
  external: ["obsidian", "electron"],
  outfile: "dist/main.js",
  logLevel: "info",
});
// Obsidian wants the manifest at the repo root; copying it makes dist/ a complete plugin folder.
copyFileSync("../manifest.json", "dist/manifest.json");
