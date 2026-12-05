import { access, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, test } from "vitest";

import { buildInvocation, runCommandWithDefault } from "./run-command";
import { assertSafeId } from "./safe-id";

describe("assertSafeId", () => {
  test.each(["4f3c1a2e-9b7d-4c1e-8f00-123456789abc", "ses_123", "thread-1", "A"])(
    "accepts %s",
    (value) => expect(assertSafeId(value, "test")).toBe(value),
  );

  test.each(["", "-rf", "--force", "../escape", "a/b", "a\\b", "a b", "a&b", "a%PATH%", "x".repeat(201), undefined, 42])(
    "rejects %s",
    (value) => expect(() => assertSafeId(value, "test")).toThrow(/Refusing unsafe test ID/),
  );
});

describe("buildInvocation", () => {
  test("runs executables directly on every platform", () => {
    expect(buildInvocation("/usr/bin/codex", ["delete", "t-1"], "linux")).toEqual({
      file: "/usr/bin/codex",
      args: ["delete", "t-1"],
      windowsVerbatimArguments: false,
    });
    expect(buildInvocation("C:\\bin\\codex.exe", ["delete", "t-1"], "win32")).toEqual({
      file: "C:\\bin\\codex.exe",
      args: ["delete", "t-1"],
      windowsVerbatimArguments: false,
    });
  });

  test("quotes every token for Windows batch shims", () => {
    const invocation = buildInvocation(
      "C:\\Program Files (x86)\\npm\\codex.cmd",
      ["delete", "t-1", "--force"],
      "win32",
      { ComSpec: "C:\\Windows\\system32\\cmd.exe" },
    );
    expect(invocation).toEqual({
      file: "C:\\Windows\\system32\\cmd.exe",
      args: ["/d", "/s", "/v:off", "/c", '""C:\\Program Files (x86)\\npm\\codex.cmd" "delete" "t-1" "--force""'],
      windowsVerbatimArguments: true,
    });
  });

  test.each(['a"b', "%PATH%", "line\nbreak", "trailing\\", ""])("refuses cmd.exe token %j", (token) => {
    expect(() => buildInvocation("C:\\npm\\codex.cmd", ["delete", token], "win32", {})).toThrow(
      /unsafe argument/,
    );
  });
});

describe.skipIf(process.platform !== "win32")("Windows batch shim execution", () => {
  test("passes arguments verbatim without shell concatenation or DEP0190", async () => {
    const fixture = await mkdtemp(path.join(tmpdir(), "paseo cleanup (shim) "));
    const marker = path.join(fixture, "injected.txt");
    const shim = path.join(fixture, "fake cli.cmd");
    const warnings: string[] = [];
    const onWarning = (warning: Error & { code?: string }) => warnings.push(warning.code ?? warning.name);
    process.on("warning", onWarning);
    try {
      await writeFile(
        shim,
        `@"${process.execPath}" -e "console.log(JSON.stringify(process.argv.slice(1)))" %*\r\n`,
        "utf8",
      );
      const payload = `ses_1 & echo hacked > "${marker}"`.replace(/"/g, "");
      const result = await runCommandWithDefault(undefined, shim, ["delete", payload, "--force"]);
      expect(JSON.parse(result.stdout.trim())).toEqual(["delete", payload, "--force"]);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(warnings).not.toContain("DEP0190");
      await expect(access(marker)).rejects.toThrow();
    } finally {
      process.off("warning", onWarning);
      await rm(fixture, { recursive: true, force: true });
    }
  });
});
