import { mkdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { createResidualLedger } from "../cleanup/ledger";
import { createRecordEngine } from "../cleanup/record-engine";
import type { ProviderLifecycleAdapter as FrozenAdapter } from "../cleanup/types";
import type { RunCommand } from "../run-command";
import { bindLifecycleAdapter, getAdapter } from "./registry";
import {
  makeAsc232Temp,
  pathExists,
  removeTemp,
  writeSynthetic,
} from "./asc232-test-kit";
import type { AdapterDependencies } from "./types";

/**
 * End-to-end adapter ↔ frozen record engine wiring proof (dispatch 232-A).
 * The real adapter implementation is bound to a temp sandbox through its
 * optional dependencies argument, then used by the real `RecordEngine` +
 * `ResidualLedger`. Every fixture is synthetic under os.tmpdir().
 */

const temps: string[] = [];
async function temp(label: string): Promise<string> {
  const dir = await makeAsc232Temp(label);
  temps.push(dir);
  return dir;
}
afterEach(async () => {
  while (temps.length > 0) await removeTemp(temps.pop()!);
});

/** Bind the real adapter (looked up through the real registry) to sandbox deps. */
function boundAdapter(provider: string, dependencies: AdapterDependencies): FrozenAdapter {
  const real = getAdapter(provider);
  if (!real) throw new Error(`no adapter for ${provider}`);
  return bindLifecycleAdapter(real, dependencies);
}

const NOW = () => new Date("2026-12-24T12:00:00.000Z");

async function harness(
  provider: string,
  nativeSessionId: string,
  cwd: string,
  dependencies: AdapterDependencies,
) {
  const dir = await temp(`engine-${provider}`);
  const ledger = createResidualLedger({
    filePath: path.join(dir, "residual-ledger.v2.json"),
    now: NOW,
    logger: { warn: () => {} },
  });
  await ledger.load();
  const adapter = boundAdapter(provider, dependencies);
  const engine = createRecordEngine({
    ledger,
    getAdapter: (p) => (p === provider ? adapter : null),
    now: NOW,
  });
  const enqueued = await ledger.transact({
    type: "enqueue",
    item: {
      agentId: `agent-${provider}`,
      provider,
      nativeSessionId,
      cwd,
      detectedAt: NOW().toISOString(),
      lastError: null,
    },
  });
  if (!enqueued.applied) throw new Error("enqueue failed");
  return { engine, ledger, ref: { recordId: enqueued.recordId!, generation: enqueued.generation! } };
}

const AG_UUID = "4f3c1a2e-9b7d-4c1e-8f00-123456789abc";
const CODEX_UUID = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

describe("232-A real adapters through RecordEngine", () => {
  it("antigravity ancillary-only: inspect clean{ancillary} → verified_absent receipt carries the accurate notice, record leaves the ledger, ancillary data untouched", async () => {
    const home = await temp("eng-ag-ancillary");
    const root = path.join(home, "antigravity-cli");
    await mkdir(path.join(root, "conversations"), { recursive: true });
    const db = new DatabaseSync(path.join(root, "conversation_summaries.db"));
    try {
      db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY)");
    } finally {
      db.close();
    }
    const ancillaryPaths = [
      path.join(root, "brain", AG_UUID, "state.json"),
      path.join(root, "annotations", `${AG_UUID}.pbtxt`),
      path.join(root, "implicit", `${AG_UUID}.pb`),
      path.join(root, "presence", `${AG_UUID}.lock`),
      path.join(root, `jetbox_summaries_proto.pb.${AG_UUID}.tmp`),
    ];
    for (const p of ancillaryPaths) await writeSynthetic(p, "ancillary");

    const { engine, ledger, ref } = await harness("antigravity", AG_UUID, root, {
      env: { ANTIGRAVITY_HOME: root },
    });
    const receipt = await engine.cleanupResidual(ref.recordId, ref.generation);
    expect(receipt.status).toBe("verified_absent");
    expect(receipt.nativeClean).toBe(true);
    expect(receipt.providerDeleted).toBe(false);
    expect(receipt.paseoDeleted).toBe(false);
    expect(receipt.notice).toMatchObject({
      code: "deleted_with_ancillary_residue",
      message: "会话已删除，仍有附属数据",
    });
    expect(receipt.notice?.categories.sort()).toEqual(
      [
        "antigravity.annotations",
        "antigravity.brain",
        "antigravity.implicit",
        "antigravity.jetbox_tmp",
        "antigravity.presence",
      ].sort(),
    );
    expect(receipt.notice?.hint).toContain("一致性体检");
    expect(ledger.committed().records).toEqual([]);
    for (const p of ancillaryPaths) expect(await pathExists(p)).toBe(true);
  });

  it("antigravity purge reports success but a blocking .db-wal survives → engine returns failed and keeps the record pending with lastError", async () => {
    const home = await temp("eng-ag-wal");
    const root = path.join(home, "antigravity-cli");
    await mkdir(path.join(root, "conversations"), { recursive: true });
    const dbPath = path.join(root, "conversation_summaries.db");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY)");
      db.prepare("INSERT INTO conversation_summaries VALUES (?)").run(AG_UUID);
    } finally {
      db.close();
    }
    const files = {
      db: path.join(root, "conversations", `${AG_UUID}.db`),
      pb: path.join(root, "conversations", `${AG_UUID}.pb`),
      wal: path.join(root, "conversations", `${AG_UUID}.db-wal`),
      shm: path.join(root, "conversations", `${AG_UUID}.db-shm`),
    };
    for (const p of Object.values(files)) await writeSynthetic(p, "blocking");
    const runCommand: RunCommand = async (_command, args) => {
      expect(args[0]).toBe("conversations");
      // CLI reports success and clears everything EXCEPT the WAL sidecar.
      const w = new DatabaseSync(dbPath);
      try {
        w.prepare("DELETE FROM conversation_summaries WHERE conversation_id = ?").run(AG_UUID);
      } finally {
        w.close();
      }
      for (const p of [files.db, files.pb, files.shm]) await rm(p, { force: true });
      return { stdout: "cleaned", stderr: "" };
    };
    const { engine, ledger, ref } = await harness("antigravity", AG_UUID, root, {
      env: { ANTIGRAVITY_HOME: root },
      runCommand,
    });
    const receipt = await engine.cleanupResidual(ref.recordId, ref.generation);
    expect(receipt.status).toBe("failed");
    expect(receipt.nativeClean).toBe(false);
    expect(receipt.providerDeleted).toBe(false);
    expect(receipt.error).toMatch(/残留/);
    const records = ledger.committed().records;
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ state: "pending", recordId: ref.recordId, generation: ref.generation });
    expect(records[0]!.lastError).toBeTruthy();
    expect(await pathExists(files.wal)).toBe(true);
  });

  it("claude no-anchor residue: present + refused → engine marks needs_attention with residue positions and deletes nothing", async () => {
    const configDir = await temp("eng-claude-noanchor");
    const sid = "session-engine-noanchor";
    const history = path.join(configDir, "file-history", sid);
    await writeSynthetic(path.join(history, "snap.json"), "{}");
    await mkdir(path.join(configDir, "projects", "project-one"), { recursive: true });
    const { engine, ledger, ref } = await harness("claude", sid, configDir, {
      env: { CLAUDE_CONFIG_DIR: configDir },
    });
    const receipt = await engine.cleanupResidual(ref.recordId, ref.generation);
    expect(receipt.status).toBe("needs_attention");
    expect(receipt.nativeClean).toBe(false);
    expect(receipt.residues).toEqual([{ category: "claude.file_history", location: `file-history/${sid}/` }]);
    expect(receipt.reason).toMatch(/transcript|锚点/);
    expect(ledger.committed().records[0]).toMatchObject({ state: "needs_attention" });
    expect(await pathExists(history)).toBe(true);
  });

  it("claude anchored residue: engine cleanly deletes all four classes and removes the residual record", async () => {
    const configDir = await temp("eng-claude-ok");
    const sid = "session-engine-ok";
    const transcript = path.join(configDir, "projects", "project-one", `${sid}.jsonl`);
    const sibling = path.join(configDir, "projects", "project-one", sid);
    const history = path.join(configDir, "file-history", sid);
    const tasks = path.join(configDir, "tasks", sid);
    await writeSynthetic(transcript, '{"type":"summary"}\n');
    await writeSynthetic(path.join(sibling, "agent.jsonl"), "{}\n");
    await writeSynthetic(path.join(history, "snap.json"), "{}\n");
    await writeSynthetic(path.join(tasks, "task.json"), "{}\n");
    const { engine, ledger, ref } = await harness("claude", sid, configDir, {
      env: { CLAUDE_CONFIG_DIR: configDir },
    });
    const receipt = await engine.cleanupResidual(ref.recordId, ref.generation);
    expect(receipt.status).toBe("deleted");
    expect(receipt.nativeClean).toBe(true);
    expect(receipt.providerDeleted).toBe(true);
    expect(receipt.notice).toBeUndefined();
    for (const p of [transcript, sibling, history, tasks]) expect(await pathExists(p)).toBe(false);
    expect(ledger.committed().records).toEqual([]);
  });

  it("opencode no-op CLI: purge returns success yet the DB row survives → engine failed, record stays pending, row untouched", async () => {
    const home = await temp("eng-opencode");
    const root = path.join(home, ".local", "share", "opencode");
    await mkdir(root, { recursive: true });
    const db = new DatabaseSync(path.join(root, "opencode.db"));
    try {
      db.exec("CREATE TABLE session (id TEXT PRIMARY KEY)");
      db.prepare("INSERT INTO session (id) VALUES (?)").run("ses_engine_232");
    } finally {
      db.close();
    }
    const sid = "ses_engine_232";
    const { engine, ledger, ref } = await harness("opencode", sid, home, {
      home,
      env: {},
      runCommand: async () => ({ stdout: "", stderr: "" }),
      openCodeVersion: { supportsStandalone: async () => false },
    });
    const receipt = await engine.cleanupResidual(ref.recordId, ref.generation);
    expect(receipt.status).toBe("failed");
    expect(receipt.nativeClean).toBe(false);
    expect(receipt.error).toMatch(/残留/);
    expect(ledger.committed().records[0]).toMatchObject({ state: "pending" });
    expect(ledger.committed().records[0]!.lastError).toBeTruthy();
  });

  it("dsh SQLite backend: terminal unknown → engine marks needs_attention with zero CLI/zero deletion and keeps native files", async () => {
    const home = await temp("eng-dsh-backend");
    const uuid = "dddddddd-dddd-4ddd-8ddd-dddddddddddd";
    const sessionDir = path.join(home, ".dsh", "sessions", "slug-a", uuid);
    const transcript = path.join(sessionDir, "session.v4.jsonl");
    await writeSynthetic(transcript, "synthetic transcript");
    const backend = path.join(home, ".dsh", "sessions", ".segments", "sessions.sqlite");
    await writeSynthetic(backend, "placeholder");
    const { engine, ledger, ref } = await harness("dsh", uuid, home, { home, env: {} });
    const receipt = await engine.cleanupResidual(ref.recordId, ref.generation);
    expect(receipt.status).toBe("needs_attention");
    expect(receipt.nativeClean).toBe(false);
    expect(receipt.error).toMatch(/SQLite/);
    expect(receipt.residues).toEqual([
      { category: "dsh.sqlite_backend", location: "sessions/.segments/sessions.sqlite" },
    ]);
    expect(ledger.committed().records[0]).toMatchObject({ state: "needs_attention" });
    expect(await pathExists(transcript)).toBe(true);
    expect(await pathExists(backend)).toBe(true);
  });

  it("codex no-op CLI leaves the row → failed pending; a later real official delete retry converges to deleted and removes the record", async () => {
    const home = await temp("eng-codex-retry");
    const root = path.join(home, ".codex");
    await mkdir(root, { recursive: true });
    const dbPath = path.join(root, "state_5.sqlite");
    const db = new DatabaseSync(dbPath);
    try {
      db.exec("CREATE TABLE threads (id TEXT PRIMARY KEY, rollout_path TEXT, title TEXT, first_user_message TEXT)");
      db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?)").run(CODEX_UUID, "", "SECRET_TITLE", "SECRET_MSG");
    } finally {
      db.close();
    }
    let calls = 0;
    const runCommand: RunCommand = async (_command, args) => {
      calls += 1;
      if (args[0] === "delete" && args[1] === CODEX_UUID && args[2] === "--force") {
        if (calls >= 2) {
          const w = new DatabaseSync(dbPath);
          try {
            w.prepare("DELETE FROM threads WHERE id = ?").run(CODEX_UUID);
          } finally {
            w.close();
          }
        }
        return { stdout: calls === 1 ? "Deleted thread" : "", stderr: "" };
      }
      return { stdout: "", stderr: "" };
    };
    const { engine, ledger, ref } = await harness("codex", CODEX_UUID, root, { home, env: {}, runCommand });

    const first = await engine.cleanupResidual(ref.recordId, ref.generation);
    expect(first.status).toBe("failed");
    expect(first.nativeClean).toBe(false);
    expect(first.residues).toEqual([{ category: "codex.thread_row", location: "state_5.sqlite:threads(id)" }]);
    expect(JSON.stringify(first)).not.toContain("SECRET_TITLE");
    expect(JSON.stringify(first)).not.toContain("SECRET_MSG");
    expect(ledger.committed().records[0]).toMatchObject({ state: "pending" });

    const second = await engine.cleanupResidual(ref.recordId, ref.generation);
    expect(second.status).toBe("deleted");
    expect(second.nativeClean).toBe(true);
    expect(second.providerDeleted).toBe(true);
    expect(calls).toBe(2);
    expect(ledger.committed().records).toEqual([]);
  });
});
