import { createHash } from "node:crypto";
import { copyFile, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { gunzipSync } from "node:zlib";
import { unzipSync } from "fflate";
import {
  BESPRITED_BUNDLE_FILES,
  BESPRITED_RELEASE_SHA256,
  BESPRITED_RELEASE_VERSION,
  BESPRITED_RUNTIME_LINUX_AMD64_SHA256,
  BESPRITED_RUNTIME_REVISION,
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

export interface InstallBespritedRuntimeWebOptions {
  directory: string;
  revision?: string;
  checksum?: string;
  tarballPath?: string;
  sourceDirectory?: string;
  cacheDirectory?: string;
  releaseRepo?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

function extractTarEntries(tarBytes: Uint8Array): Map<string, Uint8Array> {
  const entries = new Map<string, Uint8Array>();
  let offset = 0;
  let pendingLongName: string | undefined;
  while (offset + 512 <= tarBytes.length) {
    const header = tarBytes.subarray(offset, offset + 512);
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const rawName = Buffer.from(header.subarray(0, 100))
      .toString("utf8")
      .replace(/\0.*$/, "");
    const rawPrefix = Buffer.from(header.subarray(345, 500))
      .toString("utf8")
      .replace(/\0.*$/, "");
    const sizeText = Buffer.from(header.subarray(124, 136))
      .toString("latin1")
      .replace(/\0.*$/, "")
      .trim();
    if (!/^[0-7]*$/.test(sizeText)) throw new Error("Invalid runtime tar size");
    const size = sizeText ? parseInt(sizeText, 8) : 0;
    if (!Number.isSafeInteger(size) || size < 0 || offset + 512 + size > tarBytes.length) {
      throw new Error("Malformed Besprited runtime tar archive");
    }
    const typeFlag = header[156] === 0 ? "0" : String.fromCharCode(header[156]);
    const body = tarBytes.subarray(offset + 512, offset + 512 + size);
    offset += 512 + Math.ceil(size / 512) * 512;

    if (typeFlag === "L") {
      pendingLongName = Buffer.from(body).toString("utf8").replace(/\0.*$/, "");
      continue;
    }
    const fullName = (pendingLongName ?? (rawPrefix ? `${rawPrefix}/${rawName}` : rawName)).replace(
      /^\.\/+/,
      ""
    );
    pendingLongName = undefined;
    if (typeFlag === "0") {
      entries.set(fullName, body);
    }
  }
  return entries;
}

export async function ensureBespritedRuntimeWebBundle(
  options: InstallBespritedRuntimeWebOptions
): Promise<{ directory: string; installed: boolean; revision: string }> {
  const revision = options.revision ?? BESPRITED_RUNTIME_REVISION;
  const checksum = options.checksum ?? BESPRITED_RUNTIME_LINUX_AMD64_SHA256;
  const directory = path.resolve(options.directory);

  if (await isBespritedInstalled(directory, checksum)) {
    return { directory, installed: false, revision };
  }

  const defaultCache =
    options.cacheDirectory ?? path.join(os.homedir(), ".cache", "besprited", `runtime-${revision}`);
  const candidateDirs = [
    options.sourceDirectory,
    process.env.BESPRITED_SOURCE_DIR,
    defaultCache,
    process.env.BESPRITED_CACHE_DIR,
  ].filter((v): v is string => Boolean(v && v.trim()));

  for (const candidate of candidateDirs) {
    if (await copyVerifiedDirectory(candidate, directory, checksum)) {
      return { directory, installed: true, revision };
    }
  }

  let archiveBytes: Uint8Array | undefined;
  const candidateTarballs = [
    options.tarballPath,
    process.env.BESPRITED_RUNTIME_TARBALL,
  ].filter((v): v is string => Boolean(v && v.trim()));

  for (const tarPath of candidateTarballs) {
    try {
      const bytes = await readFile(tarPath);
      if (sha256Hex(bytes) === checksum) {
        archiveBytes = new Uint8Array(bytes);
        break;
      }
    } catch {
      // Fall back to HTTPS download
    }
  }

  if (!archiveBytes) {
    const fetchFn = options.fetchImpl ?? fetch;
    const timeoutMs = options.timeoutMs ?? 180_000;
    const repo = options.releaseRepo ?? "hiddenswitch/besprited-mcp";
    const url = `https://github.com/${repo}/releases/download/runtime-${revision}/runtime-linux-amd64.tar.gz`;
    const response = await fetchFn(url, { signal: AbortSignal.timeout(timeoutMs) });
    if (!response.ok) {
      throw new Error(`Fetching Besprited runtime web bundle failed (${response.status})`);
    }
    archiveBytes = new Uint8Array(await response.arrayBuffer());
  }

  if (sha256Hex(archiveBytes) !== checksum) {
    throw new Error("Besprited runtime archive checksum mismatch");
  }

  const tarEntries = extractTarEntries(gunzipSync(archiveBytes, { maxOutputLength: 512 << 20 }));
  const embeddedRevision = Buffer.from(tarEntries.get("runtime/REVISION") ?? [])
    .toString("utf8")
    .trim();
  if (embeddedRevision !== revision) {
    throw new Error(`Besprited runtime revision mismatch: expected ${revision}, got ${embeddedRevision}`);
  }

  const resolvedFiles: Record<string, Uint8Array> = {
    "besprited.html": tarEntries.get("runtime/web/besprited.html")!,
    "besprited.js": tarEntries.get("runtime/web/besprited.js")!,
    "besprited.wasm": tarEntries.get("runtime/web/besprited.wasm")!,
    "besprited.data": tarEntries.get("runtime/web/besprited.data")!,
    "LICENSE.txt": tarEntries.get("runtime/LICENSE.txt")!,
    "README.md":
      tarEntries.get("runtime/README.md") ??
      new TextEncoder().encode(`Besprited shared-document WebAssembly bundle (${revision})\n`),
  };

  await mkdir(directory, { recursive: true });
  const files: Record<string, string> = {};
  for (const name of BESPRITED_BUNDLE_FILES) {
    const bytes = resolvedFiles[name];
    if (!bytes) {
      throw new Error(`Besprited runtime archive missing ${name}`);
    }
    files[name] = sha256Hex(bytes);
    const temp = path.join(directory, `${name}.${process.pid}`);
    await writeFile(temp, bytes);
    await rename(temp, path.join(directory, name));
  }

  const manifestData = JSON.stringify({ archive: checksum, revision, files });
  const manifestTemp = path.join(directory, `manifest.json.${process.pid}`);
  await writeFile(manifestTemp, manifestData);
  await rename(manifestTemp, path.join(directory, "manifest.json"));

  if (path.resolve(defaultCache) !== directory) {
    await copyVerifiedDirectory(directory, defaultCache, checksum).catch(() => undefined);
  }
  return { directory, installed: true, revision };
}
