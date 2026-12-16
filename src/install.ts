import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { unzipSync } from "fflate";
import {
  BESPRITED_BUNDLE_FILES,
  BESPRITED_RELEASE_SHA256,
  BESPRITED_RELEASE_VERSION,
} from "./operations";

export interface InstallBespritedOptions {
  directory: string;
  version?: string;
  checksum?: string;
  cacheDirectory?: string;
  sourceDirectory?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

interface BespritedManifest {
  archive: string;
  files: Record<string, string>;
}

const sha256Hex = (data: Uint8Array | Buffer): string =>
  createHash("sha256").update(data).digest("hex");

export async function isBespritedInstalled(
  directory: string,
  checksum: string = BESPRITED_RELEASE_SHA256
): Promise<boolean> {
  try {
    const manifestPath = path.join(directory, "manifest.json");
    const manifest = JSON.parse(await readFile(manifestPath, "utf8")) as BespritedManifest;
    if (manifest.archive !== checksum || !manifest.files) return false;
    const checks = await Promise.all(
      BESPRITED_BUNDLE_FILES.map(async (name) => {
        const bytes = await readFile(path.join(directory, name));
        return sha256Hex(bytes) === manifest.files[name];
      })
    );
    return checks.every(Boolean);
  } catch {
    return false;
  }
}

async function copyVerifiedDirectory(
  sourceDir: string,
  targetDir: string,
  checksum: string
): Promise<boolean> {
  if (path.resolve(sourceDir) === path.resolve(targetDir)) {
    return isBespritedInstalled(targetDir, checksum);
  }
  if (!(await isBespritedInstalled(sourceDir, checksum))) {
    return false;
  }
  await mkdir(targetDir, { recursive: true });
  const manifest = JSON.parse(
    await readFile(path.join(sourceDir, "manifest.json"), "utf8")
  ) as BespritedManifest;
  for (const name of BESPRITED_BUNDLE_FILES) {
    const temp = path.join(targetDir, `${name}.${process.pid}.${Date.now()}`);
    await copyFile(path.join(sourceDir, name), temp);
    await rename(temp, path.join(targetDir, name));
  }
  const manifestTemp = path.join(targetDir, `manifest.json.${process.pid}.${Date.now()}`);
  await writeFile(manifestTemp, JSON.stringify(manifest));
  await rename(manifestTemp, path.join(targetDir, "manifest.json"));
  return true;
}

export async function ensureBespritedBundle(
  options: InstallBespritedOptions
): Promise<{ directory: string; installed: boolean }> {
  const version = options.version ?? BESPRITED_RELEASE_VERSION;
  const checksum = options.checksum ?? BESPRITED_RELEASE_SHA256;
  const directory = path.resolve(options.directory);

  if (await isBespritedInstalled(directory, checksum)) {
    return { directory, installed: false };
  }

  const candidateSources = [
    options.sourceDirectory,
    process.env.BESPRITED_SOURCE_DIR,
    options.cacheDirectory,
    process.env.BESPRITED_CACHE_DIR,
    path.join(os.homedir(), ".cache", "besprited", version),
  ].filter((v): v is string => Boolean(v && v.trim()));

  for (const candidate of candidateSources) {
    if (await copyVerifiedDirectory(candidate, directory, checksum)) {
      return { directory, installed: true };
    }
  }

  const fetchFn = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? 120_000;
  const releaseRepos = ["hiddenswitch/forks-besprited", "hiddenswitch/Besprited"];
  let response: Response | undefined;
  for (const repo of releaseRepos) {
    const url = `https://github.com/${repo}/releases/download/${version}/besprited-browser-${version}.zip`;
    const candidate = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (candidate.ok) {
      response = candidate;
      break;
    }
    response = candidate;
  }
  if (!response || !response.ok) {
    throw new Error(`Fetching Besprited failed (${response?.status ?? "unreachable"})`);
  }
  const archive = new Uint8Array(await response.arrayBuffer());
  if (sha256Hex(archive) !== checksum) {
    throw new Error("Besprited archive checksum mismatch");
  }
  const entries = unzipSync(archive);
  await mkdir(directory, { recursive: true });
  const files: Record<string, string> = {};
  for (const name of BESPRITED_BUNDLE_FILES) {
    const bytes = entries[name];
    if (!bytes) {
      throw new Error(`Besprited archive missing ${name}`);
    }
    files[name] = sha256Hex(bytes);
    const temp = path.join(directory, `${name}.${process.pid}`);
    await writeFile(temp, bytes);
    await rename(temp, path.join(directory, name));
  }
  const manifestData = JSON.stringify({ archive: checksum, files });
  const manifestTemp = path.join(directory, `manifest.json.${process.pid}`);
  await writeFile(manifestTemp, manifestData);
  await rename(manifestTemp, path.join(directory, "manifest.json"));

  const defaultCache = options.cacheDirectory ?? path.join(os.homedir(), ".cache", "besprited", version);
  if (path.resolve(defaultCache) !== directory) {
    await copyVerifiedDirectory(directory, defaultCache, checksum).catch(() => undefined);
  }
  return { directory, installed: true };
}
