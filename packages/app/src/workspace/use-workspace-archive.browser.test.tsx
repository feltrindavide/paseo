import React, { act, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import type { WorkspaceArchiveWarning } from "@getpaseo/protocol/messages";
import { clearWorkspaceArchivePending } from "@/contexts/session-workspace-upserts";
import { CoreRegistriesProvider } from "@/core-actions/testing";
import { ToastProvider } from "@/contexts/toast-context";
import { defaultHostAppearance } from "@/hosts/appearance";
import { i18n } from "@/i18n/i18next";
import { getHostRuntimeStore, type HostRuntimeController } from "@/runtime/host-runtime";
import { useSessionStore, type Agent, type WorkspaceDescriptor } from "@/stores/session-store";
import { seedSessionWorkspaces } from "@/test/seed-session";
import { TURN_LIVENESS_IDLE, type TurnLiveness } from "@/timeline/turn-liveness";
import type { HostProfile } from "@/types/host-connection";
import { useWorkspaceArchive } from "@/workspace/use-workspace-archive";

beforeEach(() => {
  vi.stubGlobal("React", React);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});

const SERVER_ID = "srv-archive-hook";
const WORKSPACE_ID = "ws-archive-1";

function makeHost(): HostProfile {
  const now = "2026-12-10T00:00:00.000Z";
  return {
    serverId: SERVER_ID,
    label: "Local",
    appearance: defaultHostAppearance(),
    lifecycle: {},
    connections: [],
    preferredConnectionId: null,
    createdAt: now,
    updatedAt: now,
  };
}

function makeWorkspace(input: {
  workspaceKind: WorkspaceDescriptor["workspaceKind"];
  diffStat?: WorkspaceDescriptor["diffStat"];
}): WorkspaceDescriptor {
  return {
    createdAt: null,
    lastUserMessageAt: null,
    id: WORKSPACE_ID,
    projectId: "prj-1",
    projectDisplayName: "paseo",
    projectRootPath: "/repo/paseo",
    workspaceDirectory: "/repo/paseo/ws-1",
    projectKind: "git",
    workspaceKind: input.workspaceKind,
    name: "feature-branch",
    status: "done",
    statusEnteredAt: null,
    archivingAt: null,
    diffStat: input.diffStat ?? null,
    scripts: [],
  };
}

function makeAgent(input: { id: string; status?: Agent["status"]; turn?: TurnLiveness }): Agent {
  const now = new Date("2026-12-10T00:00:00.000Z");
  return {
    serverId: SERVER_ID,
    id: input.id,
    provider: "codex",
    status: input.status ?? "idle",
    turn:
      input.turn ??
      (input.status === "running"
        ? { phase: "open", turnId: "turn-1", startedAt: now, cancellationRequestId: null }
        : TURN_LIVENESS_IDLE),
    createdAt: now,
    updatedAt: now,
    lastUserMessageAt: null,
    lastActivityAt: now,
    capabilities: {
      supportsStreaming: true,
      supportsSessionPersistence: true,
      supportsDynamicModes: false,
      supportsMcpServers: false,
      supportsReasoningStream: false,
      supportsToolInvocations: true,
    },
    currentModeId: null,
    availableModes: [],
    pendingPermissions: [],
    persistence: null,
    title: null,
    cwd: "/repo/paseo/ws-1",
    workspaceId: WORKSPACE_ID,
    model: null,
    parentAgentId: null,
    labels: {},
  };
}

function Providers({ children }: { children: ReactNode }) {
  return (
    <I18nextProvider i18n={i18n}>
      <CoreRegistriesProvider>
        <ToastProvider>{children}</ToastProvider>
      </CoreRegistriesProvider>
    </I18nextProvider>
  );
}

const mounted: Array<{ root: Root; container: HTMLDivElement }> = [];

afterEach(() => {
  vi.restoreAllMocks();
  for (const entry of mounted.splice(0)) {
    act(() => entry.root.unmount());
    entry.container.remove();
  }
  clearWorkspaceArchivePending({ serverId: SERVER_ID, workspaceId: WORKSPACE_ID });
  act(() => {
    const runtime = getHostRuntimeStore() as unknown as {
      setHostsAndSync: (hosts: HostProfile[]) => void;
    };
    runtime.setHostsAndSync([]);
    useSessionStore.getState().clearSession(SERVER_ID);
  });
});

type ArchivePayload = Awaited<ReturnType<DaemonClient["archiveWorkspace"]>>;

const ARCHIVED: ArchivePayload = {
  requestId: "req-1",
  workspaceId: WORKSPACE_ID,
  archivedAt: "2026-12-10T00:00:00.000Z",
  error: null,
};

function blocked(warnings: WorkspaceArchiveWarning[]): ArchivePayload {
  return {
    requestId: "req-1",
    workspaceId: WORKSPACE_ID,
    archivedAt: null,
    error: warnings[0]!.message,
    warnings,
  };
}

async function mountArchiveHook(input: {
  workspaceKind: WorkspaceDescriptor["workspaceKind"];
  diffStat?: WorkspaceDescriptor["diffStat"];
  isDirty?: boolean;
  aheadOfOrigin?: number;
  agents?: Agent[];
  /** The host checks archives itself and answers inspect with these warnings. */
  hostWarnings?: WorkspaceArchiveWarning[];
  /** The host's answers to successive archive requests. Defaults to archived. */
  archiveResponses?: ArchivePayload[];
}) {
  const archiveResponses = [...(input.archiveResponses ?? [])];
  const archiveWorkspace = vi.fn(
    async (_workspaceId: string, _requestId?: string, _options?: { force?: boolean }) =>
      archiveResponses.shift() ?? ARCHIVED,
  );
  const inspectWorkspaceArchive = vi.fn(async (workspaceIds: readonly string[]) => ({
    requestId: "inspect-1",
    error: null,
    results: workspaceIds.map((workspaceId) => ({
      workspaceId,
      warnings: input.hostWarnings ?? [],
      error: null,
    })),
  }));
  const getCheckoutStatus = vi.fn(async () => ({
    cwd: "/repo/paseo/ws-1",
    requestId: "git-1",
    isGit: true,
    isPaseoOwnedWorktree: input.workspaceKind === "worktree",
    repoRoot: "/repo/paseo/ws-1",
    currentBranch: "feature-branch",
    isDirty: input.isDirty ?? false,
    baseRef: "main",
    aheadBehind: { ahead: input.aheadOfOrigin ?? 0, behind: 0 },
    aheadOfOrigin: input.aheadOfOrigin ?? 0,
    behindOfOrigin: 0,
    hasRemote: true,
    remoteUrl: "git@example.com:me/paseo.git",
    error: null,
  }));
  const client = {
    isConnected: true,
    getLastServerInfoMessage: () => null,
    supportsBackgroundWorkspaces: () => false,
    on: () => () => {},
    subscribeRawMessages: () => () => {},
    observeEvents: () => ({ subscribe: () => () => {}, release: async () => {} }),
    archiveWorkspace,
    undoWorkspaceArchive: vi.fn(async () => {}),
    getCheckoutStatus,
    inspectWorkspaceArchive,
  } as unknown as DaemonClient;

  const workspace = makeWorkspace({
    workspaceKind: input.workspaceKind,
    diffStat: input.diffStat,
  });

  const runtime = getHostRuntimeStore() as unknown as {
    setHostsAndSync: (hosts: HostProfile[]) => void;
    controllers: Map<string, HostRuntimeController>;
  };

  act(() => {
    runtime.setHostsAndSync([makeHost()]);
    const controller = runtime.controllers.get(SERVER_ID) as unknown as {
      updateSnapshot: (patch: Record<string, unknown>) => void;
    };
    controller?.updateSnapshot({ connectionStatus: "online", client });
    useSessionStore.getState().initializeSession(SERVER_ID, client, 1);
    useSessionStore.getState().updateSessionServerInfo(SERVER_ID, {
      serverId: SERVER_ID,
      hostname: "localhost",
      version: "0.21.0",
      features: {
        workspaceArchiveUndo: true,
        ...(input.hostWarnings ? { workspaceArchiveWarnings: true } : {}),
      },
    });
    seedSessionWorkspaces(SERVER_ID, new Map([[workspace.id, workspace]]));
    useSessionStore
      .getState()
      .setAgents(SERVER_ID, new Map((input.agents ?? []).map((agent) => [agent.id, agent])));
  });

  const onArchiveStarted = vi.fn();
  let trigger!: () => void;

  function Harness() {
    const controller = useWorkspaceArchive({
      serverId: SERVER_ID,
      workspaceId: WORKSPACE_ID,
      workspaceKind: input.workspaceKind,
      workspaceDirectory: workspace.workspaceDirectory,
      name: workspace.name,
      diffStat: workspace.diffStat,
      onArchiveStarted,
    });
    trigger = controller.archive;
    return null;
  }

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(
      <Providers>
        <Harness />
      </Providers>,
    );
  });
  mounted.push({ root, container });

  return {
    trigger: () => trigger(),
    archiveWorkspace,
    inspectWorkspaceArchive,
    getCheckoutStatus,
    onArchiveStarted,
    isListed: () =>
      useSessionStore.getState().sessions[SERVER_ID]?.workspaces.has(WORKSPACE_ID) === true,
  };
}

describe("useWorkspaceArchive running-agent confirmations", () => {
  it("archives an idle local-directory workspace without prompting", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    const { trigger, archiveWorkspace, onArchiveStarted } = await mountArchiveHook({
      workspaceKind: "local_checkout",
      agents: [makeAgent({ id: "a-idle", status: "idle" })],
    });

    await act(async () => {
      trigger();
    });

    expect(confirmSpy).not.toHaveBeenCalled();
    await expect.poll(() => archiveWorkspace.mock.calls.length).toBe(1);
    expect(onArchiveStarted).toHaveBeenCalledTimes(1);
  });

  it("prompts for a local-directory workspace with a running agent and aborts when canceled", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { trigger, archiveWorkspace, onArchiveStarted } = await mountArchiveHook({
      workspaceKind: "local_checkout",
      agents: [makeAgent({ id: "a-run", status: "running" })],
    });

    await act(async () => {
      trigger();
    });

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0]?.[0]).toContain('Archive "feature-branch"?');
    expect(confirmSpy.mock.calls[0]?.[0]).toContain("1 running agent will be stopped");
    expect(archiveWorkspace).not.toHaveBeenCalled();
    expect(onArchiveStarted).not.toHaveBeenCalled();
  });

  it("archives a local-directory workspace with a running agent when confirmed", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { trigger, archiveWorkspace, onArchiveStarted } = await mountArchiveHook({
      workspaceKind: "local_checkout",
      agents: [makeAgent({ id: "a-run", status: "running" })],
    });

    await act(async () => {
      trigger();
    });

    expect(confirmSpy).toHaveBeenCalledTimes(1);
    await expect.poll(() => archiveWorkspace.mock.calls.length).toBe(1);
    expect(onArchiveStarted).toHaveBeenCalledTimes(1);
  });

  it("prompts for a clean worktree when an agent is running", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const { trigger, archiveWorkspace } = await mountArchiveHook({
      workspaceKind: "worktree",
      isDirty: false,
      aheadOfOrigin: 0,
      agents: [makeAgent({ id: "a-run", status: "running" })],
    });

    await act(async () => {
      trigger();
    });

    await expect.poll(() => confirmSpy.mock.calls.length).toBe(1);
    expect(confirmSpy.mock.calls[0]?.[0]).toContain("1 running agent will be stopped");
    expect(archiveWorkspace).not.toHaveBeenCalled();
  });

  it("combines git risk and running-agent warnings into a single dialog for a dirty worktree", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const { trigger, archiveWorkspace } = await mountArchiveHook({
      workspaceKind: "worktree",
      isDirty: true,
      aheadOfOrigin: 2,
      diffStat: { additions: 5, deletions: 1 },
      agents: [
        makeAgent({ id: "a-1", status: "running" }),
        makeAgent({ id: "a-2", status: "running" }),
      ],
    });

    await act(async () => {
      trigger();
    });

    await expect.poll(() => archiveWorkspace.mock.calls.length).toBe(1);
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const message = confirmSpy.mock.calls[0]?.[0] ?? "";
    expect(archiveWorkspace.mock.calls[0]).toEqual([WORKSPACE_ID, undefined, { force: true }]);
    expect(message).toContain("Uncommitted changes (5 added lines, 1 deleted line)");
    expect(message).toContain("2 unpushed commits");
    expect(message).toContain("2 running agents will be stopped");
  });
});

const DIRTY_WORKTREE: WorkspaceArchiveWarning = {
  code: "worktree.uncommitted_changes",
  params: { files: 3, additions: 5, deletions: 1 },
  message: "3 files have uncommitted changes that will be deleted.",
};
const PLUGIN_WARNING: WorkspaceArchiveWarning = {
  code: "container.running",
  message: "Container api-dev is running and will be stopped.",
  plugin: { id: "docker", name: "Docker" },
};

describe("useWorkspaceArchive on a host that checks archives", () => {
  it("archives without asking when the host finds nothing to lose", async () => {
    const confirmSpy = vi.spyOn(window, "confirm");
    const hook = await mountArchiveHook({
      workspaceKind: "worktree",
      isDirty: true,
      hostWarnings: [],
      agents: [makeAgent({ id: "a-run", status: "running" })],
    });

    await act(async () => {
      hook.trigger();
    });

    await expect.poll(() => hook.archiveWorkspace.mock.calls.length).toBe(1);
    expect({
      confirms: confirmSpy.mock.calls.length,
      inspected: hook.inspectWorkspaceArchive.mock.calls,
      checkoutStatusReads: hook.getCheckoutStatus.mock.calls.length,
      archive: hook.archiveWorkspace.mock.calls[0],
    }).toEqual({
      confirms: 0,
      inspected: [[[WORKSPACE_ID]]],
      checkoutStatusReads: 0,
      archive: [WORKSPACE_ID],
    });
  });

  it("lists the host's warnings and changes nothing when canceled", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const hook = await mountArchiveHook({
      workspaceKind: "local_checkout",
      hostWarnings: [DIRTY_WORKTREE, PLUGIN_WARNING],
    });

    await act(async () => {
      hook.trigger();
    });

    await expect.poll(() => confirmSpy.mock.calls.length).toBe(1);
    expect({
      message: confirmSpy.mock.calls[0]?.[0],
      archives: hook.archiveWorkspace.mock.calls.length,
      archiveStarted: hook.onArchiveStarted.mock.calls.length,
      listed: hook.isListed(),
    }).toEqual({
      message: [
        'Archive "feature-branch"?',
        "",
        "3 uncommitted files will be permanently deleted (5 added lines, 1 deleted line)",
        "Docker: Container api-dev is running and will be stopped.",
      ].join("\n"),
      archives: 0,
      archiveStarted: 0,
      listed: true,
    });
  });

  it("forces the archive once the user confirms the host's warnings", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const hook = await mountArchiveHook({
      workspaceKind: "worktree",
      hostWarnings: [DIRTY_WORKTREE],
    });

    await act(async () => {
      hook.trigger();
    });

    await expect.poll(() => hook.archiveWorkspace.mock.calls.length).toBe(1);
    expect(hook.archiveWorkspace.mock.calls[0]).toEqual([WORKSPACE_ID, undefined, { force: true }]);
  });

  it("puts the row back and asks again when the host blocks an archive that inspected clean", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(true);
    const hook = await mountArchiveHook({
      workspaceKind: "worktree",
      hostWarnings: [],
      archiveResponses: [blocked([DIRTY_WORKTREE])],
    });

    await act(async () => {
      hook.trigger();
    });

    await expect.poll(() => hook.archiveWorkspace.mock.calls.length).toBe(2);
    expect({
      message: confirmSpy.mock.calls[0]?.[0],
      archives: hook.archiveWorkspace.mock.calls,
    }).toEqual({
      message: [
        'Archive "feature-branch"?',
        "",
        "3 uncommitted files will be permanently deleted (5 added lines, 1 deleted line)",
      ].join("\n"),
      archives: [[WORKSPACE_ID], [WORKSPACE_ID, undefined, { force: true }]],
    });
  });

  it("keeps the row when the user cancels the warnings from a blocked archive", async () => {
    const confirmSpy = vi.spyOn(window, "confirm").mockReturnValue(false);
    const hook = await mountArchiveHook({
      workspaceKind: "worktree",
      hostWarnings: [],
      archiveResponses: [blocked([DIRTY_WORKTREE])],
    });

    await act(async () => {
      hook.trigger();
    });

    await expect.poll(() => confirmSpy.mock.calls.length).toBe(1);
    expect({
      archives: hook.archiveWorkspace.mock.calls.length,
      listed: hook.isListed(),
      errorToast: document.body.textContent?.includes(DIRTY_WORKTREE.message),
    }).toEqual({ archives: 1, listed: true, errorToast: false });
  });

  it("says on the toast when the host archived but could not remove the directory", async () => {
    const hook = await mountArchiveHook({
      workspaceKind: "worktree",
      hostWarnings: [],
      archiveResponses: [
        { ...ARCHIVED, directoryLeftBehind: { path: "/repo/paseo/ws-1", reason: "EBUSY" } },
      ],
    });

    await act(async () => {
      hook.trigger();
    });

    await expect
      .poll(() => document.body.textContent ?? "")
      .toContain("Workspace archived. Its folder is still on disk: /repo/paseo/ws-1");
  });
});

describe("useWorkspaceArchive on a host that does not check archives", () => {
  it("keeps the app's own git check and never asks the host to inspect", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    const hook = await mountArchiveHook({ workspaceKind: "worktree", isDirty: true });

    await act(async () => {
      hook.trigger();
    });

    await expect.poll(() => hook.archiveWorkspace.mock.calls.length).toBe(1);
    expect({
      inspected: hook.inspectWorkspaceArchive.mock.calls.length,
      checkoutStatusReads: hook.getCheckoutStatus.mock.calls.length,
    }).toEqual({ inspected: 0, checkoutStatusReads: 1 });
  });
});
