import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createFsFaultInjector, setFsFaultInjectorForTests } from "../src/fs/fsFaultInjection.js";
import { createSettingService } from "../src/setting/settingService.js";

test("配置备份失败时禁止覆盖旧设置，备份恢复后可以重试", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "win7-settings-backup-"));
  const previousHome = process.env.ZCODE_DESKTOP_HOME_DIR;
  process.env.ZCODE_DESKTOP_HOME_DIR = home;
  t.after(async () => {
    setFsFaultInjectorForTests(null);
    if (previousHome === undefined) delete process.env.ZCODE_DESKTOP_HOME_DIR;
    else process.env.ZCODE_DESKTOP_HOME_DIR = previousHome;
    await rm(home, { recursive: true, force: true });
  });
  const directory = join(home, ".zcode", "v2");
  const path = join(directory, "setting.json");
  const oldSettings = JSON.stringify({
    recentProjects: ["old-project"],
    taskAutoArchiveOlderThanDays: "many",
  });
  await mkdir(directory, { recursive: true });
  await writeFile(path, oldSettings);
  const service = createSettingService();
  setFsFaultInjectorForTests(
    createFsFaultInjector([
      {
        id: "blocked-settings-backup",
        code: "EPERM",
        operations: ["rename"],
        pathEndsWith: "/setting.json",
        maxMatches: 1,
      },
    ]),
  );

  await assert.rejects(
    service.update({ messageStreamShowReasoning: false }),
    /back up unreadable settings/,
  );
  assert.equal(await readFile(path, "utf8"), oldSettings);

  await service.update({ messageStreamShowReasoning: false });
  const backups = (await readdir(directory)).filter((name) =>
    name.startsWith("setting.json.corrupt-"),
  );
  assert.equal(backups.length, 1);
  assert.equal(await readFile(join(directory, backups[0]!), "utf8"), oldSettings);
  assert.equal((await service.get()).messageStreamShowReasoning, false);
});
