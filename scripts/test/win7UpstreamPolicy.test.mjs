import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test from "node:test";
import { pendingReleases, releasePatchPaths, releaseTagName } from "../sync-win7-upstream.mjs";

const formal = (id, tag, published_at, extra = {}) => ({
  id,
  tag_name: tag,
  published_at,
  draft: false,
  prerelease: false,
  ...extra,
});

test("版本tag产生隔离的Win7标签，拒绝main和不合法的Git版本名", () => {
  assert.equal(releaseTagName("v3.15.1-ce.1"), "win7-v3.15.1-ce.1");
  assert.equal(releaseTagName("1.2.3"), "win7-1.2.3");
  assert.equal(releaseTagName("v1.2.3", 2), "win7-v1.2.3-r2");
  for (const invalid of [0, -1, 1.5, "2"]) assert.throws(() => releaseTagName("v1.2.3", invalid));
  for (const tag of ["main", "v../1.2.3", "--v1.2.3", "v1.2", "v1.2.3/extra"]) {
    assert.throws(() => releaseTagName(tag), undefined, tag);
  }
});

test("旧搜索解压修复仅用于 3.x，且在指定 tag 的 ASAR 回移之前应用", async () => {
  const root = resolve(import.meta.dirname, "../..");
  const config = JSON.parse(await readFile(resolve(root, "config/windows7-release.json"), "utf8"));
  const patches = (tag) => releasePatchPaths(root, config, tag);
  const common = resolve(root, config.patchFile);
  const search = resolve(root, "patches/windows7-v3-search.patch");
  assert.deepEqual(patches("v3.17.2-ce.1"), [common, search]);
  assert.deepEqual(patches("v3.16.3-ce.1.fix.1"), [
    common,
    search,
    resolve(root, config.releasePatches["v3.16.3-ce.1.fix.1"]),
  ]);
  assert.deepEqual(patches("v4.2.0-ce.1"), [common]);
  assert.deepEqual(patches("v4.2.0-ce.1.fix.1"), [common]);
});

test("只按已发布正式Release的时间排序，不跳过同一轮中的中间版本", () => {
  const releases = [
    formal(4, "v1.2.4", "2026-10-22T04:00:00Z"),
    formal(2, "v1.2.2", "2026-10-22T02:00:00Z"),
    formal(3, "v1.2.3", "2026-10-22T02:00:00Z"),
    formal(1, "v1.2.1", "2026-10-21T23:00:00Z"),
    formal(5, "v1.2.5", "2026-10-22T05:00:00Z", { draft: true }),
    formal(6, "v1.2.6", "2026-10-22T06:00:00Z", { prerelease: true }),
  ];
  const minimum = "2026-10-22T00:00:00Z";
  assert.deepEqual(
    pendingReleases(releases, minimum).map((release) => release.id),
    [2, 3, 4],
  );
  assert.deepEqual(
    pendingReleases(releases, minimum, "v1.2.1").map((release) => release.id),
    [1],
  );
  assert.deepEqual(pendingReleases(releases, minimum, "v1.2.5"), []);
  assert.deepEqual(pendingReleases(releases, minimum, "v1.2.6"), []);
  assert.throws(() => pendingReleases(releases, "invalid date"));
  assert.throws(() => pendingReleases([formal(1, "v1.2.1", "invalid date")], minimum));
  assert.throws(() => pendingReleases([formal(0, "v1.2.1", minimum)], minimum));
});

test("写权限 job 等待源码和两条安装路径，执行可信控制代码；候选只在只读 job 执行", async () => {
  const { parse } = await import("yaml");
  const workflow = parse(
    await readFile(
      new URL("../../.github/workflows/sync-win7-upstream.yml", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(workflow.permissions.contents, "read");
  assert.deepEqual(workflow.jobs.publish.needs, ["prepare", "verify", "build", "install"]);
  assert.deepEqual(workflow.jobs.publish.permissions, { contents: "write" });
  assert.equal(workflow.on.schedule[0].cron, "17 2 * * *");
  assert.deepEqual(workflow.on.push.branches, ["main"]);
  assert.ok(workflow.on.workflow_dispatch.inputs.release_tag);
  for (const name of ["verify", "build", "install"]) {
    const job = workflow.jobs[name];
    assert.equal(job.permissions, undefined, "candidate validation inherits read-only permissions");
    assert.equal(
      job.steps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with[
        "persist-credentials"
      ],
      false,
    );
    assert.equal(
      job.steps.some((step) => step.env?.GITHUB_TOKEN),
      false,
    );
    assert.equal(
      job.steps.some((step) => step["continue-on-error"]),
      false,
    );
  }
  assert.equal(workflow.jobs.prepare.outputs.upstreamSha, "${{ steps.sync.outputs.upstreamSha }}");
  const restoreWorkflows = workflow.jobs.verify.steps.find((step) =>
    step.run?.includes("git restore"),
  );
  assert.equal(restoreWorkflows?.env.UPSTREAM_SHA, "${{ needs.prepare.outputs.upstreamSha }}");
  assert.match(restoreWorkflows.run, /git restore --source="\$UPSTREAM_SHA" --worktree/);
  const verifySteps = workflow.jobs.verify.steps;
  const hostBuild = verifySteps.findIndex((step) =>
    step.run?.includes("await buildNodeReplHostBundle("),
  );
  assert.ok(
    hostBuild >= 0 && hostBuild < verifySteps.findIndex((step) => step.run === "pnpm test"),
  );
  const install = workflow.jobs.install;
  assert.deepEqual(install.needs, ["prepare", "build"]);
  assert.match(install.strategy.matrix.mode, /prepare.outputs.installModes/);
  assert.ok(install.steps.some((step) => step.run?.includes("verify-win7-install.ps1")));
  assert.ok(
    install.steps.some(
      (step) => step.env?.EXPECTED_ASAR_SHA256 === "${{ needs.build.outputs.asarSha }}",
    ),
  );
  const probe = await readFile(new URL("../verify-win7-install.ps1", import.meta.url), "utf8");
  assert.match(probe, /Baseline installer checksum mismatch/);
  assert.match(probe, /Install-Win7Package \$previous 'baseline'/);
  assert.match(probe, /node scripts\/desktop-startup-smoke.mjs/);
  for (const name of ["prepare", "publish"])
    assert.equal(
      workflow.jobs[name].steps.find((step) => step.uses?.startsWith("actions/setup-node@"))?.with[
        "package-manager-cache"
      ],
      false,
    );
  const publishSteps = workflow.jobs.publish.steps;
  assert.equal(
    publishSteps.find((step) => step.uses?.startsWith("actions/checkout@"))?.with.ref,
    "${{ needs.prepare.outputs.controllerSha }}",
  );
  assert.deepEqual(
    publishSteps.filter((step) => step.run).map((step) => step.run),
    ["node scripts/publish-win7-upstream.mjs"],
  );
  assert.equal(
    publishSteps.some((step) => step["continue-on-error"]),
    false,
  );
  assert.ok(
    publishSteps.some(
      (step) =>
        step.uses?.startsWith("actions/download-artifact@") &&
        step.with.path === ".tmp/win7-installers",
    ),
  );
});
