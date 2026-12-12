import assert from "node:assert/strict";
import { copyFile, link, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { patchNsisTemplates } from "../scripts/patch-nsis-install-section.mjs";

const templates = join(
  dirname(createRequire(import.meta.url).resolve("app-builder-lib/package.json")),
  "templates",
  "nsis",
);

test("Win7 按用户安装安全复制实际路径，保留目录覆盖规则和共享依赖原件", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "win7-nsis-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const multiUser = join(dir, "multiUser.nsh");
  const section = join(dir, "installSection.nsh");
  for (const file of ["multiUser.nsh", "installSection.nsh"]) {
    await copyFile(join(templates, file), join(dir, file));
    await link(join(dir, file), join(dir, `store-${file}`));
  }
  const original = await readFile(multiUser, "utf8");
  const originalSection = await readFile(section, "utf8");
  const restore = await patchNsisTemplates(dir, { windows7Build: true });
  const patched = await readFile(multiUser, "utf8");
  assert.doesNotMatch(patched, /&w\$\{NSIS_MAX_STRLEN\}/);
  assert.match(
    patched,
    /SHGetKnownFolderPath[^]*lstrcpynW\(w \.r0, p r2, i \$\{NSIS_MAX_STRLEN\}\)p[^]*CoTaskMemFree[^]*!insertmacro GetDParameter/,
  );
  assert.equal(await readFile(join(dir, "store-multiUser.nsh"), "utf8"), original);
  assert.equal(await readFile(join(dir, "store-installSection.nsh"), "utf8"), originalSection);
  restore();
  assert.equal(await readFile(multiUser, "utf8"), original);
  assert.equal(await readFile(section, "utf8"), originalSection);

  await writeFile(multiUser, "unknown template");
  await assert.rejects(patchNsisTemplates(dir, { windows7Build: true }), /multiUser\.nsh/);
  assert.equal(await readFile(section, "utf8"), originalSection);
  const restoreStandard = await patchNsisTemplates(dir, { windows7Build: false });
  assert.equal(await readFile(multiUser, "utf8"), "unknown template");
  assert.match(await readFile(section, "utf8"), /customInstallCleanupStarted/);
  restoreStandard();
});
