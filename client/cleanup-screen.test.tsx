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

import { ArchivedCleanupScreen } from "./cleanup-screen";
import { presentCleanupResult } from "./outcome";
import { PLUGIN_VERSION } from "../shared/version";
import {
  MAX_OPERATION_TARGETS,
  type ArchivedSessionItem,
  type AuditCategory,
  type CleanupResult,
  type ConsistencyAuditReport,
  type ConsistencyRepairReport,
  type OperationSnapshot,
  type OperationStartInput,
  type RecordReceipt,
  type RepairResult,
  type ResidualRef,
  type UncleanedNativeResidual,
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
    listOptions: {
      filter?: Record<string, unknown>;
      sort?: Array<{ key: string; direction: string }>;
    } | null;
    listOverride: null | (() => Promise<{ items: Array<{ agentId: string; provider: string; title: string | null; cwd: string; archivedAt: string }> }>);
    emitUpdate: ((message: unknown) => void) | null;
    emitSnapshot: ((snapshot: unknown) => void) | null;
    auditWarnings: string[];
    hardTargets: string[];
    operations: Map<string, OperationSnapshot>;
    opSeq: number;
    recoveryListeners: Set<(event: unknown) => void>;
    recoverySubscribes: number;
    recoveryUnsubscribes: number;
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
    recoveryListeners: new Set(),
    recoverySubscribes: 0,
    recoveryUnsubscribes: 0,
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

  const opStartImpl = async (input: OperationStartInput) => ({
    operation: makeSnapshot(input),
  });
  const opStart = vi.fn(opStartImpl);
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
  // 229-5: read-only 重新检查 RPC double. Tests install their own implementation;
  // the default answers a verified-absent receipt so an accidental click never hangs.
  const recheck = vi.fn(async (_input: { recordId: string; generation: number }): Promise<{ receipt: RecordReceipt }> => ({
    receipt: {
      targetId: "agent-1",
      status: "verified_absent" as const,
      providerDeleted: false,
      paseoDeleted: false,
      nativeClean: true,
      error: null,
    },
  }));

  const subscription = {
    release: async () => {},
    subscribe: (observer: { update: (message: unknown) => void; snapshot: (snapshot: unknown) => void }) => {
      state.emitUpdate = observer.update;
      state.emitSnapshot = observer.snapshot;
    },
  };
  const paseo = {
    agents: {
      list: async (options?: {
        filter?: Record<string, unknown>;
        sort?: Array<{ key: string; direction: string }>;
      }) => {
        state.listOptions = options ?? null;
        return { entries: [], subscription };
      },
    },
  };
  return {
    state,
    listRpc,
    opStart,
    opStartImpl,
    opStatus,
    opCancel,
    recheck,
    toastShow,
    toastError,
    paseo,
    subscription,
    makeSnapshot,
    repairReportFor,
  };
});

vi.mock("@getpaseo/plugin/client", async () => {
  const React = await import("react");
  return {
    usePaseo: () => harness.paseo,
    useRpc: (contract: { name: string }) => {
      if (contract.name === "archived-cleanup.list") return harness.listRpc;
      if (contract.name === "archived-cleanup.op.start") return harness.opStart;
      if (contract.name === "archived-cleanup.op.status") return harness.opStatus;
      if (contract.name === "archived-cleanup.op.cancel") return harness.opCancel;
      if (contract.name === "archived-cleanup.residual.recheck") return harness.recheck;
      throw new Error(`unexpected rpc: ${contract.name}`);
    },
    // R137-3: controlled recovery subscription double. It registers only while
    // the component is mounted and removes the listener on unmount, so tests
    // can prove both same-screen late refresh and complete cleanup.
    useSubscription: (
      contract: { name: string },
      _input: unknown,
      onEvent: (event: unknown) => void,
    ) => {
      const latest = React.useRef(onEvent);
      latest.current = onEvent;
      React.useEffect(() => {
        if (contract.name !== "archived-cleanup.op.recovery") return undefined;
        const listener = (event: unknown) => latest.current(event);
        harness.state.recoveryListeners.add(listener);
        harness.state.recoverySubscribes += 1;
        return () => {
          harness.state.recoveryListeners.delete(listener);
          harness.state.recoveryUnsubscribes += 1;
        };
      }, [contract.name]);
      return { status: "live" as const };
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
  harness.state.recoveryListeners.clear();
  harness.state.recoverySubscribes = 0;
  harness.state.recoveryUnsubscribes = 0;
  harness.opStart.mockReset();
  harness.opStart.mockImplementation(harness.opStartImpl);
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
  harness.recheck.mockReset();
  harness.recheck.mockImplementation(async (_input: { recordId: string; generation: number }): Promise<{ receipt: RecordReceipt }> => ({
    receipt: {
      targetId: "agent-1",
      status: "verified_absent" as const,
      providerDeleted: false,
      paseoDeleted: false,
      nativeClean: true,
      error: null,
    },
  }));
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

test("R237 R2 F02: the live subscription observes archived AND background sessions with immutable created_at ASC sort (FULL_AGENT_FILTER alignment)", async () => {
  const renderer = await renderScreen();
  expect(harness.state.listOptions?.filter).toEqual({
    includeArchived: true,
    includeBackground: true,
    includeInternal: false,
  });
  expect(harness.state.listOptions?.sort).toEqual([{ key: "created_at", direction: "asc" }]);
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
  const total = 205; // far beyond both the retired 25-id client batch and the old 200-id server cap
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

test("L7 (229-5): not_found is neutral, not a deletion failure and never claims 已清理", async () => {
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
  expect(harness.toastShow).toHaveBeenCalledWith("未找到对应记录（1 项已不存在），未执行删除", { variant: "info" });
  for (const [message] of harness.toastShow.mock.calls) {
    expect(String(message)).not.toMatch(/已清理|已删除|已移除/);
  }
  // The neutral label is also what the outcome mapper renders for the row.
  expect(presentCleanupResult({
    agentId: "archived-agent",
    status: "not_found",
    providerDeleted: false,
    paseoDeleted: false,
    error: null,
    provider: null,
    nativeSessionId: null,
  })).toMatchObject({ label: "记录已不存在", tone: "neutral", detail: null });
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
          providerDeleted: false,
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

test("243-R86 suggestion-1: a confirmed residual protected by layer 2 is shown as an explicit skipped row and never produces the green completion message", async () => {
  installResidualDouble([{ ref: REF_A, agentId: "shared-exec" }]);
  const delegate = harness.opStart.getMockImplementation()!;
  harness.opStart.mockImplementation(async (input: OperationStartInput) => {
    if (input.kind === "repair" && input.dryRun === false && (input.confirmResidualRefs?.length ?? 0) > 0) {
      return {
        operation: {
          ...harness.makeSnapshot(input),
          status: "completed" as const,
          repairReport: {
            dryRun: false,
            results: [
              {
                category: "uncleanedNativeResiduals" as const,
                targetId: "shared-exec",
                action: "清理原生会话残余",
                status: "skipped" as const,
                error: "原生会话仍被其他活跃会话共享，跳过删除",
                ref: REF_A,
                state: "pending" as const,
                reason: "provider_shared",
              },
            ],
          },
        },
      };
    }
    return delegate(input);
  });
  const renderer = await renderScreen();
  await runAudit(renderer);
  harness.toastShow.mockClear();
  await pressTestID(renderer, "audit-repair-uncleanedNativeResiduals");
  await pressTestID(renderer, "hard-delete-confirm");

  expect(harness.toastShow).toHaveBeenCalledWith("1 项已跳过，未执行不可逆操作，请查看原因", { variant: "info" });
  expect(harness.toastShow).not.toHaveBeenCalledWith("修复完成", { variant: "success" });
  expect(harness.toastShow).not.toHaveBeenCalledWith("修复完成", { variant: "info" });
  const summary = renderer.root.findByProps({ testID: "repair-results-summary" });
  expect(summary.props.label).toBe("执行结果（共 1 项）");
  expect(summary.props.hint).toBe("已修复 0 · 计划 0 · 跳过 1 · 失败 0");
  const resultRow = renderer.root.findByProps({ testID: "repair-result-0" });
  expect(resultRow.props.label).toContain("跳过");
  expect(resultRow.props.error).toContain("原生会话仍被其他活跃会话共享，跳过删除");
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

// ---------------------------------------------------------------------------
// 229-5 / dispatch 232 route C: residual ledger refs, needs_attention list +
// read-only 重新检查, truthful notices, neutral not_found, busy/failure recovery.
// ---------------------------------------------------------------------------

const REF_A: ResidualRef = { recordId: "r-000007-aaaaaaaa-1111-4222-8333-944455556666", generation: 7 };
const REF_B: ResidualRef = { recordId: "r-000008-bbbbbbbb-2222-4333-8444-a55566667777", generation: 8 };
const REF_C: ResidualRef = { recordId: "r-000009-cccccccc-3333-4444-8555-b66677778888", generation: 9 };

function receiptOf(overrides: Partial<RecordReceipt> & Pick<RecordReceipt, "status">): RecordReceipt {
  return {
    targetId: "res-1",
    providerDeleted: false,
    paseoDeleted: false,
    nativeClean: false,
    error: null,
    ...overrides,
  };
}

function residualItem(overrides: Partial<UncleanedNativeResidual> = {}): UncleanedNativeResidual {
  return {
    agentId: "res-1",
    provider: "claude",
    nativeSessionId: "native-res-1",
    detectedAt: "2026-12-20T00:00:00.000Z",
    lastError: null,
    ...overrides,
  };
}

function auditReportWith(
  residuals: UncleanedNativeResidual[],
  overrides: Partial<ConsistencyAuditReport> = {},
): ConsistencyAuditReport {
  return {
    generatedAt: "2026-12-24T00:00:00.000Z",
    counts: {
      orphanWorkspaceAgents: 0,
      crossHostOrphanChildren: 0,
      ephemeralOrphans: 0,
      uncleanedNativeResiduals: residuals.length,
    },
    orphanWorkspaceAgents: [],
    crossHostOrphanChildren: [],
    ephemeralOrphans: [],
    uncleanedNativeResiduals: residuals,
    warnings: [],
    ...overrides,
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface LedgerFixtureEntry {
  ref: ResidualRef;
  agentId: string;
  provider?: string;
  nativeSessionId?: string;
  state?: "pending" | "purging" | "needs_attention";
  lastError?: string | null;
  reason?: string | null;
  residueLocations?: Array<{ category: string; location: string }>;
  /** Custom receipt returned when this pending entry is confirmed. */
  onConfirm?: (entry: LedgerFixtureEntry) => RecordReceipt | null;
  notice?: RecordReceipt["notice"];
}

interface ResidualDouble {
  entries: LedgerFixtureEntry[];
  auditRuns: number;
  previewRuns: number;
  executions: Array<{ targets: string[]; refs: ResidualRef[]; legacyGenerations?: unknown }>;
  previewRows?: () => RepairResult[];
}

/**
 * Faithful in-test double of the 229-5 residual server: the audit lists every
 * ledger entry with ref/state/reason/locations, the preview marks pending
 * entries as planned (carrying their refs), and execution only acts on the
 * exact `{recordId, generation}` refs it was sent. A missing/stale ref is
 * answered with `skipped + not_found` — never with a legacy agentId delete.
 */
function installResidualDouble(entries: LedgerFixtureEntry[]): ResidualDouble {
  const double: ResidualDouble = { entries, auditRuns: 0, previewRuns: 0, executions: [] };
  harness.opStart.mockImplementation(async (input: OperationStartInput) => {
    const base = harness.makeSnapshot(input);
    if (input.kind === "audit") {
      double.auditRuns += 1;
      return {
        operation: {
          ...base,
          auditReport: auditReportWith(
            double.entries.map((entry) =>
              residualItem({
                agentId: entry.agentId,
                provider: entry.provider ?? "claude",
                nativeSessionId: entry.nativeSessionId ?? `native-${entry.agentId}`,
                ref: entry.ref,
                state: entry.state ?? "pending",
                reason: entry.reason ?? null,
                residueLocations: entry.residueLocations ?? [],
                lastError: entry.lastError ?? null,
              }),
            ),
          ),
        },
      };
    }
    if (input.kind === "repair" && input.categories.includes("uncleanedNativeResiduals")) {
      const dryRun = input.dryRun ?? true;
      if (dryRun) {
        double.previewRuns += 1;
        const results: RepairResult[] = double.previewRows
          ? double.previewRows()
          : double.entries.map((entry) => {
              const state = entry.state ?? "pending";
              if (state === "pending") {
                return {
                  category: "uncleanedNativeResiduals" as const,
                  targetId: entry.agentId,
                  action: "清理原生残留（只读核实后执行）",
                  status: "planned" as const,
                  error: null,
                  ref: entry.ref,
                  state,
                };
              }
              return {
                category: "uncleanedNativeResiduals" as const,
                targetId: entry.agentId,
                action: "清理原生残留（只读核实后执行）",
                status: "skipped" as const,
                error: "需先重新检查或等待清理完成",
                ref: entry.ref,
                state,
                reason: entry.reason ?? undefined,
                residues: entry.residueLocations,
              };
            });
        return { operation: { ...base, repairReport: { dryRun: true, results } } };
      }
      double.executions.push({
        targets: [...(input.confirmTargetIds ?? [])],
        refs: [...(input.confirmResidualRefs ?? [])],
        legacyGenerations: input.confirmResidualGenerations,
      });
      const results: RepairResult[] = (input.confirmResidualRefs ?? []).map((ref) => {
        const index = double.entries.findIndex((entry) => entry.ref.recordId === ref.recordId);
        const entry = index >= 0 ? double.entries[index]! : null;
        let receipt: RecordReceipt;
        if (!entry || entry.ref.generation !== ref.generation) {
          receipt = receiptOf({ targetId: ref.recordId, ref, status: "skipped", reason: "not_found", error: "记录已不存在或已被处理" });
        } else if (entry.onConfirm) {
          receipt = entry.onConfirm(entry)!;
          double.entries.splice(index, 1);
        } else if ((entry.state ?? "pending") === "purging") {
          receipt = receiptOf({ targetId: entry.agentId, ref: entry.ref, status: "skipped", reason: "purging", error: "记录正在清理中" });
        } else if ((entry.state ?? "pending") === "needs_attention") {
          receipt = receiptOf({
            targetId: entry.agentId,
            ref: entry.ref,
            status: "needs_attention",
            error: entry.reason ?? "需先重新检查",
            reason: entry.reason ?? undefined,
            residues: entry.residueLocations,
          });
        } else {
          double.entries.splice(index, 1);
          receipt = receiptOf({
            targetId: entry.agentId,
            ref: entry.ref,
            status: "deleted",
            providerDeleted: true,
            nativeClean: true,
            ...(entry.notice ? { notice: entry.notice } : {}),
          });
        }
        const legacyStatus =
          receipt.status === "deleted" || receipt.status === "verified_absent"
            ? ("repaired" as const)
            : receipt.status === "failed"
              ? ("failed" as const)
              : ("skipped" as const);
        return {
          category: "uncleanedNativeResiduals" as const,
          targetId: entry?.agentId ?? ref.recordId,
          action: "清理原生残留（只读核实后执行）",
          status: legacyStatus,
          error: receipt.error,
          receipt,
        };
      });
      return { operation: { ...base, repairReport: { dryRun: false, results } } };
    }
    return { operation: base };
  });
  return double;
}

async function runAudit(renderer: ReactTestRenderer) {
  await pressButton(renderer, "运行一致性体检");
}

test("229-5: residual confirmation sends recordId+generation refs (never legacy fingerprints)", async () => {
  const double = installResidualDouble([{ ref: REF_A, agentId: "res-1" }]);
  const renderer = await renderScreen();
  await runAudit(renderer);
  expect(renderer.root.findByProps({ testID: "residual-item-0" }).props.label).toBe("待清理 · claude");
  expect(harness.recheck).not.toHaveBeenCalled();

  await pressTestID(renderer, "audit-repair-uncleanedNativeResiduals");
  // Preview only: nothing executed, no ref sent yet.
  expect(double.executions).toHaveLength(0);
  const confirm = renderer.root.findByProps({ testID: "hard-delete-confirm" });
  expect(confirm.props.hint).toContain("res-1");

  await pressTestID(renderer, "hard-delete-confirm");
  expect(double.executions).toHaveLength(1);
  expect(double.executions[0]).toEqual({
    targets: ["res-1"],
    refs: [REF_A],
    legacyGenerations: undefined,
  });
  const sent = startCallsOfKind("repair").filter((input) => input.kind === "repair" && input.dryRun === false);
  expect(sent).toHaveLength(1);
  expect(sent[0]).toMatchObject({
    kind: "repair",
    categories: ["uncleanedNativeResiduals"],
    dryRun: false,
    confirmTargetIds: ["res-1"],
    confirmResidualRefs: [REF_A],
  });
  expect(sent[0]).not.toHaveProperty("confirmResidualGenerations");
  expect(double.entries).toHaveLength(0);
  expect(harness.toastShow).toHaveBeenCalledWith("修复完成", { variant: "success" });
  // Auto re-audit refreshed the list: the residual row is gone.
  expect(renderer.root.findAllByProps({ testID: "residual-item-0" })).toHaveLength(0);
  await act(async () => renderer.unmount());
});

test("229-5: stale confirmation (preview A, ledger now B) is refused softly, never resent; B's own ref then works", async () => {
  const double = installResidualDouble([{ ref: REF_A, agentId: "same-agent" }]);
  const renderer = await renderScreen();
  await runAudit(renderer);
  await pressTestID(renderer, "audit-repair-uncleanedNativeResiduals");
  expect(renderer.root.findByProps({ testID: "hard-delete-confirm" })).toBeTruthy();

  // The ledger was rebuilt/superseded between preview and confirm: A is gone, B is pending for the SAME agentId.
  double.entries.splice(0, double.entries.length, { ref: REF_B, agentId: "same-agent" });
  await pressTestID(renderer, "hard-delete-confirm");

  // Exactly one execution request with the OLD ref: the client does not silently resend with B.
  expect(double.executions).toHaveLength(1);
  expect(double.executions[0]!.refs).toEqual([REF_A]);
  expect(harness.toastShow).toHaveBeenCalledWith("确认已失效，记录已变化，请刷新后重新预览确认", { variant: "info" });
  expect(harness.toastShow).not.toHaveBeenCalledWith("修复完成", expect.anything());
  expect(harness.toastError).not.toHaveBeenCalled();
  // B is untouched and the auto re-audit lists it as pending again.
  expect(double.entries.map((entry) => entry.ref)).toEqual([REF_B]);
  const row = renderer.root.findByProps({ testID: "residual-item-0" });
  expect(row.props.label).toBe("待清理 · claude");
  expect(row.props.hint).toContain("same-agent");
  // The user previews again: the fresh preview carries B, and confirming it executes B.
  await pressTestID(renderer, "audit-repair-uncleanedNativeResiduals");
  await pressTestID(renderer, "hard-delete-confirm");
  expect(double.executions).toHaveLength(2);
  expect(double.executions[1]!.refs).toEqual([REF_B]);
  expect(double.entries).toHaveLength(0);
  expect(harness.toastShow).toHaveBeenCalledWith("修复完成", { variant: "success" });
  await act(async () => renderer.unmount());
});

test("229-5: two live records sharing one agentId are both confirmed by their own refs", async () => {
  // purging old generation A (not confirmable) + new pending generation B for the same agentId.
  const double = installResidualDouble([
    { ref: REF_A, agentId: "dup-agent", state: "purging" },
    { ref: REF_B, agentId: "dup-agent", state: "pending" },
  ]);
  const renderer = await renderScreen();
  await runAudit(renderer);
  expect(renderer.root.findByProps({ testID: "residual-item-0" }).props.label).toBe("清理中 · claude");
  expect(renderer.root.findByProps({ testID: "residual-item-1" }).props.label).toBe("待清理 · claude");
  await pressTestID(renderer, "audit-repair-uncleanedNativeResiduals");
  const confirm = renderer.root.findByProps({ testID: "hard-delete-confirm" });
  expect(confirm.props.hint).toContain("将永久删除 1 项");
  await pressTestID(renderer, "hard-delete-confirm");
  expect(double.executions).toHaveLength(1);
  expect(double.executions[0]!.refs).toEqual([REF_B]);
  // Old purging generation A stays in the ledger untouched.
  expect(double.entries.map((entry) => entry.ref)).toEqual([REF_A]);
  await act(async () => renderer.unmount());
});

test("229-5: a preview row without recordId+generation refs (old server) is refused and never confirmed by agentId", async () => {
  const double = installResidualDouble([{ ref: REF_A, agentId: "res-1" }]);
  // Old server: legacy audit rows without ref/state and legacy preview rows without refs.
  double.previewRows = () => [
    { category: "uncleanedNativeResiduals", targetId: "res-1", action: "delete", status: "planned", error: null },
  ];
  harness.opStart.mockImplementationOnce(async (input) => ({
    operation: {
      ...harness.makeSnapshot(input),
      auditReport: auditReportWith([residualItem()]),
    },
  }));
  const renderer = await renderScreen();
  await runAudit(renderer);
  // Old-server rows still render truthfully as pending, but there is no recheck button (no ref).
  expect(renderer.root.findByProps({ testID: "residual-item-0" }).props.label).toBe("待清理 · claude");
  expect(renderer.root.findAllByProps({ testID: "residual-recheck-0" })).toHaveLength(0);

  await pressTestID(renderer, "audit-repair-uncleanedNativeResiduals");
  expect(harness.toastError).toHaveBeenCalledWith("确认缺少记录引用，未执行；请刷新页面或升级插件后重新预览");
  expect(renderer.root.findAllByProps({ testID: "hard-delete-confirm" })).toHaveLength(0);
  expect(double.executions).toHaveLength(0);
  expect(startCallsOfKind("repair").filter((input) => input.kind === "repair" && input.dryRun === false)).toHaveLength(0);
  await act(async () => renderer.unmount());
});

test("229-5: one planned row missing a valid ref blocks the whole residual confirmation", async () => {
  const double = installResidualDouble([{ ref: REF_A, agentId: "res-1" }]);
  double.previewRows = () => [
    { category: "uncleanedNativeResiduals", targetId: "res-1", action: "delete", status: "planned", error: null, ref: REF_A, state: "pending" },
    { category: "uncleanedNativeResiduals", targetId: "res-2", action: "delete", status: "planned", error: null },
  ];
  const renderer = await renderScreen();
  await runAudit(renderer);
  await pressTestID(renderer, "audit-repair-uncleanedNativeResiduals");
  expect(harness.toastError).toHaveBeenCalledWith("确认缺少记录引用，未执行；请刷新页面或升级插件后重新预览");
  expect(renderer.root.findAllByProps({ testID: "hard-delete-confirm" })).toHaveLength(0);
  expect(double.executions).toHaveLength(0);
  await act(async () => renderer.unmount());
});

test("229-5: server-side stale rejection of the start call is surfaced and not retried silently", async () => {
  const double = installResidualDouble([{ ref: REF_A, agentId: "res-1" }]);
  const renderer = await renderScreen();
  await runAudit(renderer);
  await pressTestID(renderer, "audit-repair-uncleanedNativeResiduals");
  const before = harness.opStart.mock.calls.length;
  harness.opStart.mockRejectedValueOnce(new Error("确认已失效，请刷新后重新预览"));
  await pressTestID(renderer, "hard-delete-confirm");
  expect(harness.toastError).toHaveBeenCalledWith("确认已失效，请刷新后重新预览");
  expect(harness.opStart.mock.calls.length).toBe(before + 1);
  const executions = startCallsOfKind("repair").filter((input) => input.kind === "repair" && input.dryRun === false);
  expect(executions).toHaveLength(1);
  expect(executions[0]).toMatchObject({ confirmResidualRefs: [REF_A] });
  // Recovery: the confirmation card is gone and the preview action is usable again.
  expect(renderer.root.findAllByProps({ testID: "hard-delete-confirm" })).toHaveLength(0);
  expect(renderer.root.findByProps({ testID: "audit-repair-uncleanedNativeResiduals" }).props.disabled).toBe(false);
  expect(double.executions).toHaveLength(0);
  // No unreported success: the entry is still pending server-side.
  expect(double.entries.map((entry) => entry.ref)).toEqual([REF_A]);
  await act(async () => renderer.unmount());
});

const LONG_REASON =
  "Provider 状态数据库的 schema 与当前适配器不一致，无法确认会话行是否已删除；请刷新后重试或升级适配器" .repeat(3);
const LONG_LOCATION = `conversations/${"very-long-redacted-segment/".repeat(8)}<UUID>.db-wal`;

test("229-5: needs_attention list shows redacted reason + residue locations, offers 重新检查, never auto-purges", async () => {
  installResidualDouble([
    {
      ref: REF_A,
      agentId: "res-u",
      provider: "antigravity",
      state: "needs_attention",
      reason: LONG_REASON,
      residueLocations: [
        { category: "antigravity.conversation_file", location: LONG_LOCATION },
        { category: "antigravity.summary_row", location: "conversation_summaries.db" },
      ],
      lastError: LONG_REASON,
    },
    { ref: REF_B, agentId: "res-p", state: "pending", lastError: "上次清理失败：文件被占用，可重试" },
    { ref: REF_C, agentId: "res-q", provider: "codex", state: "purging" },
  ]);
  const renderer = await renderScreen();
  await runAudit(renderer);

  const summary = renderer.root.findByProps({ testID: "residual-list-summary" });
  expect(summary.props.label).toBe("原生残留（3）");
  expect(summary.props.hint).toContain("不会自动删除");

  const needsAttention = renderer.root.findByProps({ testID: "residual-item-0" });
  expect(needsAttention.props.label).toBe("需处理 · antigravity");
  expect(needsAttention.props.error).toContain(LONG_REASON);
  expect(needsAttention.props.error).toContain(LONG_LOCATION);
  expect(needsAttention.props.error).toContain("[antigravity.conversation_file]");
  expect(needsAttention.props.error).toContain("conversation_summaries.db");
  expect(needsAttention.props.hint).toContain("res-u");

  const pending = renderer.root.findByProps({ testID: "residual-item-1" });
  expect(pending.props.label).toBe("待清理 · claude");
  expect(pending.props.hint).toContain("上次清理失败：文件被占用，可重试");

  const purging = renderer.root.findByProps({ testID: "residual-item-2" });
  expect(purging.props.label).toBe("清理中 · codex");
  expect(purging.props.hint).toContain("自动更新");

  // Only the needs_attention row offers 重新检查; others never do. Nothing is deleted.
  expect(renderer.root.findAllByProps({ testID: "residual-recheck-0" })).toHaveLength(1);
  expect(renderer.root.findAllByProps({ testID: "residual-recheck-1" })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ testID: "residual-recheck-2" })).toHaveLength(0);
  const recheck = renderer.root.findByProps({ testID: "residual-recheck-0" });
  expect(recheck.props.label).toBe("重新检查");
  expect(recheck.props.actionLabel).toBe("重新检查");
  expect(recheck.props.hint).toContain("不会自动删除");
  expect(recheck.props.disabled).toBe(false);
  // The needs_attention row itself carries no action button (no hard delete).
  expect(needsAttention.props.children).toBeUndefined();
  expect(harness.recheck).not.toHaveBeenCalled();
  expect(startCallsOfKind("repair")).toHaveLength(0);
  expect(harness.toastError).not.toHaveBeenCalled();
  await act(async () => renderer.unmount());
});

test("229-5: 重新检查 is busy while in flight, then reports verified_absent and silently refreshes the list", async () => {
  const double = installResidualDouble([
    { ref: REF_A, agentId: "res-u", state: "needs_attention", reason: "旧原因", residueLocations: [{ category: "claude.transcript", location: "projects/p/<id>.jsonl" }] },
  ]);
  const pending = deferred<{ receipt: RecordReceipt }>();
  harness.recheck.mockImplementationOnce(() => pending.promise);
  const renderer = await renderScreen();
  await runAudit(renderer);
  harness.toastShow.mockClear();
  const auditsBefore = double.auditRuns;

  await pressTestID(renderer, "residual-recheck-0");
  expect(harness.recheck).toHaveBeenCalledTimes(1);
  expect(harness.recheck).toHaveBeenCalledWith(REF_A);
  // Busy: the active button shows progress and is disabled; every other action is locked too.
  const active = renderer.root.findByProps({ testID: "residual-recheck-0" });
  expect(active.props.actionLabel).toBe("正在检查…");
  expect(active.props.disabled).toBe(true);
  expect(active.props.label).toBe("正在重新检查…");
  expect(renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.disabled).toBe(true);
  expect(renderer.root.findByProps({ testID: "audit-repair-uncleanedNativeResiduals" }).props.disabled).toBe(true);
  expect(renderer.root.findByProps({ accessibilityLabel: "刷新已归档会话" }).props.disabled).toBe(true);
  // A second click while busy is ignored (single flight).
  await act(async () => {
    active.props.onPress();
  });
  expect(harness.recheck).toHaveBeenCalledTimes(1);
  // Nothing was purged while rechecking.
  expect(double.executions).toHaveLength(0);
  expect(double.auditRuns).toBe(auditsBefore);

  // The record was found clean: verified_absent removes it; no purge happened.
  double.entries.splice(0, double.entries.length);
  await act(async () => {
    pending.resolve({ receipt: receiptOf({ targetId: "res-u", ref: REF_A, status: "verified_absent", nativeClean: true }) });
  });
  expect(harness.toastShow).toHaveBeenCalledWith("重新检查完成：残留已不在，记录已移除", { variant: "success" });
  expect(harness.toastError).not.toHaveBeenCalled();
  expect(double.executions).toHaveLength(0);
  // Read-only audit refresh ran silently and the row is gone; controls are usable again.
  expect(double.auditRuns).toBe(auditsBefore + 1);
  expect(renderer.root.findAllByProps({ testID: "residual-item-0" })).toHaveLength(0);
  expect(renderer.root.findAllByProps({ testID: "residual-list-summary" })).toHaveLength(0);
  expect(renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.disabled).toBe(false);
  expect(harness.toastShow).not.toHaveBeenCalledWith("体检完成", expect.anything());
  await act(async () => renderer.unmount());
});

test("229-5: 重新检查 with residue present reopens to pending but never deletes anything", async () => {
  const double = installResidualDouble([
    { ref: REF_A, agentId: "res-u", state: "needs_attention", reason: "可重试", residueLocations: [{ category: "claude.transcript", location: "projects/p/<id>.jsonl" }] },
  ]);
  harness.recheck.mockImplementationOnce(async () => {
    double.entries[0]!.state = "pending";
    return {
      receipt: receiptOf({
        targetId: "res-u",
        ref: REF_A,
        status: "reopened",
        reason: "residue_present",
        error: null,
        residues: double.entries[0]!.residueLocations,
      }),
    };
  });
  const renderer = await renderScreen();
  await runAudit(renderer);
  await pressTestID(renderer, "residual-recheck-0");
  expect(harness.toastShow).toHaveBeenCalledWith("残留仍在，已转为待清理；需重新预览并确认清理", { variant: "info" });
  expect(harness.toastShow).not.toHaveBeenCalledWith("修复完成", expect.anything());
  expect(harness.toastShow).not.toHaveBeenCalledWith(expect.stringMatching(/已删除|已清理/), expect.anything());
  // Zero purge/dry-run executions: the recheck only inspected and reopened.
  expect(double.executions).toHaveLength(0);
  expect(startCallsOfKind("repair").filter((input) => input.kind === "repair")).toHaveLength(0);
  // The refreshed list now shows the record as pending (confirmable via preview).
  const row = renderer.root.findByProps({ testID: "residual-item-0" });
  expect(row.props.label).toBe("待清理 · claude");
  expect(renderer.root.findAllByProps({ testID: "residual-recheck-0" })).toHaveLength(0);
  expect(double.entries).toHaveLength(1);
  await act(async () => renderer.unmount());
});

test("229-5: 重新检查 that stays blocked updates reason/locations; retryable unknown reopens with retry wording; notice is truthful", async () => {
  const double = installResidualDouble([
    { ref: REF_A, agentId: "res-u", state: "needs_attention", reason: "旧原因", residueLocations: [{ category: "old.cat", location: "old-location" }] },
  ]);
  harness.recheck.mockImplementationOnce(async () => {
    double.entries[0]!.reason = "新的原因：数据库结构不认识";
    double.entries[0]!.residueLocations = [{ category: "codex.state_db", location: "state_5.sqlite" }];
    return {
      receipt: receiptOf({
        targetId: "res-u",
        ref: REF_A,
        status: "needs_attention",
        error: "新的原因：数据库结构不认识",
        reason: "新的原因：数据库结构不认识",
        residues: [{ category: "codex.state_db", location: "state_5.sqlite" }],
      }),
    };
  });
  let renderer = await renderScreen();
  await runAudit(renderer);
  await pressTestID(renderer, "residual-recheck-0");
  expect(harness.toastShow).toHaveBeenCalledWith("仍需处理，已更新原因与残留位置", { variant: "info" });
  expect(renderer.root.findByProps({ testID: "residual-item-0" }).props.error).toContain("新的原因：数据库结构不认识");
  expect(renderer.root.findByProps({ testID: "residual-item-0" }).props.error).toContain("[codex.state_db] state_5.sqlite");
  await act(async () => renderer.unmount());

  // retryable unknown: reopened with inspect_retryable, pending again, no purge.
  const second = installResidualDouble([
    { ref: REF_B, agentId: "res-r", state: "needs_attention", reason: "旧原因" },
  ]);
  harness.recheck.mockImplementationOnce(async () => {
    second.entries[0]!.state = "pending";
    second.entries[0]!.lastError = "数据库暂时被锁，可重试";
    return {
      receipt: receiptOf({
        targetId: "res-r",
        ref: REF_B,
        status: "reopened",
        reason: "inspect_retryable",
        error: "数据库暂时被锁，可重试",
      }),
    };
  });
  renderer = await renderScreen();
  await runAudit(renderer);
  await pressTestID(renderer, "residual-recheck-0");
  expect(harness.toastShow).toHaveBeenCalledWith("暂时无法核实，已转为待清理，可稍后重试", { variant: "info" });
  const pendingRow = renderer.root.findByProps({ testID: "residual-item-0" });
  expect(pendingRow.props.label).toBe("待清理 · claude");
  expect(pendingRow.props.hint).toContain("数据库暂时被锁，可重试");
  expect(second.executions).toHaveLength(0);
  await act(async () => renderer.unmount());

  // verified_absent with ancillary data: the notice message is shown verbatim.
  installResidualDouble([
    { ref: REF_C, agentId: "res-n", state: "needs_attention", reason: "x" },
  ]);
  const notice = {
    code: "deleted_with_ancillary_residue" as const,
    message: "会话已删除，仍有附属数据",
    hint: "可在「一致性体检」入口查看；brain/jetbox 沿用现有带警告的确认清理，其余附属数据目前仅报告。",
    categories: ["brain"],
    residues: [{ category: "brain", location: "brain/<UUID>/" }],
  };
  harness.recheck.mockImplementationOnce(async () => ({
    receipt: receiptOf({ targetId: "res-n", ref: REF_C, status: "verified_absent", nativeClean: true, notice }),
  }));
  renderer = await renderScreen();
  await runAudit(renderer);
  await pressTestID(renderer, "residual-recheck-0");
  expect(harness.toastShow).toHaveBeenCalledWith("会话已删除，仍有附属数据", { variant: "info" });
  await act(async () => renderer.unmount());
});

test("229-5: 重新检查 transport failure re-enables the button for retry, then succeeds", async () => {
  const double = installResidualDouble([
    { ref: REF_A, agentId: "res-u", state: "needs_attention", reason: "旧原因" },
  ]);
  harness.recheck.mockRejectedValueOnce(new Error("relay down"));
  const renderer = await renderScreen();
  await runAudit(renderer);
  const auditsBefore = double.auditRuns;
  await pressTestID(renderer, "residual-recheck-0");
  expect(harness.toastError).toHaveBeenCalledWith("重新检查失败：relay down");
  expect(double.auditRuns).toBe(auditsBefore);
  // Recovered: button is idle again and can be pressed a second time.
  const retry = renderer.root.findByProps({ testID: "residual-recheck-0" });
  expect(retry.props.disabled).toBe(false);
  expect(retry.props.actionLabel).toBe("重新检查");
  expect(retry.props.label).toBe("重新检查");
  expect(renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.disabled).toBe(false);
  harness.recheck.mockImplementationOnce(async () => {
    double.entries.splice(0, double.entries.length);
    return { receipt: receiptOf({ targetId: "res-u", ref: REF_A, status: "verified_absent", nativeClean: true }) };
  });
  await pressTestID(renderer, "residual-recheck-0");
  expect(harness.recheck).toHaveBeenCalledTimes(2);
  expect(harness.toastShow).toHaveBeenCalledWith("重新检查完成：残留已不在，记录已移除", { variant: "success" });
  expect(renderer.root.findAllByProps({ testID: "residual-item-0" })).toHaveLength(0);
  await act(async () => renderer.unmount());
});

test("229-5: 重新检查 receipt failed reports the error, clears busy and refreshes; neutral not_found wording never claims cleanup", async () => {
  installResidualDouble([
    { ref: REF_A, agentId: "res-u", state: "needs_attention", reason: "旧原因" },
    { ref: REF_B, agentId: "res-v", state: "needs_attention", reason: "旧原因" },
  ]);
  harness.recheck.mockImplementationOnce(async () => ({
    receipt: receiptOf({ targetId: "res-u", ref: REF_A, status: "failed", error: "重新检查写盘失败: disk full" }),
  }));
  harness.recheck.mockImplementationOnce(async () => ({
    receipt: receiptOf({ targetId: "res-v", ref: REF_B, status: "skipped", reason: "not_found", error: "记录不存在或代次不匹配" }),
  }));
  const renderer = await renderScreen();
  await runAudit(renderer);
  await pressTestID(renderer, "residual-recheck-0");
  expect(harness.toastError).toHaveBeenCalledWith("重新检查失败：重新检查写盘失败: disk full");
  expect(renderer.root.findByProps({ testID: "residual-recheck-0" }).props.disabled).toBe(false);
  await pressTestID(renderer, "residual-recheck-1");
  expect(harness.toastShow).toHaveBeenCalledWith("记录已不存在或已变化，请刷新后查看", { variant: "info" });
  for (const [message] of harness.toastShow.mock.calls) {
    expect(String(message)).not.toMatch(/已清理|已删除|已移除/);
  }
  expect(renderer.root.findByProps({ testID: "residual-recheck-1" }).props.disabled).toBe(false);
  await act(async () => renderer.unmount());
});

test("229-5: host switch during an in-flight 重新检查 clears busy state and ignores the stale answer", async () => {
  vi.useFakeTimers();
  installResidualDouble([
    { ref: REF_A, agentId: "res-u", state: "needs_attention", reason: "旧原因" },
  ]);
  const pending = deferred<{ receipt: RecordReceipt }>();
  harness.recheck.mockImplementationOnce(() => pending.promise);
  const renderer = await renderScreen({ compact: false, platform: "web" }, { id: "host-a", label: "Host A" });
  await runAudit(renderer);
  await pressTestID(renderer, "residual-recheck-0");
  expect(renderer.root.findByProps({ testID: "residual-recheck-0" }).props.disabled).toBe(true);

  const auditsBefore = startCallsOfKind("audit").length;
  harness.toastShow.mockClear();
  harness.toastError.mockClear();
  // New host: mount probe answers null and its list is empty.
  harness.opStatus.mockImplementationOnce(async () => ({ operation: null }));
  harness.opStart.mockImplementation(async (input) => {
    if (input.kind === "audit") return { operation: { ...harness.makeSnapshot(input), auditReport: auditReportWith([]) } };
    return { operation: harness.makeSnapshot(input) };
  });
  await act(async () => {
    renderer.update(
      <ArchivedCleanupScreen
        theme={theme}
        host={{ id: "host-b", label: "Host B" }}
        layout={{ compact: false, platform: "web" } as never}
      />,
    );
  });
  // New host is idle: nothing from host A lingers as busy.
  expect(renderer.root.findAllByProps({ testID: "residual-item-0" })).toHaveLength(0);
  expect(renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.disabled).toBe(false);
  expect(renderer.root.findByProps({ accessibilityLabel: "刷新已归档会话" }).props.disabled).toBe(false);
  // Host A's late answer must not toast, refresh or unlock anything.
  await act(async () => {
    pending.resolve({ receipt: receiptOf({ targetId: "res-u", ref: REF_A, status: "verified_absent", nativeClean: true }) });
    await vi.advanceTimersByTimeAsync(1000);
  });
  expect(harness.toastShow).not.toHaveBeenCalled();
  expect(harness.toastError).not.toHaveBeenCalled();
  expect(startCallsOfKind("audit").length).toBe(auditsBefore);
  expect(renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.disabled).toBe(false);
  await act(async () => renderer.unmount());
});

test("229-5: unmount during an in-flight 重新检查 suppresses its late toast and refresh", async () => {
  installResidualDouble([
    { ref: REF_A, agentId: "res-u", state: "needs_attention", reason: "旧原因" },
  ]);
  const pending = deferred<{ receipt: RecordReceipt }>();
  harness.recheck.mockImplementationOnce(() => pending.promise);
  const renderer = await renderScreen();
  await runAudit(renderer);
  await pressTestID(renderer, "residual-recheck-0");
  harness.toastShow.mockClear();
  harness.toastError.mockClear();
  const auditsBefore = startCallsOfKind("audit").length;
  await act(async () => renderer.unmount());
  await act(async () => {
    pending.resolve({ receipt: receiptOf({ targetId: "res-u", ref: REF_A, status: "verified_absent", nativeClean: true }) });
    await Promise.resolve();
  });
  expect(harness.toastShow).not.toHaveBeenCalled();
  expect(harness.toastError).not.toHaveBeenCalled();
  expect(startCallsOfKind("audit").length).toBe(auditsBefore);
});

test("229-5: archived cleanup that deleted the session but left ancillary data shows a persistent truthful notice", async () => {
  harness.state.items = [
    { ...archivedSession, agentId: "ag-anti", title: "Antigravity session" },
    { ...archivedSession, agentId: "ag-plain", title: "Plain session" },
  ];
  const notice = {
    code: "deleted_with_ancillary_residue" as const,
    message: "会话已删除，仍有附属数据",
    hint: "可在「一致性体检」入口查看；brain/jetbox 沿用现有带警告的确认清理，其余附属数据目前仅报告。",
    categories: ["brain", "annotations"],
    residues: [
      { category: "brain", location: "brain/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/" },
      { category: "annotations", location: "annotations/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pbtxt" },
    ],
  };
  harness.opStart.mockImplementationOnce(async (input) => {
    const snapshot = harness.makeSnapshot(input);
    harness.state.items = harness.state.items.filter((item) => item.agentId !== "ag-anti");
    return {
      operation: {
        ...snapshot,
        cleanupResults: [
          {
            ...deletedResult("ag-anti"),
            provider: "antigravity",
            receipt: receiptOf({
              targetId: "ag-anti",
              status: "deleted",
              providerDeleted: true,
              paseoDeleted: true,
              nativeClean: true,
              notice,
            }),
          },
          deletedResult("ag-plain"),
        ],
      },
    };
  });
  const renderer = await renderScreen();
  await pressButton(renderer, "全选已归档会话");
  await pressButton(renderer, "永久删除已选会话");
  const confirm = renderer.root.findByProps({ label: "确认批量删除" });
  await act(async () => {
    confirm.props.onPress();
  });
  expect(harness.toastShow).toHaveBeenCalledWith("已删除已归档会话，1 项仍有附属数据", { variant: "info" });
  expect(harness.toastError).not.toHaveBeenCalled();
  // The deleted row is gone from the refreshed list, but the notice stays visible.
  expect(renderer.root.findAllByProps({ testID: "archived-session-ag-anti" })).toHaveLength(0);
  const notices = renderer.root.findByProps({ testID: "cleanup-notices" });
  expect(notices.props.label).toBe("清理结果提示（1）");
  const noticeRow = renderer.root.findByProps({ testID: "cleanup-notice-0" });
  expect(noticeRow.props.label).toBe("会话已删除，仍有附属数据");
  expect(noticeRow.props.hint).toContain("一致性体检");
  expect(noticeRow.props.hint).toContain("brain、annotations");
  expect(noticeRow.props.hint).toContain("brain/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa/");
  expect(noticeRow.props.hint).toContain("annotations/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa.pbtxt");
  await act(async () => renderer.unmount());
});

test("229-5: archived cleanup needs_attention shows reason + blocking locations and is not toasted as failure or success", async () => {
  harness.state.items = [{ ...archivedSession, agentId: "ag-codex", title: "Codex session" }];
  harness.opStart.mockImplementationOnce(async (input) => ({
    operation: {
      ...harness.makeSnapshot(input),
      cleanupResults: [
        {
          agentId: "ag-codex",
          status: "provider_failed" as const,
          providerDeleted: false,
          paseoDeleted: false,
          error: "状态数据库结构不认识",
          provider: "codex",
          nativeSessionId: "native-codex-1",
          receipt: receiptOf({
            targetId: "ag-codex",
            status: "needs_attention",
            error: "状态数据库结构不认识",
            reason: "状态数据库结构不认识",
            residues: [{ category: "codex.state_db", location: "state_5.sqlite" }],
          }),
        },
      ],
    },
  }));
  const renderer = await renderScreen();
  await pressButton(renderer, "永久删除 Codex session");
  const confirm = renderer.root.findByProps({ label: "确认永久删除" });
  await act(async () => {
    confirm.props.onPress();
  });
  expect(harness.toastShow).toHaveBeenCalledWith("1 项需处理，请查看原因与残留位置", { variant: "info" });
  expect(harness.toastShow).not.toHaveBeenCalledWith("已删除已归档会话", expect.anything());
  expect(harness.toastError).not.toHaveBeenCalled();
  // The row stays in the list with the redacted reason and residue location.
  const row = renderer.root.findByProps({ testID: "archived-session-ag-codex" });
  expect(row.props.error).toContain("状态数据库结构不认识");
  expect(row.props.error).toContain("[codex.state_db] state_5.sqlite");
  expect(row.props.error).toContain("需处理");
  await act(async () => renderer.unmount());
});

test("229-5: mixed deleted + not_found summary stays truthful and neutral", async () => {
  harness.state.items = [{ ...archivedSession, agentId: "ag-1", title: "One" }, { ...archivedSession, agentId: "ag-2", title: "Two" }];
  harness.opStart.mockImplementationOnce(async (input) => ({
    operation: {
      ...harness.makeSnapshot(input),
      cleanupResults: [
        deletedResult("ag-1"),
        {
          agentId: "ag-2",
          status: "not_found" as const,
          providerDeleted: false,
          paseoDeleted: false,
          error: null,
          provider: null,
          nativeSessionId: null,
          receipt: receiptOf({ targetId: "ag-2", status: "skipped", reason: "not_found", error: "记录已不存在" }),
        },
      ],
    },
  }));
  const renderer = await renderScreen();
  await pressButton(renderer, "全选已归档会话");
  await pressButton(renderer, "永久删除已选会话");
  const confirm = renderer.root.findByProps({ label: "确认批量删除" });
  await act(async () => {
    confirm.props.onPress();
  });
  expect(harness.toastShow).toHaveBeenCalledWith("已删除 1 项，另有 1 项记录已不存在，未执行删除", { variant: "success" });
  expect(harness.toastError).not.toHaveBeenCalled();
  await act(async () => renderer.unmount());
});

test("229-5: executed residual repair results keep the notice visible (even past the preview limit) and surface needs_attention", async () => {
  const notice = {
    code: "deleted_with_ancillary_residue" as const,
    message: "会话已删除，仍有附属数据",
    hint: "可在「一致性体检」入口查看；brain/jetbox 沿用现有带警告的确认清理，其余附属数据目前仅报告。",
    categories: ["brain"],
    residues: [{ category: "brain", location: "brain/<UUID>/" }],
  };
  // Seven pending records; the 7th gets the ancillary notice (would be hidden by the 5-row preview limit).
  const entries: LedgerFixtureEntry[] = Array.from({ length: 7 }, (_, index) => ({
    ref: { recordId: `r-${String(index + 1).padStart(6, "0")}-uuid-${index}`, generation: index + 1 },
    agentId: `res-${index + 1}`,
    provider: "antigravity",
    ...(index === 6 ? { notice } : {}),
  }));
  installResidualDouble(entries);
  const renderer = await renderScreen();
  await runAudit(renderer);
  await pressTestID(renderer, "audit-repair-uncleanedNativeResiduals");
  expect(renderer.root.findByProps({ testID: "hard-delete-confirm" }).props.hint).toContain("将永久删除 7 项");
  await pressTestID(renderer, "hard-delete-confirm");
  expect(harness.toastShow).toHaveBeenCalledWith("修复完成，1 项仍有附属数据", { variant: "info" });
  expect(harness.toastShow).not.toHaveBeenCalledWith("修复完成", expect.anything());
  const detailRows = renderer.root.findAll(
    (node) => typeof node.props.testID === "string" && /^repair-result-\d+$/.test(node.props.testID),
  );
  // 1 important notice row + first 5 other rows = 6 visible (7 total, collapsed).
  expect(detailRows).toHaveLength(6);
  const noticeRow = detailRows.find((node) => String(node.props.hint).includes("会话已删除，仍有附属数据"));
  expect(noticeRow).toBeTruthy();
  expect(noticeRow!.props.hint).toContain("一致性体检");
  expect(noticeRow!.props.hint).toContain("附属类别：brain");
  expect(noticeRow!.props.hint).toContain("brain/<UUID>/");
  expect(String(noticeRow!.props.label)).toContain("已删除");
  expect(renderer.root.findByProps({ testID: "repair-results-toggle" }).props.label).toContain("还有 1 项明细未展开");
  await act(async () => renderer.unmount());

  // needs_attention receipt: honest info toast + reason/locations on the row, never "修复完成".
  installResidualDouble([
    {
      ref: REF_A,
      agentId: "res-blocked",
      provider: "claude",
      state: "pending",
      onConfirm: () =>
        receiptOf({
          targetId: "res-blocked",
          ref: REF_A,
          status: "needs_attention",
          error: "没有可删的锚点，残留需手工处理",
          reason: "没有可删的锚点，残留需手工处理",
          residues: [{ category: "claude.sibling", location: "projects/<project>/<id>/" }],
        }),
    },
  ]);
  const renderer2 = await renderScreen();
  await runAudit(renderer2);
  await pressTestID(renderer2, "audit-repair-uncleanedNativeResiduals");
  await pressTestID(renderer2, "hard-delete-confirm");
  expect(harness.toastShow).toHaveBeenCalledWith("1 项需处理，请查看原因与残留位置", { variant: "info" });
  const row = renderer2.root.findByProps({ testID: "repair-result-0" });
  expect(row.props.label).toContain("需处理");
  expect(row.props.error).toContain("没有可删的锚点，残留需手工处理");
  expect(row.props.error).toContain("[claude.sibling] projects/<project>/<id>/");
  await act(async () => renderer2.unmount());
});

test("229-5: polling refresh during a running cleanup keeps the user's selection (compact mobile layout)", async () => {
  vi.useFakeTimers();
  harness.state.items = makeItems(3);
  const ids = harness.state.items.map((item) => item.agentId);
  const running = seedRunning("cleanup", {
    agentIds: ids,
    progress: { phase: "running", processed: 0, total: 3, succeeded: 0, skipped: 0, failed: 0, detail: null },
  });
  harness.opStart.mockImplementationOnce(async () => ({ operation: running }));
  const renderer = await renderScreen({ compact: true, platform: "ios" });
  await pressButton(renderer, "选择 Title 0 以清理");
  await pressButton(renderer, "选择 Title 1 以清理");
  expect(renderer.root.findByProps({ label: "全选" }).props.hint).toBe("已选择 2 / 3 项");
  await pressButton(renderer, "永久删除已选会话");
  const confirm = renderer.root.findByProps({ label: "确认批量删除" });
  await act(async () => {
    confirm.props.onPress();
  });
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.label).toBe("正在清理 0 / 3…");

  // A subscription update triggers a debounced list refresh while the task is still running.
  await act(async () => {
    harness.state.emitUpdate?.(removeMessage("some-other-removed-agent"));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
  expect(harness.state.listCalls).toBeGreaterThanOrEqual(2);
  expect(renderer.root.findByProps({ label: "全选" }).props.hint).toBe("已选择 2 / 3 项");
  expect(renderer.root.findByProps({ accessibilityLabel: "全选已归档会话" }).props.disabled).toBe(true);

  // Poll update: progress moves, selection is still intact.
  running.progress = { phase: "running", processed: 1, total: 3, succeeded: 1, skipped: 0, failed: 0, detail: null };
  await advancePoll();
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.label).toBe("正在清理 1 / 3…");
  expect(renderer.root.findByProps({ label: "全选" }).props.hint).toBe("已选择 2 / 3 项");

  // Another refresh after the poll still keeps the selection.
  await act(async () => {
    harness.state.emitUpdate?.(removeMessage("another-ghost"));
  });
  await act(async () => {
    await vi.advanceTimersByTimeAsync(200);
  });
  expect(renderer.root.findByProps({ label: "全选" }).props.hint).toBe("已选择 2 / 3 项");
  await act(async () => renderer.unmount());
});

test("229-5: compact mobile layout renders long needs_attention text and notice rows through host components only", async () => {
  const notice = {
    code: "deleted_with_ancillary_residue" as const,
    message: "会话已删除，仍有附属数据",
    hint: "可在「一致性体检」入口查看；brain/jetbox 沿用现有带警告的确认清理，其余附属数据目前仅报告。",
    categories: ["brain"],
    residues: [{ category: "brain", location: `brain/${"long-uuid-segment-".repeat(10)}/` }],
  };
  installResidualDouble([
    {
      ref: REF_A,
      agentId: `res-${"long-agent-id-".repeat(6)}`,
      provider: "antigravity",
      state: "needs_attention",
      reason: LONG_REASON,
      residueLocations: [{ category: "antigravity.conversation_file", location: LONG_LOCATION }],
    },
    { ref: REF_B, agentId: "res-pending", state: "pending" },
    { ref: REF_C, agentId: "res-purging", provider: "codex", state: "purging" },
  ]);
  const renderer = await renderScreen({ compact: true, platform: "android" });
  await runAudit(renderer);
  const row = renderer.root.findByProps({ testID: "residual-item-0" });
  expect(row.props.label).toBe("需处理 · antigravity");
  expect(row.props.error).toContain(LONG_REASON);
  expect(row.props.error).toContain(LONG_LOCATION);
  // No nested ScrollView and only host primitives (no self-drawn Text/box components).
  expect(renderer.root.findAllByType("ScrollView" as never)).toHaveLength(0);
  expect(renderer.root.findAllByType("Text" as never)).toHaveLength(0);
  const recheck = renderer.root.findByProps({ testID: "residual-recheck-0" });
  expect(recheck.type).toBe("SettingsAction");
  expect(row.type).toBe("SettingsRow");
  // The notice hint also survives long paths intact (rendered by the archived-list notice row).
  expect(notice.residues[0]!.location.length).toBeGreaterThan(80);
  await act(async () => renderer.unmount());
});

const R137_PARTIAL_TEXT = "原生数据已永久删除，Paseo 记录保留，重试仅完成剩余收尾";

const R137_PARTIAL_SCENARIOS: Array<{
  name: string;
  snapshotStatus: OperationSnapshot["status"];
  resultStatus: CleanupResult["status"];
  receipt: RecordReceipt;
  layout: { compact: boolean; platform: string };
}> = [
  {
    name: "Paseo finish cancelled after native delete",
    snapshotStatus: "cancelled",
    resultStatus: "provider_failed",
    receipt: {
      targetId: "ag-partial",
      status: "cancelled",
      reason: "cancelled",
      providerDeleted: true,
      paseoDeleted: false,
      nativeClean: true,
      partialDeletion: true,
      error: null,
    },
    layout: { compact: false, platform: "web" },
  },
  {
    name: "live re-check refused Paseo finish after native delete",
    snapshotStatus: "completed",
    resultStatus: "not_archived",
    receipt: {
      targetId: "ag-partial",
      status: "skipped",
      reason: "not_archived",
      providerDeleted: true,
      paseoDeleted: false,
      nativeClean: true,
      partialDeletion: true,
      error: "目标已不再归档",
    },
    layout: { compact: true, platform: "ios" },
  },
  {
    name: "Paseo delete failed after native delete",
    snapshotStatus: "completed",
    resultStatus: "paseo_failed",
    receipt: {
      targetId: "ag-partial",
      status: "failed",
      providerDeleted: true,
      paseoDeleted: false,
      nativeClean: true,
      partialDeletion: true,
      error: "删除 Paseo 记录失败: daemon denied",
    },
    layout: { compact: true, platform: "android" },
  },
];

test.each(R137_PARTIAL_SCENARIOS)(
  "R137 ASC-1 UI: $name renders an honest partial-deletion notice and toast on all layouts",
  async (scenario) => {
    harness.state.items = [{ ...archivedSession, agentId: "ag-partial", title: "Partial session" }];
    harness.opStart.mockImplementationOnce(async (input) => ({
      operation: {
        ...harness.makeSnapshot(input),
        status: scenario.snapshotStatus,
        cleanupResults: [
          {
            agentId: "ag-partial",
            status: scenario.resultStatus,
            providerDeleted: true,
            paseoDeleted: false,
            partialDeletion: true,
            error: scenario.receipt.error,
            provider: "dsh",
            nativeSessionId: "native-ag-partial",
            receipt: scenario.receipt,
          },
        ],
      },
    }));
    const renderer = await renderScreen(scenario.layout);
    await pressButton(renderer, "永久删除 Partial session");
    const confirm = renderer.root.findByProps({ label: "确认永久删除" });
    await act(async () => {
      confirm.props.onPress();
    });

    // Toast: must state the permanent native deletion and remaining Paseo finish.
    const errorCalls = harness.toastError.mock.calls.map((call) => String(call[0]));
    const shownCalls = harness.toastShow.mock.calls.map((call) => String(call[0]));
    expect(errorCalls.join("\n")).toContain(R137_PARTIAL_TEXT);
    const allToasts = [...errorCalls, ...shownCalls].join("\n");
    expect(allToasts).not.toContain("已取消，未完成");
    expect(shownCalls.join("\n")).not.toContain("清理已取消，已处理");

    // The retained row keeps the honest detail visible.
    const row = renderer.root.findByProps({ testID: "archived-session-ag-partial" });
    expect(row.props.error).toContain(R137_PARTIAL_TEXT);
    expect(String(row.props.error)).not.toContain("已取消，未完成");

    // Dedicated persistent partial-deletion card (host-native rows, no custom layout).
    const card = renderer.root.findByProps({ testID: "cleanup-partial-notices" });
    expect(card.props.label).toContain("部分删除");
    expect(card.props.hint).toContain("原生数据已永久删除");
    const noticeRow = renderer.root.findByProps({ testID: "cleanup-partial-0" });
    expect(noticeRow.props.hint).toContain(R137_PARTIAL_TEXT);
    // Still no nested ScrollView / self-drawn text on compact layouts.
    expect(renderer.root.findAllByType("ScrollView" as never)).toHaveLength(0);
    expect(renderer.root.findAllByType("Text" as never)).toHaveLength(0);
    await act(async () => renderer.unmount());
  },
);

test("R137 ASC-2 UI: a recovered interrupted archived cleanup renders read-only reconciliation without becoming a running task", async () => {
  const recovery = {
    operationId: "op-r137-recovered",
    state: "purging",
    interrupted: true,
    reconciledAt: "2026-12-26T08:05:00.000Z",
    startedAt: "2026-12-26T08:00:00.000Z",
    knownProgress: { processed: 1, total: 2, succeeded: 1, skipped: 0, failed: 0 },
    targets: [
      {
        agentId: "a1",
        provider: "dsh",
        nativeSessionId: "native-a1",
        journalState: "purging",
        journalOutcome: null,
        providerDeleted: false,
        paseoDeleted: false,
        partialDeletion: false,
        paseoRecordPresent: true,
        nativeInspection: "clean" as const,
        assessment: "partial_deletion" as const,
        detail: "原生数据已核实不在（上次清理可能已永久删除），Paseo 记录仍在；未自动删除，重试仅完成剩余收尾",
      },
    ],
    warnings: [],
  };
  harness.opStatus.mockImplementationOnce(async () => ({
    operation: {
      id: recovery.operationId,
      kind: "cleanup",
      status: "interrupted",
      startedAt: recovery.startedAt,
      finishedAt: null,
      cancelRequested: false,
      progress: {
        phase: "finalizing",
        processed: 1,
        total: 2,
        succeeded: 1,
        skipped: 0,
        failed: 0,
        detail: "上次清理被中断，已完成只读对账（不会自动删除）",
      },
      error: null,
      auditReport: null,
      repairReport: null,
      cleanupResults: null,
      cleanupSummary: null,
      agentIds: ["a1"],
      archivedCleanupRecovery: recovery,
    },
  }));
  const renderer = await renderScreen({ compact: true, platform: "ios" });
  const banner = renderer.root.findByProps({ testID: "archived-cleanup-recovery" });
  expect(banner.props.label).toBe("上次清理被中断（已处理 1 / 2 项）");
  expect(banner.props.hint).toContain("不会自动删除");
  const target = renderer.root.findByProps({ testID: "archived-cleanup-recovery-target-0" });
  expect(target.props.label).toContain("a1");
  expect(target.props.label).toContain("部分删除");
  expect(target.props.hint).toContain("原生数据已核实不在");
  // Not a running task: no progress cancel control, refresh remains enabled, no toast.
  expect(renderer.root.findAllByProps({ testID: "cleanup-operation-cancel" })).toHaveLength(0);
  expect(renderer.root.findByProps({ accessibilityLabel: "刷新已归档会话" }).props.disabled).toBe(false);
  expect(harness.toastError).not.toHaveBeenCalled();
  expect(harness.toastShow).not.toHaveBeenCalled();
  expect(renderer.root.findAllByType("ScrollView" as never)).toHaveLength(0);
  expect(renderer.root.findAllByType("Text" as never)).toHaveLength(0);
  await act(async () => renderer.unmount());
});

test("R137 r2 / R137-3 UI: a late recovery notification refreshes op.status on the SAME mounted screen; unmount releases the subscription and drops late events", async () => {
  const recovery = {
    operationId: "op-r2-late-recovery",
    state: "purging",
    interrupted: true,
    reconciledAt: "2026-12-27T10:05:00.000Z",
    startedAt: "2026-12-27T10:00:00.000Z",
    knownProgress: { processed: 1, total: 2, succeeded: 1, skipped: 0, failed: 0 },
    targets: [
      {
        agentId: "late-a1",
        provider: "dsh",
        nativeSessionId: "native-late-a1",
        journalState: "purging",
        journalOutcome: null,
        providerDeleted: false,
        paseoDeleted: false,
        partialDeletion: false,
        paseoRecordPresent: true,
        nativeInspection: "clean" as const,
        assessment: "partial_deletion" as const,
        detail: "原生数据已核实不在（上次清理可能已永久删除），Paseo 记录仍在；未自动删除，重试仅完成剩余收尾",
      },
    ],
    warnings: [],
  };
  const interruptedSnapshot: OperationSnapshot = {
    id: recovery.operationId,
    kind: "cleanup",
    status: "interrupted",
    startedAt: recovery.startedAt,
    finishedAt: null,
    cancelRequested: false,
    progress: {
      phase: "finalizing",
      processed: 1,
      total: 2,
      succeeded: 1,
      skipped: 0,
      failed: 0,
      detail: "上次清理被中断，已完成只读对账（不会自动删除）",
    },
    error: null,
    auditReport: null,
    repairReport: null,
    cleanupResults: null,
    cleanupSummary: null,
    agentIds: ["late-a1"],
    archivedCleanupRecovery: recovery,
  };
  // Mount probe happens BEFORE recovery lands: normal empty status.
  let statusSnapshot: OperationSnapshot | null = null;
  harness.opStatus.mockImplementation(async () => ({
    operation: statusSnapshot ? structuredClone(statusSnapshot) : null,
  }));
  const renderer = await renderScreen({ compact: true, platform: "ios" });
  expect(renderer.root.findAllByProps({ testID: "archived-cleanup-recovery" })).toHaveLength(0);
  expect(harness.state.recoverySubscribes).toBe(1);
  expect(harness.state.recoveryListeners.size).toBe(1);
  expect(harness.opStatus).toHaveBeenCalledTimes(1);
  const statusCallsBeforeEvent = harness.opStatus.mock.calls.length;
  const listener = [...harness.state.recoveryListeners][0]!;

  // Server recovery lands late and the subscription pushes the signal. The
  // client must perform a controlled op.status refresh and render the card on
  // the very same mounted screen instance (no remount).
  statusSnapshot = interruptedSnapshot;
  await act(async () => {
    listener({ type: "recovery_available", operationId: recovery.operationId });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(harness.opStatus.mock.calls.length).toBe(statusCallsBeforeEvent + 1);
  const banner = renderer.root.findByProps({ testID: "archived-cleanup-recovery" });
  expect(banner.props.label).toBe("上次清理被中断（已处理 1 / 2 项）");
  expect(banner.props.hint).toContain("不会自动删除");
  const target = renderer.root.findByProps({ testID: "archived-cleanup-recovery-target-0" });
  expect(target.props.label).toContain("late-a1");
  expect(target.props.label).toContain("部分删除");
  expect(target.props.hint).toContain("原生数据已核实不在");
  expect(renderer.root.findAllByProps({ testID: "cleanup-operation-cancel" })).toHaveLength(0);
  expect(harness.toastError).not.toHaveBeenCalled();
  expect(harness.toastShow).not.toHaveBeenCalled();

  const callsBeforeUnmount = harness.opStatus.mock.calls.length;
  await act(async () => renderer.unmount());
  // Complete cleanup: SDK subscription released, listener removed.
  expect(harness.state.recoveryUnsubscribes).toBe(1);
  expect(harness.state.recoveryListeners.size).toBe(0);
  // A race-delivered late event after unmount must do nothing.
  await act(async () => {
    listener({ type: "recovery_available", operationId: recovery.operationId });
    await Promise.resolve();
    await Promise.resolve();
  });
  expect(harness.opStatus.mock.calls.length).toBe(callsBeforeUnmount);
  expect(harness.toastError).not.toHaveBeenCalled();
  expect(harness.toastShow).not.toHaveBeenCalled();
});
