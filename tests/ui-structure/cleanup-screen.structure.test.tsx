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
 * Coverage (client/cleanup-screen.tsx): loading / empty / full / error /
 * repair-results collapse+expand / busy-disabled (cleanup + hard-delete) /
 * compact / budget-truncation remainder. The settings-screen registration and
 * the settings-container render path are covered by
 * settings-entry.structure.test.tsx.
 */
import { act } from "react-test-renderer";
import { createElement as h } from "react";
import { beforeEach, expect, test } from "vitest";

import {
  assertCleanStructure,
  renderStructure,
  unmountStructure,
} from "../../scripts/ui-structure/structure-check";
import { harness, resetHarness } from "../../scripts/ui-structure/harness-state";
import { ArchivedCleanupScreen } from "../../client/cleanup-screen";
import {
  cleanupArchivedSessions,
  consistencyAuditRpc,
  consistencyRepairRpc,
  listArchivedSessions,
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

const auditReport = consistencyAuditRpc.output.parse({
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
});

/** 2 failed + 8 planned: collapsed shows 7 rows, expanded shows all 10. */
const repairPreview = consistencyRepairRpc.output.parse({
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
});

type Renderer = Awaited<ReturnType<typeof renderStructure>>;

/**
 * Row doubles are forwardRef components: findAllByProps matches BOTH the
 * component instance and its rendered host node. Count/locate on host nodes
 * only (typeof node.type === "string") — the same tree toJSON() exposes.
 */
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

beforeEach(() => {
  resetHarness();
  // v3-r2: the standard PaseoApi mock never fabricates protocol wire list
  // results — inject the full result (including the subscription handle) that
  // the screen's observation effect consumes (ADOPTION §6 injection surface).
  harness.paseoListResults.agents = {
    requestId: "req-structure",
    subscriptionId: "sub-structure",
    entries: [],
    pageInfo: { prevCursor: null, hasMore: false, nextCursor: null },
    subscription: { release: async () => {}, subscribe: () => {} },
  };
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
  harness.rpcImpls["archived-cleanup.audit"] = async () => auditReport;
  harness.rpcImpls["archived-cleanup.repair"] = async () => repairPreview;
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));
  assertCleanStructure(renderer.toJSON());
  expect(hostAll(renderer, (props) => props.testID === "audit-empty")).toHaveLength(1);

  // Run the audit: category rows + warnings card render.
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(renderer.root.findByProps({ testID: "audit-count-orphanWorkspaceAgents" }).props.label).toContain("(2)");
  expect(hostAll(renderer, (props) => props.testID === "audit-warnings")).toHaveLength(1);

  // Dry-run preview: collapsed repair results (2 failed + first 5 = 7 rows).
  await act(async () => {
    renderer.root.findByProps({ testID: "audit-dryrun-orphanWorkspaceAgents" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(renderer.root.findByProps({ testID: "repair-results-summary" }).props.label).toContain("10");
  expect(detailRowCount(renderer)).toBe(7);

  // Expand the collapsible area: all 10 rows.
  await act(async () => {
    renderer.root.findByProps({ testID: "repair-results-toggle" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(detailRowCount(renderer)).toBe(10);

  // Collapse again: back to 7 rows.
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

  harness.rpcImpls["archived-cleanup.audit"] = async () => {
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
  stubList(2);
  const gate = deferred<any>();
  harness.rpcImpls["archived-cleanup.cleanup"] = () => gate.promise;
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

  // Busy: progress card rendered, structure clean, header controls disabled.
  assertCleanStructure(renderer.toJSON());
  expect(renderer.root.findByProps({ testID: "batch-progress" }).props.label).toContain("正在清理");
  expect(renderer.root.findByProps({ accessibilityLabel: "永久删除已选会话" }).props.disabled).toBe(true);
  expect(renderer.root.findByProps({ accessibilityLabel: "刷新已归档会话" }).props.disabled).toBe(true);
  expect(renderer.root.findByProps({ accessibilityLabel: "选择 Title 0 以清理" }).props.disabled).toBe(true);

  await act(async () => {
    gate.resolve(
      cleanupArchivedSessions.output.parse({
        results: ["agent-0", "agent-1"].map((agentId) => ({
          agentId,
          status: "deleted",
          providerDeleted: true,
          paseoDeleted: true,
          error: null,
          provider: "codex",
          nativeSessionId: `native-${agentId}`,
        })),
        truncated: false,
        remainingIds: [],
      }),
    );
  });
  assertCleanStructure(renderer.toJSON());
  expect(hostAll(renderer, (props) => props.testID === "batch-progress")).toHaveLength(0);
  await unmountStructure(renderer);
});

test("hard-delete confirmation: pending execution disables cancel, structure stays clean", async () => {
  stubList(1);
  harness.rpcImpls["archived-cleanup.audit"] = async () => auditReport;
  const execution = deferred<any>();
  let repairCalls = 0;
  harness.rpcImpls["archived-cleanup.repair"] = async () => {
    repairCalls += 1;
    if (repairCalls === 1) {
      return consistencyRepairRpc.output.parse({
        dryRun: true,
        results: [
          { category: "ephemeralOrphans", targetId: "shell-1", action: "delete", status: "planned", error: null },
        ],
      });
    }
    return execution.promise;
  };
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "audit-repair-ephemeralOrphans" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(hostAll(renderer, (props) => props.testID === "hard-delete-confirm")).toHaveLength(1);

  // Confirm: execution pending → cancel disabled, structure clean.
  await act(async () => {
    renderer.root.findByProps({ testID: "hard-delete-confirm" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(renderer.root.findByProps({ testID: "hard-delete-cancel" }).props.disabled).toBe(true);

  await act(async () => {
    execution.resolve(
      consistencyRepairRpc.output.parse({
        dryRun: false,
        results: [
          { category: "ephemeralOrphans", targetId: "shell-1", action: "delete", status: "repaired", error: null },
        ],
      }),
    );
  });
  assertCleanStructure(renderer.toJSON());
  await unmountStructure(renderer);
});

test("budget truncation: remainder banner and continuation stay structure clean", async () => {
  stubList(2);
  let cleanupCalls = 0;
  harness.rpcImpls["archived-cleanup.cleanup"] = async () => {
    cleanupCalls += 1;
    if (cleanupCalls === 1) {
      return cleanupArchivedSessions.output.parse({
        results: [
          {
            agentId: "agent-0",
            status: "deleted",
            providerDeleted: true,
            paseoDeleted: true,
            error: null,
            provider: "codex",
            nativeSessionId: "native-agent-0",
          },
        ],
        truncated: true,
        remainingIds: ["agent-1"],
      });
    }
    return cleanupArchivedSessions.output.parse({
      results: [
        {
          agentId: "agent-1",
          status: "deleted",
          providerDeleted: true,
          paseoDeleted: true,
          error: null,
          provider: "codex",
          nativeSessionId: "native-agent-1",
        },
      ],
      truncated: false,
      remainingIds: [],
    });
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

test("per-session delete confirmation: structure clean while confirming and after a rejected cleanup RPC", async () => {
  stubList(2);
  harness.rpcImpls["archived-cleanup.cleanup"] = async () => {
    throw new Error("cleanup rpc down");
  };
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "永久删除 Title 0" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(
    hostAll(renderer, (props) => props.label === "确认永久删除"),
  ).toHaveLength(1);
  await act(async () => {
    renderer.root.findByProps({ label: "确认永久删除" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  expect(harness.toastCalls.some((call) => call.kind === "error" && call.message === "cleanup rpc down")).toBe(true);
  await unmountStructure(renderer);
});

test("compact layout: full scenario structure clean on a phone-sized layout", async () => {
  stubList(3);
  harness.rpcImpls["archived-cleanup.audit"] = async () => auditReport;
  harness.rpcImpls["archived-cleanup.repair"] = async () => repairPreview;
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
  stubList(2);
  harness.rpcImpls["archived-cleanup.audit"] = async () => auditReport;
  const gate = deferred<any>();
  harness.rpcImpls["archived-cleanup.cleanup"] = () => gate.promise;
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));

  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  // Before busy: the audit actions are enabled.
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

  await act(async () => {
    gate.resolve(
      cleanupArchivedSessions.output.parse({
        results: ["agent-0", "agent-1"].map((agentId) => ({
          agentId,
          status: "deleted",
          providerDeleted: true,
          paseoDeleted: true,
          error: null,
          provider: "codex",
          nativeSessionId: `native-${agentId}`,
        })),
        truncated: false,
        remainingIds: [],
      }),
    );
  });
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
  const brainAudit = consistencyAuditRpc.output.parse({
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
  });
  harness.rpcImpls["archived-cleanup.audit"] = async () => brainAudit;
  const execution = deferred<any>();
  let repairCalls = 0;
  harness.rpcImpls["archived-cleanup.repair"] = async () => {
    repairCalls += 1;
    if (repairCalls === 1) {
      return consistencyRepairRpc.output.parse({
        dryRun: true,
        results: [
          {
            category: "ephemeralOrphans",
            targetId: "brain-1",
            action: "删除临时空壳孤儿（brain_orphan）",
            status: "planned",
            error: null,
          },
        ],
      });
    }
    return execution.promise;
  };
  const renderer = await renderStructure(h(ArchivedCleanupScreen, screenProps()));
  await act(async () => {
    renderer.root.findByProps({ accessibilityLabel: "运行一致性体检" }).props.onPress();
  });
  await act(async () => {
    renderer.root.findByProps({ testID: "audit-repair-ephemeralOrphans" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());

  // The confirmation card carries the explicit user-file warning.
  const warning = renderer.root.findByProps({ testID: "brain-orphan-warning" });
  expect(warning.props.error).toContain(".user_uploaded/");
  expect(warning.props.error).toContain("scratch/");
  expect(hostAll(renderer, (props) => props.testID === "brain-orphan-warning")).toHaveLength(1);

  await act(async () => {
    renderer.root.findByProps({ testID: "hard-delete-confirm" }).props.onPress();
  });
  assertCleanStructure(renderer.toJSON());
  await act(async () => {
    execution.resolve(
      consistencyRepairRpc.output.parse({
        dryRun: false,
        results: [
          {
            category: "ephemeralOrphans",
            targetId: "brain-1",
            action: "删除临时空壳孤儿（brain_orphan）",
            status: "repaired",
            error: null,
          },
        ],
      }),
    );
  });
  assertCleanStructure(renderer.toJSON());
  // The results card keeps the warning (action text carries the reason).
  expect(hostAll(renderer, (props) => props.testID === "brain-orphan-warning")).toHaveLength(1);
  await unmountStructure(renderer);
});

test("brain-orphan warning: non-brain ephemeral confirmations carry no brain warning", async () => {
  stubList(1);
  harness.rpcImpls["archived-cleanup.audit"] = async () => auditReport;
  harness.rpcImpls["archived-cleanup.repair"] = async () =>
    consistencyRepairRpc.output.parse({
      dryRun: true,
      results: [
        {
          category: "ephemeralOrphans",
          targetId: "shell-1",
          action: "删除临时空壳孤儿（zero_step_conversation）",
          status: "planned",
          error: null,
        },
      ],
    });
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
