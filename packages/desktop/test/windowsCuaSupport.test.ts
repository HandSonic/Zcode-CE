import assert from "node:assert/strict";
import test from "node:test";
import { resolveCuaOsSupport } from "../src/main/cuaOsSupport.js";

test("电脑控制按实际 Windows 版本判定，保留 1809 及之后系统的支持", () => {
  for (const version of ["6.1.7601", "6.3.9600", "10.0.17762"]) {
    assert.equal(resolveCuaOsSupport("win32", version).kind, "windows-below-minimum");
  }
  for (const version of ["10.0.17763", "10.0.26100"]) {
    assert.equal(resolveCuaOsSupport("win32", version).kind, "supported");
  }
});
