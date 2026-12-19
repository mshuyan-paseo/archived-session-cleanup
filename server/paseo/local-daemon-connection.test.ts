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
  strictOwnerValidator,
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

// Dispatch 34-S5: COMPAT(legacySupervisorOwnerEndpoint) — a ≤0.21.6 supervisor
// keeps paseo.pid without ownerEndpoint while the 0.22.0 worker publishes
// worker-owner-endpoint.json. Adoption is fail-closed (supervisorPid + serverId
// match, worker alive, same local-IPC validation); TCP fallback stays intact.
describe("shared module: old-supervisor worker-owner-endpoint compat (0.22.0)", () => {
  const PIPE = "\\\\.\\pipe\\paseo-owner-compat-abc";
  const PID = { pid: 4242, serverId: "srv-compat", listen: "127.0.0.1:6767" };
  const RECORD = {
    pid: 99991,
    supervisorPid: 4242,
    serverId: "srv-compat",
    ownerEndpoint: PIPE,
    startedAt: "2026-12-19T00:00:00.000Z",
  };
  const writeRecord = (home: string, obj: unknown) =>
    writeFile(path.join(home, "worker-owner-endpoint.json"), JSON.stringify(obj), "utf8");
  const alive = { isProcessAlive: () => true };

  test("adopts the worker record when pid has listen but no ownerEndpoint; pid ownerEndpoint still wins", async () => {
    const home = await makeHome();
    await writePid(home, PID);
    await writeRecord(home, RECORD);
    const r = resolveLocalDaemonCandidates(home, strictOwnerValidator, alive);
    expect(r.readiness).toBe("ready");
    expect(r.owner?.address).toBe(PIPE);
    expect(r.fallbackListen).toBe("127.0.0.1:6767");
    // The real (non-injected) liveness probe accepts this running process.
    await writeRecord(home, { ...RECORD, pid: process.pid });
    expect(resolveLocalDaemonCandidates(home, strictOwnerValidator).owner?.address).toBe(PIPE);
    // paseo.pid ownerEndpoint takes precedence over the compat record.
    await writePid(home, { ...PID, ownerEndpoint: "\\\\.\\pipe\\paseo-owner-pid" });
    const r2 = resolveLocalDaemonCandidates(home, strictOwnerValidator, alive);
    expect(r2.owner?.address).toBe("\\\\.\\pipe\\paseo-owner-pid");
  });

  test("mismatched supervisorPid/serverId or a dead worker is ignored (TCP fallback answers)", async () => {
    const home = await makeHome();
    await writePid(home, PID);
    await writeRecord(home, { ...RECORD, supervisorPid: 1 });
    expect(resolveLocalDaemonCandidates(home, strictOwnerValidator, alive).owner).toBeNull();
    await writeRecord(home, { ...RECORD, serverId: "srv-other" });
    expect(resolveLocalDaemonCandidates(home, strictOwnerValidator, alive).owner).toBeNull();
    await writeRecord(home, RECORD);
    const dead = resolveLocalDaemonCandidates(home, strictOwnerValidator, { isProcessAlive: () => false });
    expect(dead.owner).toBeNull();
    expect(dead.fallbackListen).toBe("127.0.0.1:6767");
  });

  test("remote/invalid record endpoints and malformed records are never dialed", async () => {
    const home = await makeHome();
    await writePid(home, PID);
    for (const ownerEndpoint of ["\\\\other-host\\pipe\\paseo", "192.168.1.5:6767", "pipe://a/b"]) {
      await writeRecord(home, { ...RECORD, ownerEndpoint });
      const r = resolveLocalDaemonCandidates(home, strictOwnerValidator, alive);
      expect(r.owner).toBeNull();
      expect(r.fallbackListen).toBe("127.0.0.1:6767");
    }
    const { startedAt: _startedAt, ...noStartedAt } = RECORD;
    await writeRecord(home, noStartedAt);
    expect(resolveLocalDaemonCandidates(home, strictOwnerValidator, alive).owner).toBeNull();
    await writeRecord(home, { ...RECORD, pid: "99991" });
    expect(resolveLocalDaemonCandidates(home, strictOwnerValidator, alive).owner).toBeNull();
  });

  test("no supervisor pid/serverId or listen:null in paseo.pid never adopts the record", async () => {
    const home = await makeHome();
    await writePid(home, { listen: "127.0.0.1:6767" });
    await writeRecord(home, RECORD);
    expect(resolveLocalDaemonCandidates(home, strictOwnerValidator, alive).owner).toBeNull();
    await writePid(home, { pid: 4242, serverId: "srv-compat", listen: null });
    expect(resolveLocalDaemonCandidates(home, strictOwnerValidator, alive).owner).toBeNull();
  });
});
