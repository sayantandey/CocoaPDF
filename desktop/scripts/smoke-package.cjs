"use strict";

const { execFileSync } = require("node:child_process");
const path = require("node:path");

const [executable] = process.argv.slice(2);
if (!executable) {
  throw new Error("Pass the packaged desktop executable to smoke-test.");
}
execFileSync(path.resolve(executable), ["--desktop-smoke"], {
  stdio: "inherit",
  timeout: 180_000,
  windowsHide: true,
});
