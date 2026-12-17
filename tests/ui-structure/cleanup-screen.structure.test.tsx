/**
 * G2 runtime structure scenarios — canonical-v3 v3-r2 (COMMON-R6 §6, ADOPTION §6).
 * v3-r2: unmount via unmountStructure (act-wrapped, zero spurious act warnings);
 * PaseoApi wire list results injected via harness.paseoListResults (fail-closed
 * standard mock never fabricates them).
 *
 * Renders the REAL client surfaces against the faithful host doubles
 * (scripts/ui-structure). SettingsCard reproduces the host v0.20.3
 * Children.toArray semantics verbatim, so U5/U2/U4/U1/U3 are checked on the
 * tree the HOST would actually render. No vi.mock of @getpaseo/plugin* or
 * react-native here (ADOPTION §4): the aliases provide the doubles, and stub
 * data is validated by the repo's real zod schemas.
 *
 * Fix-ASC-Timeout: the screen drives server-side background operations
 * (op.start/op.status/op.cancel). Terminal-on-start snapshots exercise the
 * result-application structure without timers; running snapshots + fake timers
 * exercise the live progress card, the cancel buttons and the busy-disabled
 * states. Coverage: loading / empty / full / error / repair-results
 * collapse+expand / busy-disabled (cleanup + hard-delete) / compact /
 * cancel-remainder / brain-orphan warning. The settings-screen registration and
 * the settings-container render path are covered by settings-entry.structure.test.tsx.
 */
import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import {
  assertCleanStructure,
  renderStructure,
  unmountStructure,
} from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { ArchivedCleanupScreen } from "../../client/cleanup-screen";
import {
  listArchivedSessions,
  operationSnapshotSchema,
  type OperationSnapshot,
} from "../../shared/contracts";

const theme = {
  colors: {
    accent: "#00ff00",
    accentForeground: "#000000",
    border: "#333333",
    foreground: "#ffffff",
    foregroundMuted: "#aaaaaa",
    statusDanger: "#ff0000",
    statusSuccess: "#00aa00",
    statusWarning: "#ffaa00",
    surface0: "#000000",
    surface1: "#111111",
    surface2: "#222222",
  },
} as any;

function screenProps(compact = false, navigation?: any) {
  return {
    theme,
    host: { id: "h", label: "H" },
    layout: { compact, platform: compact ? "ios" : "web" },
    navigation,
  } as any;
}

function sessionItem(index: number) {
  return {
    agentId: `agent-${index}`,
    provider: "codex",
    title: `Title ${index}`,
    cwd: "C:\\workspace",
    archivedAt: "2026-12-01T00:00:00.000Z",
  };
}

function stubList(count: number) {
  harness.rpcImpls["archived-cleanup.list"] = async () =>
    listArchivedSessions.output.parse({
      items: Array.from({ length: count }, (_, index) => sessionItem(index)),
    });
}

const auditReport = {
  generatedAt: "2026-12-11T00:00:00.000Z",
  counts: {
    orphanWorkspaceAgents: 2,
    crossHostOrphanChildren: 1,
    ephemeralOrphans: 3,
    uncleanedNativeResiduals: 1,
  },
  orphanWorkspaceAgents: [
    {
      agentId: "orphan-1",
      provider: "codex",
      title: null,
      workspaceId: "ws-archived",
      reason: "workspace_archived",
    },
  ],
  crossHostOrphanChildren: [],
  ephemeralOrphans: [],
  uncleanedNativeResiduals: [],
  warnings: ["provider scan warning"],
};

/** 2 failed + 8 planned: collapsed shows 7 rows, expanded shows all 10. */
const repairPreview = {
  dryRun: true,
  results: [
    ...Array.from({ length: 8 }, (_, index) => ({
      category: "orphanWorkspaceAgents",
      targetId: `planned-${index}`,
      action: "归档所属工作区已归档或缺失的会话",
      status: "planned",
      error: null,
    })),
    ...Array.from({ length: 2 }, (_, index) => ({
      category: "orphanWorkspaceAgents",
      targetId: `failed-${index}`,
      action: "归档所属工作区已归档或缺失的会话",
      status: "failed",
      error: `boom-${index}`,
    })),
  ],
};

let opSeq = 0;
function snapshotFor(input: any, overrides: Record<string, unknown> = {}): OperationSnapshot {
  opSeq += 1;
  const kind = input.kind;
  return operationSnapshotSchema.parse({
    id: `op-structure-${opSeq}`,
    kind,
    status: "completed",
    startedAt: "2026-12-17T00:00:00.000Z",
    finishedAt: "2026-12-17T00:00:01.000Z",
    cancelRequested: false,
    progress: { phase: "finalizing", processed: 0, total: 0, succeeded: 0, skipped: 0, failed: 0, detail: null },
    error: null,
    ...(kind === "repair" ? { categories: input.categories, dryRun: input.dryRun ?? true } : {}),
    auditReport: null,
    repairReport: null,
    cleanupResults: null,
    ...overrides,
  });
}

function deletedResult(agentId: string) {
  return {
    agentId,
    status: "deleted",
    providerDeleted: true,
    paseoDeleted: true,
    error: null,
    provider: "codex",
    nativeSessionId: `native-${agentId}`,
  };
}

/** Default: every operation completes immediately with a faithful report. */
function stubTerminalOperations() {
  harness.rpcImpls["archived-cleanup.op.start"] = async (input: any) => {
    if (input.kind === "audit") return { operation: snapshotFor(input, { auditReport }) };
    if (input.kind === "repair") {
      if (input.dryRun === false) {
        const confirmed = new Set(input.confirmTargetIds ?? []);
        return {
          operation: snapshotFor(input, {
            repairReport: {
              dryRun: false,
              results: (input.categories ?? []).flatMap((category: string) =>
                category === "ephemeralOrphans" || category === "uncleanedNativeResiduals"
                  ? [...confirmed].map((targetId) => ({
                      category,
                      targetId,
                      action: "delete",
                      status: "repaired",
                      error: null,
                    }))
                  : [
                      {
                        category,
                        targetId: "orphan-1",
                        action: "归档所属工作区已归档或缺失的会话",
                        status: "repaired",
                        error: null,
                      },
                    ],
              ),
            },
          }),
        };
      }
      return { operation: snapshotFor(input, { repairReport: repairPreview }) };
    }
    return {
      operation: snapshotFor(input, { cleanupResults: input.agentIds.map(deletedResult) }),
    };
  };
  harness.rpcImpls["archived-cleanup.op.status"] = async () => ({ operation: null });
  harness.rpcImpls["archived-cleanup.op.cancel"] = async () => ({ operation: null });
}

type Renderer = Awaited<ReturnType<typeof renderStructure>>;

function hostAll(renderer: Renderer, predicate: (props: any) => boolean) {
  return renderer.root.findAll((node) => typeof node.type === "string" && predicate(node.props));
}

function detailRowCount(renderer: Renderer): number {
  return hostAll(renderer, (props) => typeof props.testID === "string" && /^repair-result-\d+$/.test(props.testID)).length;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

async function advancePoll(ms = 500) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

beforeEach(() => {
  resetHarness();
  opSeq = 0;
  harness.paseoListResults.agents = {
    requestId: "req-structure",
    subscriptionId: "sub-structure",
    entries: [],
    pageInfo: { prevCursor: null, hasMore: false, nextCursor: null },
    subscription: { release: async () => {}, subscribe: () => {} },
  };
  stubTerminalOperations();
});

afterEach(() => {
  vi.useRealTimers();
});

test("loading: structure clean while the list RPC is pending", async () => {
  const gate = deferred<any>();
  harness.rpcImpls["archived-cleanup.list"] = () => gate.promise;
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));
  assertCleanStructure(renderer.toJSON());
  expect(hostAll(renderer, (props) => props.label === "正在加载已归档会话…")).toHaveLength(1);
  await act(async () => {
    gate.resolve(listArchivedSessions.output.parse({ items: [] }));
  });
  assertCleanStructure(renderer.toJSON());
  await unmountStructure(renderer);
});

test("empty: structure clean with no archived sessions", async () => {
  stubList(0);
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));
  const result = assertCleanStructure(renderer.toJSON());
  expect(result.stats.cards).toBeGreaterThan(0);
  expect(result.stats.sections).toBe(2);
  expect(hostAll(renderer, (props) => props.label === "没有已归档会话")).toHaveLength(1);
  await unmountStructure(renderer);
});

test("full data: audit, warnings and repair preview collapse/expand stay structure clean", async () => {
  stubList(3);
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));
  assertCleanStructure(renderer.toJSON());
  expect(hostAll(renderer, (props) => props.testID === "audit-empty")).toHaveLength(1);

  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(renderer.root.findByProps({ testID: "audit-count-orphanWorkspaceAgents" }).props.label).toContain("(2)");
  expect(hostAll(renderer, (props) => props.testID === "audit-warnings")).toHaveLength(1);

  await act(async () => {
    renderer.root.findByProps({ testID: "audit-dryrun-orphanWorkspaceAgents" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(renderer.root.findByProps({ testID: "repair-results-summary" }).props.label).toContain("10");
  expect(detailRowCount(renderer)).toBe(7);

  await act(async () => {
    renderer.root.findByProps({ testID: "repair-results-toggle" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(detailRowCount(renderer)).toBe(10);

  await act(async () => {
    renderer.root.findByProps({ testID: "repair-results-toggle" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(detailRowCount(renderer)).toBe(7);
  await unmountStructure(renderer);
});

test("error: list and audit RPC failures keep structure clean", async () => {
  harness.rpcImpls["archived-cleanup.list"] = async () => {
    throw new Error("daemon offline");
  };
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));
  assertCleanStructure(renderer.toJSON());
  expect(harness.toastCalls.some((call) => call.kind === "error" && call.message === "daemon offline")).toBe(true);

  harness.rpcImpls["archived-cleanup.op.start"] = async () => {
    throw new Error("audit rpc down");
  };
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(harness.toastCalls.some((call) => call.kind === "error" && call.message === "audit rpc down")).toBe(true);
  await unmountStructure(renderer);
});

test("busy/disabled: cleanup in flight keeps structure clean and controls disabled", async () => {
  vi.useFakeTimers();
  stubList(2);
  const running = operationSnapshotSchema.parse({
    id: "op-cleanup-running",
    kind: "cleanup",
    status: "running",
    startedAt: "2026-12-17T00:00:00.000Z",
    finishedAt: null,
    cancelRequested: false,
    progress: { phase: "running", processed: 0, total: 2, succeeded: 0, skipped: 0, failed: 0, detail: null },
    error: null,
    auditReport: null,
    repairReport: null,
    cleanupResults: null,
  });
  harness.rpcImpls["archived-cleanup.op.start"] = async () => ({ operation: running });
  harness.rpcImpls["archived-cleanup.op.status"] = async () => ({ operation: running });
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));

  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "全选已归档会话" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "永久删除已选会话" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ label: "确认批量删除" }).props.onPress();
  });

  assertCleanStructure(renderer.toJSON());
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.label).toContain("正在清理");
  expect(hostAll(renderer, (props) => props.testID === "cleanup-operation-cancel")).toHaveLength(1);
  expect(renderer.root.findByProps({ accessibilityLabel: "永久删除已选会话" }).props.disabled).toBe(true);
  expect(renderer.root.findByProps({ accessibilityLabel: "刷新已归档会话" }).props.disabled).toBe(true);
  expect(renderer.root.findByProps({ accessibilityLabel: "选择 Title 0 以清理" }).props.disabled).toBe(true);

  // Terminal poll: completed → progress card removed, structure clean.
  const completed = { ...running, status: "completed" as const, finishedAt: "2026-12-17T00:01:00.000Z", cleanupResults: ["agent-0", "agent-1"].map(deletedResult) };
  harness.rpcImpls["archived-cleanup.op.status"] = async () => ({ operation: completed });
  await advancePoll();
  assertCleanStructure(renderer.toJSON());
  expect(hostAll(renderer, (props) => props.testID === "batch-progress")).toHaveLength(0);
  await unmountStructure(renderer);
});

test("hard-delete confirmation: pending execution disables cancel, structure stays clean", async () => {
  vi.useFakeTimers();
  stubList(1);
  const running = operationSnapshotSchema.parse({
    id: "op-repair-running",
    kind: "repair",
    status: "running",
    startedAt: "2026-12-17T00:00:00.000Z",
    finishedAt: null,
    cancelRequested: false,
    progress: { phase: "running", processed: 0, total: 1, succeeded: 0, skipped: 0, failed: 0, detail: null },
    error: null,
    categories: ["ephemeralOrphans"],
    dryRun: false,
    auditReport: null,
    repairReport: null,
    cleanupResults: null,
  });
  let repairCalls = 0;
  harness.rpcImpls["archived-cleanup.op.start"] = async (input: any) => {
    if (input.kind === "repair" && input.dryRun === false) {
      repairCalls += 1;
      return { operation: running };
    }
    if (input.kind === "repair") {
      return {
        operation: snapshotFor(input, {
          repairReport: {
            dryRun: true,
            results: [{ category: "ephemeralOrphans", targetId: "shell-1", action: "delete", status: "planned", error: null }],
          },
        }),
      };
    }
    return { operation: snapshotFor(input, { auditReport }) };
  };
  harness.rpcImpls["archived-cleanup.op.status"] = async () => ({ operation: running });
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "audit-repair-ephemeralOrphans" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(hostAll(renderer, (props) => props.testID === "hard-delete-confirm")).toHaveLength(1);

  await act(async () => {
    renderer.root.findByProps({ testID: "hard-delete-confirm" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(repairCalls).toBe(1);
  expect(renderer.root.findByProps({ testID: "hard-delete-cancel" }).props.disabled).toBe(true);
  expect(hostAll(renderer, (props) => props.testID === "audit-operation-progress")).toHaveLength(1);
  expect(hostAll(renderer, (props) => props.testID === "audit-operation-cancel")).toHaveLength(1);

  const completed = {
    ...running,
    status: "completed" as const,
    finishedAt: "2026-12-17T00:01:00.000Z",
    repairReport: { dryRun: false, results: [{ category: "ephemeralOrphans", targetId: "shell-1", action: "delete", status: "repaired", error: null }] },
  };
  harness.rpcImpls["archived-cleanup.op.status"] = async () => ({ operation: completed });
  await advancePoll();
  assertCleanStructure(renderer.toJSON());
  await unmountStructure(renderer);
});

test("cancel remainder: banner and continuation stay structure clean", async () => {
  stubList(2);
  let cleanupCalls = 0;
  harness.rpcImpls["archived-cleanup.op.start"] = async (input: any) => {
    if (input.kind !== "cleanup") return { operation: snapshotFor(input, { auditReport }) };
    cleanupCalls += 1;
    if (cleanupCalls === 1) {
      return {
        operation: snapshotFor(input, {
          status: "cancelled",
          cleanupResults: [deletedResult("agent-0")],
        }),
      };
    }
    return { operation: snapshotFor(input, { cleanupResults: input.agentIds.map(deletedResult) }) };
  };
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "全选已归档会话" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "永久删除已选会话" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ label: "确认批量删除" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  const banner = renderer.root.findByProps({ testID: "cleanup-remaining" });
  expect(banner.props.label).toContain("1");

  await act(async () => {
    banner.props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(hostAll(renderer, (props) => props.testID === "cleanup-remaining")).toHaveLength(0);
  await unmountStructure(renderer);
});

test("per-session delete confirmation: structure clean while confirming and after a rejected operation", async () => {
  stubList(2);
  harness.rpcImpls["archived-cleanup.op.start"] = async () => {
    throw new Error("cleanup rpc down");
  };
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "永久删除 Title 0" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(hostAll(renderer, (props) => props.label === "确认永久删除")).toHaveLength(1);
  await act(async () => {
    renderer.root.findByProps({ label: "确认永久删除" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(harness.toastCalls.some((call) => call.kind === "error" && call.message === "cleanup rpc down")).toBe(true);
  await unmountStructure(renderer);
});

test("compact layout: full scenario structure clean on a phone-sized layout", async () => {
  stubList(3);
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps(true)));
  assertCleanStructure(renderer.toJSON());
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  await act(async () => {
    renderer.root.findByProps({ testID: "audit-dryrun-orphanWorkspaceAgents" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  await act(async () => {
    renderer.root.findByProps({ testID: "repair-results-toggle" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(detailRowCount(renderer)).toBe(10);
  await unmountStructure(renderer);
});

/**
 * CL-F12: while a cleanup batch is busy, EVERY audit/repair action button is
 * disabled (dry-run, repair, hard-delete confirm/cancel), so no concurrent
 * audit or repair can be triggered mid-cleanup.
 */
test("busy-disabled: cleanup in flight disables audit dry-run and repair buttons", async () => {
  vi.useFakeTimers();
  stubList(2);
  const running = operationSnapshotSchema.parse({
    id: "op-cleanup-busy",
    kind: "cleanup",
    status: "running",
    startedAt: "2026-12-17T00:00:00.000Z",
    finishedAt: null,
    cancelRequested: false,
    progress: { phase: "running", processed: 0, total: 2, succeeded: 0, skipped: 0, failed: 0, detail: null },
    error: null,
    auditReport: null,
    repairReport: null,
    cleanupResults: null,
  });
  harness.rpcImpls["archived-cleanup.op.start"] = async (input: any) =>
    input.kind === "cleanup" ? { operation: running } : { operation: snapshotFor(input, { auditReport }) };
  harness.rpcImpls["archived-cleanup.op.status"] = async () => ({ operation: running });
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));

  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  expect(renderer.root.findByProps({ testID: "audit-dryrun-orphanWorkspaceAgents" }).props.disabled).toBe(false);
  expect(renderer.root.findByProps({ testID: "audit-repair-orphanWorkspaceAgents" }).props.disabled).toBe(false);

  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "全选已归档会话" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "永久删除已选会话" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ label: "确认批量删除" }).props.onPress();
  });

  assertCleanStructure(renderer.toJSON());
  expect(renderer.root.findByProps({ testID: "audit-dryrun-orphanWorkspaceAgents" }).props.disabled).toBe(true);
  expect(renderer.root.findByProps({ testID: "audit-repair-orphanWorkspaceAgents" }).props.disabled).toBe(true);
  expect(renderer.root.findByProps({ testID: "audit-dryrun-ephemeralOrphans" }).props.disabled).toBe(true);
  expect(renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.disabled).toBe(true);

  const completed = { ...running, status: "completed" as const, finishedAt: "2026-12-17T00:01:00.000Z", cleanupResults: ["agent-0", "agent-1"].map(deletedResult) };
  harness.rpcImpls["archived-cleanup.op.status"] = async () => ({ operation: completed });
  await advancePoll();
  assertCleanStructure(renderer.toJSON());
  expect(renderer.root.findByProps({ testID: "audit-dryrun-orphanWorkspaceAgents" }).props.disabled).toBe(false);
  expect(renderer.root.findByProps({ testID: "audit-repair-orphanWorkspaceAgents" }).props.disabled).toBe(false);
  await unmountStructure(renderer);
});

/**
 * CL-F4: the hard-delete confirmation for Antigravity brain orphans must warn
 * explicitly about `.user_uploaded/` / `scratch/` user work files, and the
 * warning stays visible in the execution results. Structure stays G2-clean.
 */
test("brain-orphan warning: hard confirmation and results carry the user-file warning", async () => {
  stubList(1);
  const brainAudit = {
    ...auditReport,
    counts: { ...auditReport.counts, ephemeralOrphans: 1 },
    ephemeralOrphans: [
      {
        provider: "antigravity",
        nativeSessionId: "brain-1",
        reason: "brain_orphan",
        detail: "12 files, 4096 bytes, no summary row, stale > 7 days",
      },
    ],
  };
  harness.rpcImpls["archived-cleanup.op.start"] = async (input: any) => {
    if (input.kind === "audit") return { operation: snapshotFor(input, { auditReport: brainAudit }) };
    if (input.kind === "repair" && input.dryRun === false) {
      return {
        operation: snapshotFor(input, {
          repairReport: {
            dryRun: false,
            results: [{ category: "ephemeralOrphans", targetId: "brain-1", action: "删除临时空壳孤儿（brain_orphan）", status: "repaired", error: null }],
          },
        }),
      };
    }
    return {
      operation: snapshotFor(input, {
        repairReport: {
          dryRun: true,
          results: [{ category: "ephemeralOrphans", targetId: "brain-1", action: "删除临时空壳孤儿（brain_orphan）", status: "planned", error: null }],
        },
      }),
    };
  };
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "audit-repair-ephemeralOrphans" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());

  const warning = renderer.root.findByProps({ testID: "brain-orphan-warning" });
  expect(warning.props.error).toContain(".user_uploaded/");
  expect(warning.props.error).toContain("scratch/");
  expect(hostAll(renderer, (props) => props.testID === "brain-orphan-warning")).toHaveLength(1);

  await act(async () => {
    renderer.root.findByProps({ testID: "hard-delete-confirm" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  // The results card keeps the warning (action text carries the reason).
  expect(hostAll(renderer, (props) => props.testID === "brain-orphan-warning")).toHaveLength(1);
  await unmountStructure(renderer);
});

test("brain-orphan warning: non-brain ephemeral confirmations carry no brain warning", async () => {
  stubList(1);
  harness.rpcImpls["archived-cleanup.op.start"] = async (input: any) => {
    if (input.kind === "audit") return { operation: snapshotFor(input, { auditReport }) };
    return {
      operation: snapshotFor(input, {
        repairReport: {
          dryRun: true,
          results: [{ category: "ephemeralOrphans", targetId: "shell-1", action: "删除临时空壳孤儿（zero_step_conversation）", status: "planned", error: null }],
        },
      }),
    };
  };
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "audit-repair-ephemeralOrphans" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(hostAll(renderer, (props) => props.testID === "brain-orphan-warning")).toHaveLength(0);
  await unmountStructure(renderer);
});
