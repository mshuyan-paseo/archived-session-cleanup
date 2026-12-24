/**
 * Fix-ASC-Timeout: the cleanup screen now drives server-side single-flight
 * background operations (op.start / op.status / op.cancel) instead of the
 * former 25-id client batching against the synchronous audit/repair/cleanup
 * RPCs. These tests cover: one-shot whole-selection submission (119 brain
 * orphans / 205 archived sessions), real progress rendering via serial 500ms
 * polling, the cancel button + cancelRequested state, re-mount adoption of a
 * running task, 3-consecutive-error polling tolerance, unmount timer cleanup,
 * terminal result application (audit/repair/cleanup) and the preserved P4
 * preview → explicit-confirmation hard-delete flow.
 */
import { act, create, type ReactTestRenderer } from "react-test-renderer";
import type { ReactNode } from "react";
import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { ArchivedCleanupScreen, CLIENT_BATCH_SIZE } from "./cleanup-screen";
import { PLUGIN_VERSION } from "../shared/version";
import {
  MAX_BATCH_SIZE,
  MAX_OPERATION_TARGETS,
  type AuditCategory,
  type CleanupResult,
  type ConsistencyRepairReport,
  type OperationSnapshot,
  type OperationStartInput,
  type RepairResult,
} from "../shared/contracts";

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

function deletedResult(agentId: string): CleanupResult {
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

const harness = vi.hoisted(() => {
  const state: {
    items: Array<{
      agentId: string;
      provider: string;
      title: string | null;
      cwd: string;
      archivedAt: string;
    }>;
    listCalls: number;
    listOptions: { filter?: Record<string, unknown> } | null;
    listOverride: null | (() => Promise<{ items: Array<{ agentId: string; provider: string; title: string | null; cwd: string; archivedAt: string }> }>);
    emitUpdate: ((message: unknown) => void) | null;
    emitSnapshot: ((snapshot: unknown) => void) | null;
    auditWarnings: string[];
    hardTargets: string[];
    operations: Map<string, OperationSnapshot>;
    opSeq: number;
  } = {
    items: [],
    listCalls: 0,
    listOptions: null,
    listOverride: null as null | (() => Promise<{ items: typeof state.items }>),
    emitUpdate: null,
    emitSnapshot: null,
    auditWarnings: [],
    hardTargets: ["shell-1", "shell-2"],
    operations: new Map(),
    opSeq: 0,
  };
  const listRpc = async () => {
    state.listCalls += 1;
    if (state.listOverride) return state.listOverride();
    return { items: state.items };
  };
  const toastShow = vi.fn();
  const toastError = vi.fn();

  function defaultAuditReport() {
    return {
      generatedAt: "2026-11-07T00:00:00.000Z",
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
          reason: "workspace_archived" as const,
        },
      ],
      crossHostOrphanChildren: [],
      ephemeralOrphans: [],
      uncleanedNativeResiduals: [],
      warnings: state.auditWarnings,
    };
  }

  /** Faithful full-snapshot repair answer (same semantics as the server). */
  function repairReportFor(input: {
    categories: AuditCategory[];
    dryRun?: boolean;
    confirmTargetIds?: string[];
  }): ConsistencyRepairReport {
    const category = input.categories[0]!;
    const dryRun = input.dryRun ?? true;
    if (category === "ephemeralOrphans" || category === "uncleanedNativeResiduals") {
      const targets = state.hardTargets;
      if (dryRun) {
        return {
          dryRun: true,
          results: targets.map((targetId) => ({
            category,
            targetId,
            action: "delete",
            status: "planned" as const,
            error: null,
          })),
        };
      }
      const confirmed = input.confirmTargetIds ?? [];
      return {
        dryRun: false,
        results: targets.map((targetId) => {
          const isConfirmed = confirmed.includes(targetId);
          return {
            category,
            targetId,
            action: "delete",
            status: isConfirmed ? ("repaired" as const) : ("skipped" as const),
            error: isConfirmed ? null : "Not in confirmTargetIds; skipped",
          };
        }),
      };
    }
    return {
      dryRun,
      results: [
        {
          category,
          targetId: "orphan-1",
          action: "归档所属工作区已归档或缺失的会话",
          status: dryRun ? ("planned" as const) : ("repaired" as const),
          error: null,
        },
      ],
    };
  }

  function makeSnapshot(input: OperationStartInput): OperationSnapshot {
    state.opSeq += 1;
    const kind = input.kind;
    const snapshot: OperationSnapshot = {
      id: `op-${state.opSeq}`,
      kind,
      status: "completed",
      startedAt: "2026-12-17T00:00:00.000Z",
      finishedAt: "2026-12-17T00:00:01.000Z",
      cancelRequested: false,
      progress: {
        phase: "finalizing",
        processed: 0,
        total: 0,
        succeeded: 0,
        skipped: 0,
        failed: 0,
        detail: null,
      },
      error: null,
      ...(kind === "repair"
        ? { categories: input.categories, dryRun: input.dryRun ?? true }
        : {}),
      auditReport: kind === "audit" ? defaultAuditReport() : null,
      repairReport: kind === "repair" ? repairReportFor(input) : null,
      cleanupResults: kind === "cleanup" ? input.agentIds.map(deletedResult) : null,
      agentIds: kind === "cleanup" ? [...input.agentIds] : null,
    };
    state.operations.set(snapshot.id, snapshot);
    return snapshot;
  }

  const opStart = vi.fn(async (input: OperationStartInput) => ({
    operation: makeSnapshot(input),
  }));
  // The real server answers every poll with a FRESH snapshot copy; returning
  // the same mutable object would let React bail out on identical reference.
  const opStatus = vi.fn(async (input?: { operationId?: string }) => {
    if (input?.operationId) {
      const found = state.operations.get(input.operationId);
      return { operation: found ? structuredClone(found) : null };
    }
    const latest = [...state.operations.values()].at(-1) ?? null;
    return { operation: latest ? structuredClone(latest) : null };
  });
  const opCancel = vi.fn(async ({ operationId }: { operationId: string }) => {
    const snapshot = state.operations.get(operationId);
    if (snapshot && snapshot.status === "running") snapshot.cancelRequested = true;
    return { operation: snapshot ? structuredClone(snapshot) : null };
  });

  const subscription = {
    release: async () => {},
    subscribe: (observer: { update: (message: unknown) => void; snapshot: (snapshot: unknown) => void }) => {
      state.emitUpdate = observer.update;
      state.emitSnapshot = observer.snapshot;
    },
  };
  const paseo = {
    agents: {
      list: async (options?: { filter?: Record<string, unknown> }) => {
        state.listOptions = options ?? null;
        return { entries: [], subscription };
      },
    },
  };
  return {
    state,
    listRpc,
    opStart,
    opStatus,
    opCancel,
    toastShow,
    toastError,
    paseo,
    subscription,
    makeSnapshot,
    repairReportFor,
  };
});

vi.mock("@getpaseo/plugin/client", () => {
  return {
    usePaseo: () => harness.paseo,
    useRpc: (contract: { name: string }) => {
      if (contract.name === "archived-cleanup.list") return harness.listRpc;
      if (contract.name === "archived-cleanup.op.start") return harness.opStart;
      if (contract.name === "archived-cleanup.op.status") return harness.opStatus;
      if (contract.name === "archived-cleanup.op.cancel") return harness.opCancel;
      throw new Error(`unexpected rpc: ${contract.name}`);
    },
  };
});

vi.mock("@getpaseo/plugin/client/ui", async () => {
  const React = await import("react");
  const toast = { show: harness.toastShow, error: harness.toastError };
  return {
    Icon: "Icon",
    SettingsAction: "SettingsAction",
    SettingsCard: "SettingsCard",
    SettingsRow: "SettingsRow",
    useToast: () => toast,
    SettingsSection: (props: { trailing?: ReactNode; children?: ReactNode }) =>
      React.createElement("SettingsSection", props, props.trailing, props.children),
  };
});

vi.mock("react-native", () => ({
  ActivityIndicator: "ActivityIndicator",
  Pressable: "Pressable",
  View: "View",
}));

beforeEach(() => {
  harness.state.items = [];
  harness.state.listCalls = 0;
  harness.state.listOptions = null;
  harness.state.listOverride = null;
  harness.state.emitUpdate = null;
  harness.state.emitSnapshot = null;
  harness.state.auditWarnings = [];
  harness.state.hardTargets = ["shell-1", "shell-2"];
  harness.state.operations = new Map();
  harness.state.opSeq = 0;
  harness.opStart.mockClear();
  harness.opStatus.mockClear();
  // Earlier polling tests install a persistent rejected implementation; always start each test
  // from the real default op.status behavior (latest stored snapshot / by operationId).
  harness.opStatus.mockReset();
  harness.opStatus.mockImplementation(async (input?: { operationId?: string }) => {
    if (input?.operationId) {
      const found = harness.state.operations.get(input.operationId);
      return { operation: found ? structuredClone(found) : null };
    }
    const latest = [...harness.state.operations.values()].at(-1) ?? null;
    return { operation: latest ? structuredClone(latest) : null };
  });
  harness.opCancel.mockClear();
  harness.toastShow.mockReset();
  harness.toastError.mockReset();
});

afterEach(() => {
  vi.useRealTimers();
});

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
};

async function renderScreen(
  layout: { compact: boolean; platform: string } = { compact: false, platform: "web" },
  host: { id: string; label: string } = { id: "host", label: "Host" },
) {
  let renderer: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <ArchivedCleanupScreen
        theme={theme}
        host={host}
        layout={layout as never}
      />,
    );
  });
  return renderer!;
}

async function pressButton(renderer: ReactTestRenderer, accessibilityLabel: string) {
  const button = renderer.root.findByProps({ accessibilityLabel });
  await act(async () => {
    button.props.onPress();
  });
}

async function pressTestID(renderer: ReactTestRenderer, testID: string) {
  const node = renderer.root.findByProps({ testID });
  await act(async () => {
    node.props.onPress();
  });
}

async function advancePoll(ms = 500) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

/** Store a RUNNING snapshot the default op.status will serve to the poller. */
function seedRunning(kind: OperationSnapshot["kind"], extra: Partial<OperationSnapshot> = {}): OperationSnapshot {
  harness.state.opSeq += 1;
  const snapshot: OperationSnapshot = {
    id: `op-running-${harness.state.opSeq}`,
    kind,
    status: "running",
    startedAt: "2026-12-17T00:00:00.000Z",
    finishedAt: null,
    cancelRequested: false,
    progress: { phase: "running", processed: 0, total: null, succeeded: 0, skipped: 0, failed: 0, detail: null },
    error: null,
    auditReport: null,
    repairReport: null,
    cleanupResults: null,
    agentIds: null,
    ...extra,
  };
  harness.state.operations.set(snapshot.id, snapshot);
  return snapshot;
}

function startCallsOfKind(kind: OperationSnapshot["kind"]) {
  return harness.opStart.mock.calls.map(([input]) => input).filter((input) => input.kind === kind);
}

test.each([
  { compact: false, platform: "web" as const },
  { compact: true, platform: "ios" as const },
  { compact: true, platform: "android" as const },
])("renders in a plain content container (the host settings page owns scrolling) on %o", async (layout) => {
  const renderer = await renderScreen(layout);
  const content = renderer.root.findByProps({ testID: "archived-session-content" });
  expect(content.type).toBe("View");
  expect(renderer.root.findAllByType("ScrollView" as never)).toHaveLength(0);
  expect(renderer.root.findByProps({ testID: "archived-session-host" }).props).toMatchObject({
    label: "Host",
    hint: expect.stringContaining(PLUGIN_VERSION),
  });
  await act(async () => renderer.unmount());
});

test("CLIENT_BATCH_SIZE stays exported for legacy synchronous-RPC callers", () => {
  expect(CLIENT_BATCH_SIZE).toBe(25);
});

/** One realistic `agent_update` upsert as the SDK delivers it. */
function upsertMessage(agentId: string, archivedAt: string | null) {
  return {
    type: "agent_update",
    payload: { kind: "upsert", agent: { id: agentId, provider: "codex", archivedAt } },
  };
}

const removeMessage = (agentId: string) => ({
  type: "agent_update",
  payload: { kind: "remove", agentId },
});

async function settleDebounce() {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 180));
  });
}

test("refreshes an open screen when another client removes an archived agent record", async () => {
  harness.state.items = [
    {
      agentId: "archived-agent",
      provider: "codex",
      title: "Archived elsewhere",
      cwd: "C:\\workspace",
      archivedAt: "2026-11-05T00:00:00.000Z",
    },
  ];
  const renderer = await renderScreen({ compact: true, platform: "ios" });

  expect(harness.state.listCalls).toBe(1);
  expect(renderer.root.findAllByProps({ testID: "archived-session-archived-agent" })).toHaveLength(1);

  harness.state.items = [];
  await act(async () => {
    harness.state.emitUpdate?.(removeMessage("archived-agent"));
  });
  await settleDebounce();

  expect(harness.state.listCalls).toBeGreaterThanOrEqual(2);
  expect(renderer.root.findAllByProps({ testID: "archived-session-archived-agent" })).toHaveLength(0);
  await act(async () => renderer.unmount());
});

test("routine streaming updates of ACTIVE sessions never reload the archived list", async () => {
  const renderer = await renderScreen();
  expect(harness.state.listCalls).toBe(1);

  await act(async () => {
    for (let index = 0; index < 20; index += 1) {
      harness.state.emitUpdate?.(upsertMessage("running-agent", null));
    }
  });
  await settleDebounce();
  expect(harness.state.listCalls).toBe(1);

  await act(async () => {
    harness.state.emitUpdate?.(upsertMessage("running-agent", "2026-11-07T00:00:00.000Z"));
    harness.state.emitUpdate?.(upsertMessage("running-agent", "2026-11-07T00:00:00.000Z"));
  });
  await settleDebounce();
  expect(harness.state.listCalls).toBe(2);

  await act(async () => {
    harness.state.emitUpdate?.(upsertMessage("running-agent", "2026-11-07T00:00:00.000Z"));
  });
  await settleDebounce();
  expect(harness.state.listCalls).toBe(2);

  await act(async () => {
    harness.state.emitUpdate?.(undefined);
    harness.state.emitUpdate?.({ type: "status", payload: {} });
  });
  await settleDebounce();
  expect(harness.state.listCalls).toBe(2);
  await act(async () => renderer.unmount());
});

test("the live subscription observes archived AND background sessions (FULL_AGENT_FILTER alignment)", async () => {
  const renderer = await renderScreen();
  expect(harness.state.listOptions?.filter).toEqual({
    includeArchived: true,
    includeBackground: true,
    includeInternal: false,
  });
  await act(async () => renderer.unmount());
});

test("shows the consistency audit section and loads four category counts via op.start", async () => {
  const renderer = await renderScreen();
  expect(renderer.root.findByProps({ testID: "audit-empty" })).toBeTruthy();

  await pressButton(renderer, "运行一致性体检");
  expect(startCallsOfKind("audit")).toHaveLength(1);
  expect(harness.opStart).toHaveBeenCalledWith({ kind: "audit" });

  expect(renderer.root.findByProps({ testID: "audit-count-orphanWorkspaceAgents" }).props.label).toContain("(2)");
  expect(renderer.root.findByProps({ testID: "audit-count-crossHostOrphanChildren" }).props.label).toContain("(1)");
  expect(renderer.root.findByProps({ testID: "audit-count-ephemeralOrphans" }).props.label).toContain("(3)");
  expect(renderer.root.findByProps({ testID: "audit-count-uncleanedNativeResiduals" }).props.label).toContain("(1)");
  expect(renderer.root.findAllByProps({ testID: "audit-count-unsyncedNativeArchives" })).toHaveLength(0);
  expect(harness.toastShow).toHaveBeenCalledWith("体检完成", { variant: "success" });
  await act(async () => renderer.unmount());
});

test("cross-host orphan repair is reversible: the wrench executes without hard confirmation", async () => {
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");
  await pressTestID(renderer, "audit-repair-crossHostOrphanChildren");
  expect(harness.opStart).toHaveBeenCalledWith({
    kind: "repair",
    categories: ["crossHostOrphanChildren"],
    dryRun: false,
  });
  expect(renderer.root.findAllByProps({ testID: "hard-delete-confirm" })).toHaveLength(0);
  // The executed repair auto-refreshes the audit through another op.start.
  expect(startCallsOfKind("audit").length).toBeGreaterThanOrEqual(2);
  await act(async () => renderer.unmount());
});

test("dry-run previews planned actions without repair; repair re-audits", async () => {
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");

  await pressTestID(renderer, "audit-dryrun-orphanWorkspaceAgents");
  expect(harness.opStart).toHaveBeenCalledWith({
    kind: "repair",
    categories: ["orphanWorkspaceAgents"],
    dryRun: true,
  });
  expect(renderer.root.findByProps({ testID: "repair-result-0" }).props.label).toContain("计划");

  await pressTestID(renderer, "audit-repair-orphanWorkspaceAgents");
  expect(harness.opStart).toHaveBeenCalledWith({
    kind: "repair",
    categories: ["orphanWorkspaceAgents"],
    dryRun: false,
  });
  expect(startCallsOfKind("audit").length).toBeGreaterThanOrEqual(2);
  await act(async () => renderer.unmount());
});

test("shows audit warnings prominently when reads or scans failed (G3)", async () => {
  harness.state.auditWarnings = [
    "Paseo agent list failed: daemon offline; audit results may be incomplete",
    'provider "antigravity" ephemeral scan failed: db locked',
  ];
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");
  expect(renderer.root.findByProps({ testID: "audit-warnings" }).props.label).toContain("2");
  expect(renderer.root.findByProps({ testID: "audit-warning-0" }).props.error).toContain("Paseo agent list failed");
  expect(renderer.root.findByProps({ testID: "audit-warning-1" }).props.error).toContain("db locked");
  await act(async () => renderer.unmount());
});

test("hard-delete repair previews first, then deletes only after explicit confirmation (P4)", async () => {
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");

  await pressTestID(renderer, "audit-repair-ephemeralOrphans");
  expect(harness.opStart).toHaveBeenCalledWith({
    kind: "repair",
    categories: ["ephemeralOrphans"],
    dryRun: true,
  });
  expect(startCallsOfKind("repair").some((input) => input.kind === "repair" && input.dryRun === false)).toBe(false);

  const confirm = renderer.root.findByProps({ testID: "hard-delete-confirm" });
  expect(confirm.props.hint).toContain("2");
  expect(confirm.props.hint).toContain("shell-1");
  expect(confirm.props.hint).toContain("audit-log.jsonl");

  await act(async () => {
    confirm.props.onPress();
  });
  // ONE op.start carries ALL confirmed targets (no 25-id batching).
  const executions = startCallsOfKind("repair").filter(
    (input) => input.kind === "repair" && input.dryRun === false,
  );
  expect(executions).toHaveLength(1);
  expect(executions[0]).toMatchObject({
    kind: "repair",
    categories: ["ephemeralOrphans"],
    dryRun: false,
    confirmTargetIds: ["shell-1", "shell-2"],
  });
  expect(startCallsOfKind("audit").length).toBeGreaterThanOrEqual(2);
  expect(renderer.root.findAllByProps({ testID: "hard-delete-confirm" })).toHaveLength(0);
  await act(async () => renderer.unmount());
});

test("cancelling the hard-delete confirmation never submits dryRun: false", async () => {
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");
  await pressTestID(renderer, "audit-repair-ephemeralOrphans");
  await pressTestID(renderer, "hard-delete-cancel");
  expect(renderer.root.findAllByProps({ testID: "hard-delete-confirm" })).toHaveLength(0);
  expect(startCallsOfKind("repair").some((input) => input.kind === "repair" && input.dryRun === false)).toBe(false);
  await act(async () => renderer.unmount());
});

test("renders the consistency audit section above the sessions section", async () => {
  const renderer = await renderScreen();
  const content = renderer.root.findByProps({ testID: "archived-session-content" });
  const nodes = content.findAll(() => true);
  const hostIndex = nodes.findIndex((node) => node.props.testID === "archived-session-host");
  const auditIndex = nodes.findIndex((node) => node.props.title === "一致性体检");
  const sessionsIndex = nodes.findIndex((node) => node.props.title === "已归档会话");
  expect(hostIndex).toBeGreaterThanOrEqual(0);
  expect(auditIndex).toBeGreaterThan(hostIndex);
  expect(sessionsIndex).toBeGreaterThan(auditIndex);
  await act(async () => renderer.unmount());
});

test("summarizes repair results and collapses non-failed details behind a toggle", async () => {
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");

  const mixedResults: RepairResult[] = [
    ...Array.from({ length: 8 }, (_, index) => ({
      category: "orphanWorkspaceAgents" as const,
      targetId: `planned-${index}`,
      action: "归档所属工作区已归档或缺失的会话",
      status: "planned" as const,
      error: null,
    })),
    ...Array.from({ length: 2 }, (_, index) => ({
      category: "orphanWorkspaceAgents" as const,
      targetId: `failed-${index}`,
      action: "归档所属工作区已归档或缺失的会话",
      status: "failed" as const,
      error: `boom-${index}`,
    })),
  ];
  harness.opStart.mockImplementationOnce(async () => ({
    operation: {
      ...harness.makeSnapshot({ kind: "repair", categories: ["orphanWorkspaceAgents"], dryRun: true }),
      repairReport: { dryRun: true, results: mixedResults },
    },
  }));
  await pressTestID(renderer, "audit-dryrun-orphanWorkspaceAgents");

  const detailRows = () =>
    renderer.root.findAll(
      (node) => typeof node.props.testID === "string" && /^repair-result-\d+$/.test(node.props.testID),
    );

  const summary = renderer.root.findByProps({ testID: "repair-results-summary" });
  expect(summary.props.label).toBe("执行结果（共 10 项）");
  expect(summary.props.hint).toBe("已修复 0 · 计划 8 · 跳过 0 · 失败 2");
  expect(detailRows()).toHaveLength(7);
  expect(renderer.root.findByProps({ testID: "repair-result-0" }).props.label).toContain("failed-0");
  expect(renderer.root.findByProps({ testID: "repair-result-6" }).props.label).toContain("planned-4");
  expect(renderer.root.findAllByProps({ testID: "repair-result-7" })).toHaveLength(0);

  const toggle = renderer.root.findByProps({ testID: "repair-results-toggle" });
  expect(toggle.props.label).toContain("3");
  expect(toggle.props.actionLabel).toBe("展开全部");

  await pressTestID(renderer, "repair-results-toggle");
  expect(detailRows()).toHaveLength(10);
  expect(renderer.root.findByProps({ testID: "repair-results-toggle" }).props.actionLabel).toBe("收起明细");

  await pressTestID(renderer, "repair-results-toggle");
  expect(detailRows()).toHaveLength(7);

  await pressTestID(renderer, "repair-results-toggle");
  expect(detailRows()).toHaveLength(10);
  harness.opStart.mockImplementationOnce(async () => ({
    operation: {
      ...harness.makeSnapshot({ kind: "repair", categories: ["orphanWorkspaceAgents"], dryRun: true }),
      repairReport: { dryRun: true, results: mixedResults },
    },
  }));
  await pressTestID(renderer, "audit-dryrun-orphanWorkspaceAgents");
  expect(detailRows()).toHaveLength(7);

  await pressTestID(renderer, "repair-results-clear");
  expect(renderer.root.findAllByProps({ testID: "repair-results-summary" })).toHaveLength(0);
  expect(detailRows()).toHaveLength(0);
  await act(async () => renderer.unmount());
});

test("auto re-audit after a real repair keeps the summary; a manual audit clears it", async () => {
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");

  await pressTestID(renderer, "audit-repair-orphanWorkspaceAgents");
  expect(startCallsOfKind("audit").length).toBeGreaterThanOrEqual(2);
  expect(renderer.root.findByProps({ testID: "repair-results-summary" }).props.label).toContain("共 1 项");
  expect(renderer.root.findByProps({ testID: "repair-result-0" }).props.label).toContain("已修复");

  await pressButton(renderer, "运行一致性体检");
  expect(renderer.root.findAllByProps({ testID: "repair-results-summary" })).toHaveLength(0);

  await pressButton(renderer, "运行一致性体检");
  await pressTestID(renderer, "audit-repair-ephemeralOrphans");
  await pressTestID(renderer, "hard-delete-confirm");
  expect(renderer.root.findByProps({ testID: "repair-results-summary" }).props.label).toContain("共 2 项");
  expect(renderer.root.findByProps({ testID: "repair-result-0" }).props.label).toContain("已修复");
  await act(async () => renderer.unmount());
});

function makeItems(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    agentId: `agent-${index}`,
    provider: "codex",
    title: `Title ${index}`,
    cwd: "C:\\workspace",
    archivedAt: "2026-11-05T00:00:00.000Z",
  }));
}

const archivedSession = {
  agentId: "archived-agent",
  provider: "codex",
  title: "Archived elsewhere",
  cwd: "C:\\workspace",
  archivedAt: "2026-11-05T00:00:00.000Z",
};

test("a selection larger than the legacy batch cap is submitted as ONE cleanup operation", async () => {
  const total = MAX_BATCH_SIZE + 5; // 205: far beyond the old 25-id client batch
  harness.state.items = makeItems(total);
  const renderer = await renderScreen();

  await pressButton(renderer, "全选已归档会话");
  await pressButton(renderer, "永久删除已选会话");
  const confirm = renderer.root.findByProps({ label: "确认批量删除" });
  await act(async () => {
    confirm.props.onPress();
  });

  const cleanupStarts = startCallsOfKind("cleanup");
  expect(cleanupStarts).toHaveLength(1);
  expect(cleanupStarts[0]!.kind === "cleanup" && cleanupStarts[0]!.agentIds).toEqual(
    harness.state.items.map((item) => item.agentId),
  );
  expect(harness.toastError).not.toHaveBeenCalled();
  expect(harness.toastShow).toHaveBeenCalledWith("已删除已归档会话", { variant: "success" });
  await act(async () => renderer.unmount());
});

test("119 brain_orphan targets are confirmed in ONE op.start (no 25-id splitting)", async () => {
  const total = 119;
  harness.state.hardTargets = Array.from({ length: total }, (_, index) => `brain-${index}`);
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");
  await pressTestID(renderer, "audit-repair-ephemeralOrphans");
  await pressTestID(renderer, "hard-delete-confirm");

  const executions = startCallsOfKind("repair").filter(
    (input) => input.kind === "repair" && input.dryRun === false,
  );
  expect(executions).toHaveLength(1);
  const confirmed = executions[0]!.kind === "repair" ? executions[0]!.confirmTargetIds : undefined;
  expect(confirmed).toHaveLength(total);
  expect(confirmed).toEqual(harness.state.hardTargets);
  expect(total).toBeLessThanOrEqual(MAX_OPERATION_TARGETS);
  const summary = renderer.root.findByProps({ testID: "repair-results-summary" });
  expect(summary.props.label).toBe(`执行结果（共 ${total} 项）`);
  expect(summary.props.hint).toBe(`已修复 ${total} · 计划 0 · 跳过 0 · 失败 0`);
  expect(harness.toastShow).toHaveBeenCalledWith("修复完成", { variant: "success" });
  await act(async () => renderer.unmount());
});

test("L7: not_found is an idempotent success, not a deletion failure", async () => {
  harness.state.items = [archivedSession];
  harness.opStart.mockImplementationOnce(async () => ({
    operation: {
      ...harness.makeSnapshot({ kind: "cleanup", agentIds: ["archived-agent"] }),
      cleanupResults: [
        {
          agentId: "archived-agent",
          status: "not_found" as const,
          providerDeleted: false,
          paseoDeleted: false,
          error: null,
          provider: null,
          nativeSessionId: null,
        },
      ],
    },
  }));
  const renderer = await renderScreen();
  await pressButton(renderer, "永久删除 Archived elsewhere");
  const confirm = renderer.root.findByProps({ label: "确认永久删除" });
  await act(async () => {
    confirm.props.onPress();
  });
  expect(harness.toastError).not.toHaveBeenCalled();
  expect(harness.toastShow).toHaveBeenCalledWith("已删除已归档会话（1 项此前已被清理）", { variant: "success" });
  await act(async () => renderer.unmount());
});

test("L7: a real deletion failure still surfaces as an error toast", async () => {
  harness.state.items = [archivedSession];
  harness.opStart.mockImplementationOnce(async () => ({
    operation: {
      ...harness.makeSnapshot({ kind: "cleanup", agentIds: ["archived-agent"] }),
      cleanupResults: [
        {
          agentId: "archived-agent",
          status: "paseo_failed" as const,
          providerDeleted: true,
          paseoDeleted: false,
          error: "daemon denied",
          provider: "codex",
          nativeSessionId: "native-1",
        },
      ],
    },
  }));
  const renderer = await renderScreen();
  await pressButton(renderer, "永久删除 Archived elsewhere");
  const confirm = renderer.root.findByProps({ label: "确认永久删除" });
  await act(async () => {
    confirm.props.onPress();
  });
  expect(harness.toastError).toHaveBeenCalledWith("daemon denied");
  await act(async () => renderer.unmount());
});

test("cleanup progress renders from serial op.status polling (processed/total + counters)", async () => {
  vi.useFakeTimers();
  harness.state.items = makeItems(60);
  const ids = harness.state.items.map((item) => item.agentId);
  const running = seedRunning("cleanup", { progress: { phase: "running", processed: 0, total: 60, succeeded: 0, skipped: 0, failed: 0, detail: null } });
  harness.opStart.mockImplementationOnce(async () => ({ operation: running }));
  const renderer = await renderScreen();

  await pressButton(renderer, "全选已归档会话");
  await pressButton(renderer, "永久删除已选会话");
  const confirm = renderer.root.findByProps({ label: "确认批量删除" });
  await act(async () => {
    confirm.props.onPress();
  });

  expect(harness.opStart).toHaveBeenCalledTimes(1);
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.label).toBe("正在清理 0 / 60…");

  // First poll: 25 processed server-side.
  running.progress = { phase: "running", processed: 25, total: 60, succeeded: 25, skipped: 0, failed: 0, detail: "已处理 25 / 60 项" };
  await advancePoll();
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.label).toBe("正在清理 25 / 60…");
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.hint).toContain("成功 25");

  // Terminal poll: completed with all results.
  running.status = "completed";
  running.finishedAt = "2026-12-17T00:01:00.000Z";
  running.cleanupResults = ids.map(deletedResult);
  running.progress = { phase: "finalizing", processed: 60, total: 60, succeeded: 60, skipped: 0, failed: 0, detail: null };
  await advancePoll();
  expect(renderer.root.findAllByProps({ testID: "batch-progress" })).toHaveLength(0);
  expect(harness.toastShow).toHaveBeenCalledWith("已删除已归档会话", { variant: "success" });
  await act(async () => renderer.unmount());
});

test("the cleanup cancel button requests op.cancel and shows the cancelRequested state", async () => {
  vi.useFakeTimers();
  harness.state.items = makeItems(4);
  const ids = harness.state.items.map((item) => item.agentId);
  const running = seedRunning("cleanup", { progress: { phase: "running", processed: 1, total: 4, succeeded: 1, skipped: 0, failed: 0, detail: null } });
  harness.opStart.mockImplementationOnce(async () => ({ operation: running }));
  const renderer = await renderScreen();

  await pressButton(renderer, "全选已归档会话");
  await pressButton(renderer, "永久删除已选会话");
  const confirm = renderer.root.findByProps({ label: "确认批量删除" });
  await act(async () => {
    confirm.props.onPress();
  });

  const cancel = renderer.root.findByProps({ testID: "cleanup-operation-cancel" });
  expect(cancel.props.disabled).toBe(false);
  await act(async () => {
    cancel.props.onPress();
  });
  expect(harness.opCancel).toHaveBeenCalledWith({ operationId: running.id });
  const cancelling = renderer.root.findByProps({ testID: "cleanup-operation-cancel" });
  expect(cancelling.props.disabled).toBe(true);
  expect(cancelling.props.label).toBe("正在取消…");

  // The server closes the task as cancelled with the partial results.
  running.status = "cancelled";
  running.finishedAt = "2026-12-17T00:01:00.000Z";
  running.cleanupResults = [deletedResult(ids[0]!)];
  await advancePoll();
  expect(harness.toastShow).toHaveBeenCalledWith(
    "清理已取消，已处理 1 项，剩余 3 项可继续清理",
    { variant: "info" },
  );
  const banner = renderer.root.findByProps({ testID: "cleanup-remaining" });
  expect(banner.props.label).toContain("3");
  // Continue re-submits the remainder as ONE new operation.
  await act(async () => {
    banner.props.onPress();
  });
  const cleanupStarts = startCallsOfKind("cleanup");
  expect(cleanupStarts).toHaveLength(2);
  expect(cleanupStarts[1]!.kind === "cleanup" && cleanupStarts[1]!.agentIds).toEqual(ids.slice(1));
  await act(async () => renderer.unmount());
});

test("the audit/repair progress row and cancel button render while a repair task runs", async () => {
  vi.useFakeTimers();
  harness.state.hardTargets = Array.from({ length: 119 }, (_, index) => `brain-${index}`);
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");
  await pressTestID(renderer, "audit-repair-ephemeralOrphans");

  // Only the EXECUTION start is overridden with a long-running task; the
  // audit and the dry-run preview above use the default completed answers.
  let running!: OperationSnapshot;
  harness.opStart.mockImplementationOnce(async (input) => {
    running = seedRunning("repair", {
      categories: input.kind === "repair" ? input.categories : ["ephemeralOrphans"],
      dryRun: false,
      progress: { phase: "running", processed: 10, total: 119, succeeded: 10, skipped: 0, failed: 0, detail: "已处理 10 / 119 项" },
    });
    return { operation: running };
  });
  await pressTestID(renderer, "hard-delete-confirm");

  const progress = renderer.root.findByProps({ testID: "audit-operation-progress" });
  expect(progress.props.label).toBe("正在处理 10 / 119…");
  const cancel = renderer.root.findByProps({ testID: "audit-operation-cancel" });
  expect(cancel.props.disabled).toBe(false);
  await act(async () => {
    cancel.props.onPress();
  });
  expect(harness.opCancel).toHaveBeenCalledWith({ operationId: running.id });
  expect(renderer.root.findByProps({ testID: "audit-operation-cancel" }).props.label).toBe("正在取消…");

  running.status = "cancelled";
  running.repairReport = { dryRun: false, results: [] };
  await advancePoll();
  expect(renderer.root.findAllByProps({ testID: "audit-operation-progress" })).toHaveLength(0);
  expect(harness.toastShow).toHaveBeenCalledWith("修复已取消，已执行 0 项", { variant: "info" });
  await act(async () => renderer.unmount());
});

test("re-entering the page adopts a still-running task and keeps polling it", async () => {
  vi.useFakeTimers();
  harness.state.items = makeItems(3);
  const running = seedRunning("cleanup", { agentIds: harness.state.items.map((item) => item.agentId), progress: { phase: "running", processed: 1, total: 3, succeeded: 1, skipped: 0, failed: 0, detail: null } });
  // No op.start in this session: the mount probe alone must adopt the task.
  const renderer = await renderScreen();
  expect(harness.opStart).not.toHaveBeenCalled();
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.label).toBe("正在清理 1 / 3…");
  expect(renderer.root.findByProps({ testID: "cleanup-operation-cancel" })).toBeTruthy();

  running.progress = { phase: "running", processed: 2, total: 3, succeeded: 2, skipped: 0, failed: 0, detail: null };
  await advancePoll();
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.label).toBe("正在清理 2 / 3…");

  running.status = "completed";
  running.cleanupResults = harness.state.items.map((item) => deletedResult(item.agentId));
  await advancePoll();
  expect(renderer.root.findAllByProps({ testID: "batch-progress" })).toHaveLength(0);
  expect(harness.toastShow).toHaveBeenCalledWith("已删除已归档会话", { variant: "success" });
  await act(async () => renderer.unmount());
});

test("adopted running cleanup cancel keeps the remainder continuable (agentIds adoption)", async () => {
  vi.useFakeTimers();
  harness.state.items = makeItems(4);
  const ids = harness.state.items.map((item) => item.agentId);
  // The task was started by ANOTHER session: this screen only adopts it through
  // the mount probe. The snapshot carries the submitted agentIds (server contract).
  const running = seedRunning("cleanup", {
    agentIds: ids,
    progress: { phase: "running", processed: 1, total: 4, succeeded: 1, skipped: 0, failed: 0, detail: null },
  });
  const renderer = await renderScreen();
  expect(harness.opStart).not.toHaveBeenCalled();
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.label).toBe("正在清理 1 / 4…");

  const cancel = renderer.root.findByProps({ testID: "cleanup-operation-cancel" });
  await act(async () => {
    cancel.props.onPress();
  });
  expect(harness.opCancel).toHaveBeenCalledWith({ operationId: running.id });

  // The server closes the adopted task as cancelled with the partial results.
  running.status = "cancelled";
  running.finishedAt = "2026-12-17T00:01:00.000Z";
  running.cleanupResults = [deletedResult(ids[0]!)];
  await advancePoll();
  expect(harness.toastShow).toHaveBeenCalledWith(
    "清理已取消，已处理 1 项，剩余 3 项可继续清理",
    { variant: "info" },
  );
  const banner = renderer.root.findByProps({ testID: "cleanup-remaining" });
  expect(banner.props.label).toContain("3");
  // Continue re-submits exactly the unprocessed remainder as ONE new operation.
  await act(async () => {
    banner.props.onPress();
  });
  const cleanupStarts = startCallsOfKind("cleanup");
  expect(cleanupStarts).toHaveLength(1);
  expect(cleanupStarts[0]!.kind === "cleanup" && cleanupStarts[0]!.agentIds).toEqual(ids.slice(1));
  await act(async () => renderer.unmount());
});

test("polling tolerates transient errors but stops after 3 consecutive failures", async () => {
  vi.useFakeTimers();
  harness.state.items = makeItems(2);
  const running = seedRunning("cleanup", { progress: { phase: "running", processed: 0, total: 2, succeeded: 0, skipped: 0, failed: 0, detail: null } });
  harness.opStart.mockImplementationOnce(async () => ({ operation: running }));
  const renderer = await renderScreen();
  await pressButton(renderer, "全选已归档会话");
  await pressButton(renderer, "永久删除已选会话");
  const confirm = renderer.root.findByProps({ label: "确认批量删除" });
  await act(async () => {
    confirm.props.onPress();
  });

  // One transient failure is tolerated: the next poll still runs.
  harness.opStatus.mockRejectedValueOnce(new Error("relay jitter"));
  await advancePoll();
  expect(harness.toastError).not.toHaveBeenCalled();
  expect(renderer.root.findByProps({ testID: "batch-progress" })).toBeTruthy();

  // Three consecutive failures stop the loop with an error toast.
  harness.opStatus.mockRejectedValue(new Error("relay down"));
  await advancePoll();
  await advancePoll();
  await advancePoll();
  expect(harness.toastError).toHaveBeenCalledWith(expect.stringContaining("连续失败"));
  const callsAfterStop = harness.opStatus.mock.calls.length;
  await advancePoll();
  await advancePoll();
  expect(harness.opStatus.mock.calls.length).toBe(callsAfterStop);
  await act(async () => renderer.unmount());
});

test("unmount clears the polling timer (no status calls or setState after unmount)", async () => {
  vi.useFakeTimers();
  harness.state.items = makeItems(2);
  const running = seedRunning("cleanup", { progress: { phase: "running", processed: 0, total: 2, succeeded: 0, skipped: 0, failed: 0, detail: null } });
  harness.opStart.mockImplementationOnce(async () => ({ operation: running }));
  const renderer = await renderScreen();
  await pressButton(renderer, "全选已归档会话");
  await pressButton(renderer, "永久删除已选会话");
  const confirm = renderer.root.findByProps({ label: "确认批量删除" });
  await act(async () => {
    confirm.props.onPress();
  });
  const callsBeforeUnmount = harness.opStatus.mock.calls.length;
  await act(async () => renderer.unmount());
  await act(async () => {
    await vi.advanceTimersByTimeAsync(2000);
  });
  expect(harness.opStatus.mock.calls.length).toBe(callsBeforeUnmount);
});

test("a failed hard-delete execution keeps partial results visible and re-audits", async () => {
  harness.state.hardTargets = Array.from({ length: 60 }, (_, index) => `shell-${index}`);
  const partial = harness.state.hardTargets.slice(0, 25).map((targetId) => ({
    category: "ephemeralOrphans" as const,
    targetId,
    action: "delete",
    status: "repaired" as const,
    error: null,
  }));
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");
  await pressTestID(renderer, "audit-repair-ephemeralOrphans");
  // Only the execution is overridden: the task closes as cancelled with the
  // 25 already-applied targets preserved (the server keeps partial results).
  harness.opStart.mockImplementationOnce(async () => ({
    operation: {
      ...harness.makeSnapshot({
        kind: "repair",
        categories: ["ephemeralOrphans"],
        dryRun: false,
        confirmTargetIds: harness.state.hardTargets,
      }),
      status: "cancelled",
      repairReport: { dryRun: false, results: partial },
    },
  }));
  await pressTestID(renderer, "hard-delete-confirm");

  expect(harness.toastShow).toHaveBeenCalledWith("修复已取消，已执行 25 项", { variant: "info" });
  const summary = renderer.root.findByProps({ testID: "repair-results-summary" });
  expect(summary.props.label).toBe("执行结果（共 25 项）");
  expect(summary.props.hint).toBe("已修复 25 · 计划 0 · 跳过 0 · 失败 0");
  expect(renderer.root.findAllByProps({ testID: "hard-delete-confirm" })).toHaveLength(0);
  expect(startCallsOfKind("audit").length).toBeGreaterThanOrEqual(2);
  await act(async () => renderer.unmount());
});

// ---------------------------------------------------------------------------
// Fix-ASC-Polish §3/§4/§5: toast coverage, wrench preview UX, failed-start ref reset
// ---------------------------------------------------------------------------

test("Fix-ASC-Polish §3: 修复完成后的自动重扫静默，不覆盖修复完成 toast", async () => {
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");
  harness.toastShow.mockClear();
  await pressTestID(renderer, "audit-repair-orphanWorkspaceAgents");
  expect(harness.toastShow).toHaveBeenCalledWith("修复完成", { variant: "success" });
  expect(harness.toastShow).not.toHaveBeenCalledWith("体检完成", expect.anything());
  await act(async () => renderer.unmount());
});

test("Fix-ASC-Polish §3: 修复取消后的自动重扫静默，不覆盖修复已取消 toast", async () => {
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");
  harness.toastShow.mockClear();
  harness.opStart.mockImplementationOnce(async () => ({
    operation: {
      ...harness.makeSnapshot({ kind: "repair", categories: ["orphanWorkspaceAgents"], dryRun: false }),
      status: "cancelled",
      repairReport: {
        dryRun: false,
        results: [{ category: "orphanWorkspaceAgents", targetId: "orphan-1", action: "归档", status: "repaired", error: null }],
      },
    },
  }));
  await pressTestID(renderer, "audit-repair-orphanWorkspaceAgents");
  expect(harness.toastShow).toHaveBeenCalledWith("修复已取消，已执行 1 项", { variant: "info" });
  expect(harness.toastShow).not.toHaveBeenCalledWith("体检完成", expect.anything());
  await act(async () => renderer.unmount());
});

test("Fix-ASC-Polish §3: 修复失败后的自动重扫静默，不覆盖失败 toast", async () => {
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");
  harness.toastShow.mockClear();
  harness.toastError.mockClear();
  harness.opStart.mockImplementationOnce(async () => ({
    operation: {
      ...harness.makeSnapshot({ kind: "repair", categories: ["orphanWorkspaceAgents"], dryRun: false }),
      status: "failed",
      error: "boom",
    },
  }));
  await pressTestID(renderer, "audit-repair-orphanWorkspaceAgents");
  expect(harness.toastError).toHaveBeenCalledWith("boom");
  expect(harness.toastShow).not.toHaveBeenCalledWith("体检完成", expect.anything());
  await act(async () => renderer.unmount());
});

test("Fix-ASC-Polish §4: 扳手 0 目标只弹一条没有需要清理的项目，不弹干跑预览", async () => {
  harness.state.hardTargets = [];
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");
  harness.toastShow.mockClear();
  await pressTestID(renderer, "audit-repair-ephemeralOrphans");
  expect(harness.toastShow).toHaveBeenCalledWith("没有需要清理的项目", { variant: "success" });
  expect(harness.toastShow).not.toHaveBeenCalledWith(expect.stringContaining("干跑预览"), expect.anything());
  expect(renderer.root.findAllByProps({ testID: "hard-delete-confirm" })).toHaveLength(0);
  await act(async () => renderer.unmount());
});

test("Fix-ASC-Polish §4: 扳手 >0 目标直接开确认卡，不弹多余干跑预览 toast", async () => {
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");
  harness.toastShow.mockClear();
  await pressTestID(renderer, "audit-repair-ephemeralOrphans");
  expect(renderer.root.findAllByProps({ testID: "hard-delete-confirm" })).toHaveLength(1);
  expect(harness.toastShow).not.toHaveBeenCalledWith(expect.stringContaining("干跑预览"), expect.anything());
  expect(harness.toastShow).not.toHaveBeenCalledWith("修复完成", expect.anything());
  await act(async () => renderer.unmount());
});

test("Fix-ASC-Polish §5: startOperation 失败后不污染后续纯干跑预览", async () => {
  const renderer = await renderScreen();
  await pressButton(renderer, "运行一致性体检");
  // The wrench preview start fails: hardConfirmPending must be reset.
  harness.opStart.mockImplementationOnce(async () => {
    throw new Error("start boom");
  });
  await pressTestID(renderer, "audit-repair-ephemeralOrphans");
  expect(harness.toastError).toHaveBeenCalledWith("start boom");
  expect(renderer.root.findAllByProps({ testID: "hard-delete-confirm" })).toHaveLength(0);
  harness.toastShow.mockClear();
  // A subsequent pure eye-icon dry-run preview toasts normally (no stale wrench).
  await pressTestID(renderer, "audit-dryrun-ephemeralOrphans");
  expect(harness.toastShow).toHaveBeenCalledWith("干跑预览：2 项计划动作", { variant: "success" });
  expect(renderer.root.findAllByProps({ testID: "hard-delete-confirm" })).toHaveLength(0);
  await act(async () => renderer.unmount());
});

test("G1-14: unmount before the agent-list RPC resolves releases the late subscription (no leak)", async () => {
  let resolveList!: (value: { entries: unknown[]; subscription: typeof harness.subscription }) => void;
  const listPromise = new Promise<{ entries: unknown[]; subscription: typeof harness.subscription }>((resolve) => {
    resolveList = resolve;
  });
  const originalList = harness.paseo.agents.list;
  harness.paseo.agents.list = (() => listPromise) as typeof originalList;
  const releaseSpy = vi.spyOn(harness.subscription, "release");
  try {
    const renderer = await renderScreen();
    expect(releaseSpy).not.toHaveBeenCalled();
    // Unmount while the list RPC is still in flight, then let it resolve with a subscription.
    await act(async () => renderer.unmount());
    await act(async () => {
      resolveList({ entries: [], subscription: harness.subscription });
    });
    expect(releaseSpy).toHaveBeenCalledTimes(1);
  } finally {
    harness.paseo.agents.list = originalList;
    releaseSpy.mockRestore();
  }
});

test("G1-ASC-06: unmount while list() is in flight suppresses late error toast", async () => {
  let rejectList!: (error: Error) => void;
  harness.state.listOverride = () =>
    new Promise((_, reject) => {
      rejectList = reject;
    });
  try {
    const renderer = await renderScreen();
    await act(async () => renderer.unmount());
    await act(async () => {
      rejectList(new Error("late unmount error"));
    });
    expect(harness.toastError).not.toHaveBeenCalled();
  } finally {
    harness.state.listOverride = null;
  }
});

test("ASC-Z2-03 (218-A): rerender with a new host.id clears the old running operation when the new host probe returns null", async () => {
  vi.useFakeTimers();
  harness.state.items = makeItems(3);
  const ids = harness.state.items.map((item) => item.agentId);
  seedRunning("cleanup", {
    agentIds: ids,
    progress: { phase: "running", processed: 1, total: 3, succeeded: 1, skipped: 0, failed: 0, detail: null },
  });
  const renderer = await renderScreen({ compact: false, platform: "web" }, { id: "host-a", label: "Host A" });
  // Old host: the adopted running cleanup locks the UI and shows its progress.
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.label).toBe("正在清理 1 / 3…");
  expect(renderer.root.findByProps({ accessibilityLabel: "全选已归档会话" }).props.disabled).toBe(true);

  // New host answers the mount probe with null (no operation on that host).
  harness.opStatus.mockImplementationOnce(async () => ({ operation: null }));
  await act(async () => {
    renderer.update(
      <ArchivedCleanupScreen
        theme={theme}
        host={{ id: "host-b", label: "Host B" }}
        layout={{ compact: false, platform: "web" } as never}
      />,
    );
  });
  // The ghost running snapshot, its progress row and the cancel affordance are all gone.
  expect(renderer.root.findAllByProps({ testID: "batch-progress" })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ testID: "cleanup-operation-cancel" })).toHaveLength(0);
  // Buttons are no longer permanently disabled by the previous host's running task.
  expect(renderer.root.findByProps({ accessibilityLabel: "全选已归档会话" }).props.disabled).toBe(false);
  expect(renderer.root.findAllByProps({ accessibilityLabel: "刷新已归档会话" })[0]?.props.disabled).toBe(false);
  // Let the previous host's poll interval elapse: it was cleared and must not resurrect anything.
  await advancePoll(2_000);
  expect(renderer.root.findAllByProps({ testID: "batch-progress" })).toHaveLength(0);
  await act(async () => renderer.unmount());
});

test("ASC-Z2-03 (218-A): rerender with a new host.id clears the old running operation when the new host probe returns a terminal snapshot", async () => {
  vi.useFakeTimers();
  harness.state.items = makeItems(2);
  const ids = harness.state.items.map((item) => item.agentId);
  const oldRunning = seedRunning("cleanup", {
    agentIds: ids,
    progress: { phase: "running", processed: 1, total: 2, succeeded: 1, skipped: 0, failed: 0, detail: null },
  });
  const renderer = await renderScreen({ compact: false, platform: "web" }, { id: "host-a", label: "Host A" });
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.label).toBe("正在清理 1 / 2…");
  const terminalOnNewHost: OperationSnapshot = {
    ...oldRunning,
    id: "op-host-b-terminal",
    status: "completed",
    finishedAt: "2026-12-24T00:01:00.000Z",
    cleanupResults: ids.map(deletedResult),
    progress: { phase: "finalizing", processed: 2, total: 2, succeeded: 2, skipped: 0, failed: 0, detail: null },
  };
  harness.opStatus.mockImplementationOnce(async () => ({ operation: structuredClone(terminalOnNewHost) }));
  await act(async () => {
    renderer.update(
      <ArchivedCleanupScreen
        theme={theme}
        host={{ id: "host-b", label: "Host B" }}
        layout={{ compact: false, platform: "web" } as never}
      />,
    );
  });
  // A terminal probe is NOT adopted as this session's operation: old progress is cleared and
  // the new host's screen is idle/usable (no cleanup results/audit leaked from host A).
  expect(renderer.root.findAllByProps({ testID: "batch-progress" })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ testID: "cleanup-operation-cancel" })).toHaveLength(0);
  expect(renderer.root.findByProps({ accessibilityLabel: "全选已归档会话" }).props.disabled).toBe(false);
  expect(harness.toastShow).not.toHaveBeenCalled();
  await act(async () => renderer.unmount());
});
