/**
 * @vitest-environment jsdom
 */
import { i18n as testI18n } from "@/i18n/i18next";
import React, { type ReactElement, type ReactNode } from "react";
import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { WorkspaceScriptPayload } from "@getpaseo/protocol/messages";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ToastApiProvider } from "@/contexts/toast-api-context";
import { PENDING_RESTART_TTL_MS, useWorkspaceScriptActions } from "./use-workspace-script-actions";

void testI18n;

const { startWorkspaceScriptMock, killTerminalMock } = vi.hoisted(() => ({
  startWorkspaceScriptMock: vi.fn(async () => ({
    terminalId: "terminal-script-1",
    requestId: "start-1",
    workspaceId: "workspace-1",
    scriptName: "dev",
    error: null,
  })),
  killTerminalMock: vi.fn(async () => ({
    terminalId: "terminal-script-1",
    success: true,
    requestId: "request-1",
  })),
}));

vi.hoisted(() => {
  (globalThis as unknown as { __DEV__: boolean }).__DEV__ = false;
});

vi.mock("@/runtime/host-runtime", () => ({
  useHostRuntimeSnapshot: () => ({ activeConnection: null }),
}));

vi.mock("@/stores/session-store", () => ({
  useSessionStore: <T,>(
    selector: (state: {
      sessions: Record<
        string,
        { serverInfo?: { features?: { workspaceScriptTunnels?: boolean } } }
      >;
    }) => T,
  ) =>
    selector({
      sessions: {
        "test-server": {
          serverInfo: { features: { workspaceScriptTunnels: false } },
        },
      },
    }),
}));

const testToast = { show: vi.fn(() => () => {}), error: vi.fn(), copied: vi.fn() };

const scriptClient = {
  startWorkspaceScript: startWorkspaceScriptMock,
  killTerminal: killTerminalMock,
  listTunnelProviders: vi.fn(async () => ({ requestId: "req-providers", providers: [] })),
  openWorkspaceScriptTunnel: vi.fn(async () => ({
    requestId: "req-open",
    workspaceId: "workspace-1",
    error: null,
  })),
  closeWorkspaceScriptTunnel: vi.fn(async () => ({
    requestId: "req-close",
    workspaceId: "workspace-1",
    error: null,
  })),
};

function script(
  input: Partial<WorkspaceScriptPayload> & Pick<WorkspaceScriptPayload, "scriptName">,
): WorkspaceScriptPayload {
  return {
    scriptName: input.scriptName,
    type: input.type ?? "script",
    hostname: input.hostname ?? input.scriptName,
    port: input.port ?? null,
    localProxyUrl: input.localProxyUrl ?? null,
    publicProxyUrl: input.publicProxyUrl ?? null,
    proxyUrl: input.proxyUrl ?? null,
    tunnel: input.tunnel ?? null,
    lifecycle: input.lifecycle ?? "stopped",
    health: input.health ?? null,
    exitCode: input.exitCode ?? null,
    terminalId: input.terminalId ?? null,
  };
}

const runningDev = script({
  scriptName: "dev",
  lifecycle: "running",
  terminalId: "terminal-script-1",
});
const stoppedDev = script({
  scriptName: "dev",
  lifecycle: "stopped",
  exitCode: 0,
  terminalId: "terminal-script-1",
});

interface HookProps {
  workspaceId: string;
  serverId: string;
  client: typeof scriptClient | null;
  scripts: WorkspaceScriptPayload[];
}

function createWrapper(): { wrapper: (props: { children: ReactNode }) => ReactElement } {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return {
    wrapper: ({ children }: { children: ReactNode }) => (
      <QueryClientProvider client={queryClient}>
        <ToastApiProvider api={testToast}>{children}</ToastApiProvider>
      </QueryClientProvider>
    ),
  };
}

function renderActions(initialProps: HookProps) {
  return renderHook((props: HookProps) => useWorkspaceScriptActions(props), {
    ...createWrapper(),
    initialProps,
  });
}

describe("useWorkspaceScriptActions pending restart", () => {
  beforeEach(() => {
    vi.stubGlobal("React", React);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    startWorkspaceScriptMock.mockClear();
    killTerminalMock.mockClear();
    killTerminalMock.mockResolvedValue({
      terminalId: "terminal-script-1",
      success: true,
      requestId: "request-1",
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("starts the script once when a restart's stopped lifecycle arrives within the window", async () => {
    vi.useFakeTimers();
    const { result, rerender } = renderActions({
      client: scriptClient,
      serverId: "test-server",
      workspaceId: "workspace-1",
      scripts: [runningDev],
    });

    await act(async () => {
      result.current.restart("dev");
    });
    expect(killTerminalMock).toHaveBeenCalledWith("terminal-script-1");
    expect(startWorkspaceScriptMock).not.toHaveBeenCalled();

    await act(async () => {
      rerender({
        client: scriptClient,
        serverId: "test-server",
        workspaceId: "workspace-1",
        scripts: [stoppedDev],
      });
    });

    expect(startWorkspaceScriptMock).toHaveBeenCalledTimes(1);
    expect(startWorkspaceScriptMock).toHaveBeenCalledWith("workspace-1", "dev");

    await act(async () => {
      rerender({
        client: scriptClient,
        serverId: "test-server",
        workspaceId: "workspace-1",
        scripts: [stoppedDev],
      });
    });
    expect(startWorkspaceScriptMock).toHaveBeenCalledTimes(1);
  });

  it("does not auto-start after the pending restart window expires", async () => {
    vi.useFakeTimers();
    const { result, rerender } = renderActions({
      client: scriptClient,
      serverId: "test-server",
      workspaceId: "workspace-1",
      scripts: [runningDev],
    });

    await act(async () => {
      result.current.restart("dev");
    });
    expect(killTerminalMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      vi.advanceTimersByTime(PENDING_RESTART_TTL_MS + 1);
    });

    await act(async () => {
      rerender({
        client: scriptClient,
        serverId: "test-server",
        workspaceId: "workspace-1",
        scripts: [stoppedDev],
      });
    });
    expect(startWorkspaceScriptMock).not.toHaveBeenCalled();

    // A later manual stop must not resurrect the expired restart.
    await act(async () => {
      rerender({
        client: scriptClient,
        serverId: "test-server",
        workspaceId: "workspace-1",
        scripts: [runningDev],
      });
    });
    await act(async () => {
      result.current.stop("dev");
    });
    expect(killTerminalMock).toHaveBeenCalledTimes(2);

    await act(async () => {
      rerender({
        client: scriptClient,
        serverId: "test-server",
        workspaceId: "workspace-1",
        scripts: [stoppedDev],
      });
    });
    expect(startWorkspaceScriptMock).not.toHaveBeenCalled();
  });

  it("drops a pending restart when the workspace changes", async () => {
    vi.useFakeTimers();
    const { result, rerender } = renderActions({
      client: scriptClient,
      serverId: "test-server",
      workspaceId: "workspace-1",
      scripts: [runningDev],
    });

    await act(async () => {
      result.current.restart("dev");
    });

    await act(async () => {
      rerender({
        client: scriptClient,
        serverId: "test-server",
        workspaceId: "workspace-2",
        scripts: [runningDev],
      });
    });
    await act(async () => {
      rerender({
        client: scriptClient,
        serverId: "test-server",
        workspaceId: "workspace-2",
        scripts: [stoppedDev],
      });
    });

    expect(startWorkspaceScriptMock).not.toHaveBeenCalled();
  });

  it("drops a pending restart when the server changes", async () => {
    vi.useFakeTimers();
    const { result, rerender } = renderActions({
      client: scriptClient,
      serverId: "test-server",
      workspaceId: "workspace-1",
      scripts: [runningDev],
    });

    await act(async () => {
      result.current.restart("dev");
    });

    await act(async () => {
      rerender({
        client: scriptClient,
        serverId: "other-server",
        workspaceId: "workspace-1",
        scripts: [runningDev],
      });
    });
    await act(async () => {
      rerender({
        client: scriptClient,
        serverId: "other-server",
        workspaceId: "workspace-1",
        scripts: [stoppedDev],
      });
    });

    expect(startWorkspaceScriptMock).not.toHaveBeenCalled();
  });

  it("drops a pending restart when the stop fails", async () => {
    killTerminalMock.mockResolvedValueOnce({
      terminalId: "terminal-script-1",
      success: false,
      requestId: "request-1",
    });
    const { result, rerender } = renderActions({
      client: scriptClient,
      serverId: "test-server",
      workspaceId: "workspace-1",
      scripts: [runningDev],
    });

    await act(async () => {
      result.current.restart("dev");
    });
    expect(killTerminalMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      rerender({
        client: scriptClient,
        serverId: "test-server",
        workspaceId: "workspace-1",
        scripts: [stoppedDev],
      });
    });

    expect(startWorkspaceScriptMock).not.toHaveBeenCalled();
  });
});
