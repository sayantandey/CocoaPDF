"use strict";

const { execFileSync } = require("node:child_process");
const path = require("node:path");
const { Arch } = require("electron-builder");

module.exports = function beforePack(context) {
  const targetArch = Arch[context.arch];
  if (context.electronPlatformName !== process.platform || targetArch !== process.arch) {
    throw new Error("Build CocoaPDF Desktop on a native runner for the requested OS and architecture.");
  }
  const python = process.env.COCOAPDF_BUILD_PYTHON || (process.platform === "win32" ? "python" : "python3");
  execFileSync(python, [path.join(__dirname, "bundle_engine.py"), targetArch], {
    stdio: "inherit",
    windowsHide: true,
  });
};
