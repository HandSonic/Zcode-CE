import { createHash } from "node:crypto";
import { createReadStream, createWriteStream, existsSync } from "node:fs";
import { copyFile, mkdir, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import unzipper from "unzipper";

// 固定发行资产和摘要，禁止把官方 Electron 或上游更新的归档误当成 Win7 运行时。
export const WINDOWS7_RUNTIME = Object.freeze({
  version: "44.2.0",
  source: "https://github.com/e3kskoy7wqk/Electron-for-windows-7/releases/tag/v44.2.0",
  url: "https://github.com/e3kskoy7wqk/Electron-for-windows-7/releases/download/v44.2.0/dist.zip",
  sha256: "c50ba2c10c87331ab961f60569e4d906c8514921ac17e138fd0da21ee4ddb2b1",
});

const ripgrepFile = "ripgrep-14.1.0-x86_64-pc-windows-msvc";
const ripgrepArchive = {
  url: `https://github.com/BurntSushi/ripgrep/releases/download/14.1.0/${ripgrepFile}.zip`,
  sha256: "fe4f75edfaa50f0d4fecbf47696b7629f3449c9c2c5a4da828753139e5a2e203",
};
const ripgrepBinarySha256 = "1dce02aae98c0a48c2644abd1849fb90406296d4e0c95e239f95242ee8480ff8";
const pcre2License = {
  url: "https://raw.githubusercontent.com/PCRE2Project/pcre2/pcre2-10.42/LICENCE",
  sha256: "87d884eceb7fc54611470ce9f74280d28612b0c877adfc767e9676892a638987",
};

export function isWindows7Build(env = process.env) {
  const value = env.ZCODE_WINDOWS7?.trim() ?? "";
  if (!["", "0", "1"].includes(value)) throw new Error("ZCODE_WINDOWS7 must be 0 or 1");
  return value === "1";
}

async function verifySha256(path, expectedHash, description) {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  if (hash.digest("hex") !== expectedHash) {
    throw new Error(`${description} SHA-256 mismatch: ${path}`);
  }
  return resolve(path);
}

export function verifyWindows7Archive(path, expectedHash = WINDOWS7_RUNTIME.sha256) {
  return verifySha256(path, expectedHash, "Win7 Electron");
}

export async function resolveWindows7BuilderOptions({ env = process.env, target }) {
  if (!isWindows7Build(env)) return {};
  if (target.os !== "win32" || target.arch !== "x64") {
    throw new Error("Win7 experimental builds require win32-x64");
  }
  if (!env.ZCODE_WIN7_ELECTRON_ZIP) throw new Error("Run pnpm bundle:desktop:win7 first");
  return {
    electronVersion: WINDOWS7_RUNTIME.version,
    electronDist: await verifyWindows7Archive(env.ZCODE_WIN7_ELECTRON_ZIP),
  };
}

export async function assertWindows7WinptyPayload(resourcesDir) {
  const directory = resolve(
    resourcesDir,
    "app.asar.unpacked/node_modules/node-pty/prebuilds/win32-x64",
  );
  for (const file of ["pty.node", "winpty.dll", "winpty-agent.exe"]) {
    const path = resolve(directory, file);
    const info = await stat(path).catch(() => null);
    if (!info?.isFile() || info.size === 0) throw new Error(`Missing Win7 WinPTY payload: ${path}`);
  }
}

async function downloadVerified({ asset, destination, fetchArchive = fetch }) {
  await mkdir(dirname(destination), { recursive: true });
  const temporary = `${destination}.${process.pid}.tmp`;
  try {
    const response = await fetchArchive(asset.url, {
      signal: AbortSignal.timeout(300_000),
    });
    if (!response.ok || !response.body)
      throw new Error(`Win7 download ${asset.url}: HTTP ${response.status}`);
    await pipeline(Readable.fromWeb(response.body), createWriteStream(temporary));
    await verifySha256(temporary, asset.sha256, asset.url);
    await rename(temporary, destination);
    return resolve(destination);
  } finally {
    await rm(temporary, { force: true });
  }
}

export function prepareWindows7Archive(options) {
  return downloadVerified({ ...options, asset: WINDOWS7_RUNTIME });
}

async function prepareCachedAsset(asset, destination) {
  return existsSync(destination)
    ? verifySha256(destination, asset.sha256, asset.url)
    : downloadVerified({ asset, destination });
}

export async function prepareWindows7Ripgrep({ cacheDirectory, extractDirectory }) {
  const [archivePath, licensePath] = await Promise.all([
    prepareCachedAsset(ripgrepArchive, resolve(cacheDirectory, `${ripgrepFile}.zip`)),
    prepareCachedAsset(pcre2License, resolve(cacheDirectory, "PCRE2-10.42-LICENCE")),
  ]);
  // 4.2 已移除旧解压脚本，使用上游的 ZIP 依赖解压已核验的固定归档。
  const archive = await unzipper.Open.file(archivePath);
  await archive.extract({ path: extractDirectory });
  const directory = resolve(extractDirectory, ripgrepFile);
  await verifySha256(resolve(directory, "rg.exe"), ripgrepBinarySha256, "Win7 ripgrep");
  await copyFile(licensePath, resolve(directory, "PCRE2-LICENCE"));
  await writeFile(
    resolve(directory, "SOURCES.json"),
    JSON.stringify({ ripgrepArchive, ripgrepBinarySha256, pcre2License }, null, 2) + "\n",
  );
  return directory;
}

export function assertWindows7RipgrepPayload(resourcesDir) {
  return verifySha256(
    resolve(resourcesDir, "tools/ripgrep/rg.exe"),
    ripgrepBinarySha256,
    "Packaged Win7 ripgrep",
  );
}
