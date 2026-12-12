import { randomUUID } from "node:crypto";
import { readFile, rename, rm, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { join } from "node:path";

const PATCH_MARKER = "; zcode-installer-details-v1";

function optionalMacro(name) {
  return [`!ifmacrodef ${name}`, `  !insertmacro ${name}`, "!endif"].join("\n");
}

function replaceRequired(source, needle, replacement, label) {
  const index = source.indexOf(needle);
  if (index === -1) {
    throw new Error(`electron-builder installSection.nsh 缺少预期锚点：${label}`);
  }
  return `${source.slice(0, index)}${replacement}${source.slice(index + needle.length)}`;
}

/**
 * 给 electron-builder 的安装段补上可见阶段，并开启 NSIS 内置逐文件详情。
 *
 * 这里不复制整份上游模板，避免 electron-builder 升级时静默带入旧模板；每次打包
 * 都必须命中下面的结构锚点，模板结构变化会立即失败并提醒维护者重新对齐。
 */
export function patchNsisInstallSectionSource(source) {
  const sourceEol = source.includes("\r\n") ? "\r\n" : "\n";
  let patched = source.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  if (patched.includes(PATCH_MARKER)) {
    return source;
  }

  const detailsAnchor = "${IfNot} ${Silent}\n  SetDetailsPrint none\n${endif}";
  patched = replaceRequired(
    patched,
    detailsAnchor,
    [
      PATCH_MARKER,
      "# 详情区需要同时显示 electron-builder 的 File 条目和项目阶段。",
      "${IfNot} ${Silent}",
      "  SetDetailsPrint listonly",
      "${endif}",
      optionalMacro("customInstallSectionStarted"),
    ].join("\n"),
    "SetDetailsPrint none",
  );

  const cleanupStartAnchor =
    "!insertmacro uninstallOldVersion SHELL_CONTEXT\n!insertmacro handleUninstallResult SHELL_CONTEXT";
  patched = replaceRequired(
    patched,
    cleanupStartAnchor,
    `${optionalMacro("customInstallCleanupStarted")}\n${cleanupStartAnchor}`,
    "SHELL_CONTEXT cleanup",
  );

  const cleanupEndAnchor =
    '${if} $installMode == "all"\n  !insertmacro uninstallOldVersion HKEY_CURRENT_USER\n  !insertmacro handleUninstallResult HKEY_CURRENT_USER\n${endIf}';
  patched = replaceRequired(
    patched,
    cleanupEndAnchor,
    `${cleanupEndAnchor}\n${optionalMacro("customInstallCleanupCompleted")}`,
    "HKEY_CURRENT_USER cleanup",
  );

  const extractAnchor = "!insertmacro installApplicationFiles";
  patched = replaceRequired(
    patched,
    extractAnchor,
    `${optionalMacro("customInstallExtractStarted")}\n${extractAnchor}\n${optionalMacro("customInstallExtractCompleted")}`,
    "application extraction",
  );

  const shortcutsAnchor =
    "!insertmacro addStartMenuLink $keepShortcuts\n!insertmacro addDesktopLink $keepShortcuts";
  patched = replaceRequired(
    patched,
    shortcutsAnchor,
    `${optionalMacro("customInstallShortcutsStarted")}\n${shortcutsAnchor}\n${optionalMacro("customInstallShortcutsCompleted")}`,
    "shortcut installation",
  );

  return sourceEol === "\r\n" ? patched.replaceAll("\n", "\r\n") : patched;
}

// 回移 electron-builder #9769 (a356198)。Shell 只分配路径本身的长度，首次按用户安装时
// 固定读取 NSIS_MAX_STRLEN 个字符可能越界并在解包前触发 0xc0000005。
function patchWindows7MultiUser(source) {
  const eol = source.includes("\r\n") ? "\r\n" : "\n";
  const lookup = `System::Call 'SHELL32::SHGetKnownFolderPath(g "\${FOLDERID_UserProgramFiles}", i \${KF_FLAG_CREATE}, p 0, *p .r2)i.r1'`;
  const release = "  System::Call 'OLE32::CoTaskMemFree(p r2)'";
  const previous = [
    "System::Store S",
    "# Win7 has a per-user programfiles known folder and this can be a non-default location",
    lookup,
    "${If} $1 == 0",
    "  System::Call '*$2(&w${NSIS_MAX_STRLEN} .s)'",
    "  StrCpy $0 $1",
    release,
    "${endif}",
    "System::Store L",
  ].join(eol + "      ");
  const safe = [
    "Push $1",
    "Push $2",
    "# UserProgramFiles is the per-user install root and can be a non-default location",
    "StrCpy $2 0",
    lookup,
    "${If} $1 == 0",
    "  System::Call 'KERNEL32::lstrcpynW(w .r0, p r2, i ${NSIS_MAX_STRLEN})p'",
    "${endif}",
    "# SHGetKnownFolderPath may return allocated memory even on failure",
    "${If} $2 != 0",
    release,
    "${endif}",
    "Pop $2",
    "Pop $1",
  ].join(eol + "      ");
  if (source.includes(safe) && !source.includes("&w${NSIS_MAX_STRLEN}")) return source;
  if (!source.includes(previous) || source.indexOf(previous) !== source.lastIndexOf(previous)) {
    throw new Error("electron-builder multiUser.nsh 的按用户安装模板已变化");
  }
  return source.replace(previous, () => safe);
}

export async function patchNsisTemplates(directory, { windows7Build }) {
  const templates = [["installSection.nsh", patchNsisInstallSectionSource]];
  if (windows7Build) templates.push(["multiUser.nsh", patchWindows7MultiUser]);
  const originals = new Map();
  const restore = () => {
    for (const [file, source] of originals) writeFileSync(file, source, "utf8");
    originals.clear();
  };
  try {
    for (const [name, patch] of templates) {
      const file = join(directory, name);
      const source = await readFile(file, "utf8");
      const patched = patch(source);
      if (patched === source) continue;
      // pnpm 可能将模板硬链接到共享 store。先写独立文件再替换，恢复时也只写私有副本。
      const temporary = file + "." + randomUUID();
      try {
        await writeFile(temporary, patched, { flag: "wx" });
        await rename(temporary, file);
        originals.set(file, source);
      } finally {
        await rm(temporary, { force: true });
      }
    }
    return restore;
  } catch (error) {
    restore();
    throw error;
  }
}

export { PATCH_MARKER };
