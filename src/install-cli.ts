#!/usr/bin/env node
import path from "node:path";
import { ensureBespritedBundle } from "./install";

async function main() {
  const target = process.argv[2] || process.env.BESPRITED_DIR;
  if (!target) {
    console.error("Usage: besprited-install <target-directory>");
    process.exitCode = 1;
    return;
  }
  const result = await ensureBespritedBundle({ directory: path.resolve(target) });
  console.log(
    result.installed
      ? `Installed Besprited bundle into ${result.directory}`
      : `Besprited bundle already up to date in ${result.directory}`
  );
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
