#!/usr/bin/env node
import path from "node:path";
import { ensureBespritedBundle, ensureBespritedRuntimeWebBundle } from "./install";

async function main() {
  const args = process.argv.slice(2);
  const legacy = args.includes("--legacy");
  const positional = args.filter((a) => !a.startsWith("--"));
  const target = positional[0] || process.env.BESPRITED_DIR;
  if (!target) {
    console.error("Usage: besprited-install [--legacy] <target-directory>");
    process.exitCode = 1;
    return;
  }
  const directory = path.resolve(target);
  if (legacy) {
    const result = await ensureBespritedBundle({ directory });
    console.log(
      result.installed
        ? `Installed legacy Besprited bundle into ${result.directory}`
        : `Legacy Besprited bundle already up to date in ${result.directory}`
    );
    return;
  }
  const result = await ensureBespritedRuntimeWebBundle({ directory });
  console.log(
    result.installed
      ? `Installed Besprited shared web bundle (${result.revision.slice(0, 9)}) into ${result.directory}`
      : `Besprited shared web bundle (${result.revision.slice(0, 9)}) already up to date in ${result.directory}`
  );
}

void main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exitCode = 1;
});
