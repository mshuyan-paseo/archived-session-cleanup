import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, test } from "vitest";

import {
  DaemonNotReadyError,
  NoLocalAddressError,
  assertResolutionReady,
  connectWithReadinessRetry,
  resolveLocalDaemonCandidates,
  grammarOwnerValidator,
} from "../local-daemon-connection";
import { resolveLocalDaemonAddress, resolveLocalDaemonEndpoint } from "./local-daemon";

// Dispatch 27 regression: multi-listen, pid.listen null readiness fallback,
// non-loopback rejection and owner IPC priority, through both the shared module
// and the archived-session-cleanup adapter. Real temp files (no fs mock here).

const homes: string[] = [];
async function makeHome(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "asc-conn-"));
  homes.push(dir);
  return dir;
}
afterEach(async () => {
  await Promise.all(homes.splice(0).map((d) => rm(d, { recursive: true, force: true })));
});
const writePid = (home: string, obj: unknown) =>
  writeFile(path.join(home, "paseo.pid"), JSON.stringify(obj), "utf8");
const writeConfig = (home: string, listen: string) =>
  writeFile(path.join(home, "config.json"), JSON.stringify({ daemon: { listen } }), "utf8");

describe("shared module: multi-listen + readiness classification", () => {
  test("config multi-listen is comma-split when pid.listen is null (cage restart)", async () => {
    const home = await makeHome();
    await writePid(home, { listen: null });
    await writeConfig(home, "127.0.0.1:6767,127.0.0.1:6768");
    const r = resolveLocalDaemonCandidates(home);
    expect(r.readiness).toBe("ready");
    expect(r.fallbackListen).toBe("127.0.0.1:6767");
    expect(r.candidates).toEqual(["127.0.0.1:6767", "127.0.0.1:6768"]);
    expect(resolveLocalDaemonAddress(home)).toBe("127.0.0.1:6767");
  });

  test("pid.listen null with no config is not-ready, not a config error", async () => {
    const home = await makeHome();
    await writePid(home, { listen: null });
    const r = resolveLocalDaemonCandidates(home);
    expect(r.readiness).toBe("not-ready");
    expect(() => assertResolutionReady(r)).toThrow(DaemonNotReadyError);
  });

  test("non-loopback listen is rejected as no-address and never dialed", async () => {
    const home = await makeHome();
    await writePid(home, { listen: "192.168.1.5:6767" });
    const r = resolveLocalDaemonCandidates(home);
    expect(r.readiness).toBe("no-address");
    expect(r.candidates).toEqual([]);
    expect(() => assertResolutionReady(r)).toThrow(NoLocalAddressError);
    expect(() => resolveLocalDaemonAddress(home)).toThrow(/loopback/);
  });

  test("owner IPC takes priority and keeps the validated listen as fallback", async () => {
    const home = await makeHome();
    await writePid(home, {
      ownerEndpoint: "\\\\.\\pipe\\paseo-owner-0123abcd",
      listen: "127.0.0.1:6767,127.0.0.1:6768",
    });
    const r = resolveLocalDaemonCandidates(home, grammarOwnerValidator);
    expect(r.owner?.address).toBe("\\\\.\\pipe\\paseo-owner-0123abcd");
    expect(r.fallbackListen).toBe("127.0.0.1:6767");
    expect(resolveLocalDaemonEndpoint(home)).toEqual({
      address: "\\\\.\\pipe\\paseo-owner-0123abcd",
      isOwnerIpc: true,
      fallbackAddress: "127.0.0.1:6767",
    });
  });

  test("retry harness logs one short line per retry and one connected line on success", async () => {
    const lines: Array<[string, string]> = [];
    const log = { info: (l: string) => lines.push(["info", l]), warn: (l: string) => lines.push(["warn", l]) };
    let calls = 0;
    const result = await connectWithReadinessRetry({
      label: "asc-test",
      log,
      delaysMs: [1, 1],
      sleep: async () => {},
      attempt: async () => {
        calls += 1;
        if (calls < 3) throw new DaemonNotReadyError();
        return "ok";
      },
    });
    expect(result).toBe("ok");
    expect(lines.filter((l) => l[0] === "warn")).toHaveLength(2);
    expect(lines.filter((l) => l[0] === "info")).toHaveLength(1);
    expect(lines.every((l) => !l[1].includes("\n    at "))).toBe(true);
  });
});