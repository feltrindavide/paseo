import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import * as Clipboard from "expo-clipboard";
import { useMutation } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { TunnelProviderInfo } from "@getpaseo/protocol/tunnels";
import type { DaemonClient } from "@getpaseo/client/internal/daemon-client";
import { useFetchQuery } from "@/data/query";
import { useSessionStore, type WorkspaceDescriptor } from "@/stores/session-store";
import { useHostRuntimeSnapshot } from "@/runtime/host-runtime";
import { useToast } from "@/contexts/toast-api-context";
import {
  resolveWorkspaceScriptLink,
  type WorkspaceScriptLinkTarget,
} from "@/utils/workspace-script-links";

type WorkspaceScript = WorkspaceDescriptor["scripts"][number];

export type TunnelProvidersLoadStatus = "idle" | "loading" | "ready" | "error";

export interface WorkspaceScriptActions {
  serverId?: string;
  start: (scriptName: string) => void;
  stop: (scriptName: string) => void;
  /** Stops the script, then starts it again once the daemon reports it stopped. */
  restart: (scriptName: string) => void;
  copyUrl: (target: WorkspaceScriptLinkTarget) => void;
  resolveLocalLink: (script: WorkspaceScript) => WorkspaceScriptLinkTarget | null;
  isStartPending: boolean;
  isStopPending: boolean;
  supportsTunnels: boolean;
  tunnelProviders: readonly TunnelProviderInfo[];
  tunnelProvidersStatus: TunnelProvidersLoadStatus;
  tunnelProvidersError: string | null;
  loadTunnelProviders: () => void;
  openTunnel: (script: WorkspaceScript, providerId: string) => void;
  closeTunnel: (script: WorkspaceScript) => void;
  isOpeningTunnel: (scriptName: string) => boolean;
  isClosingTunnel: (scriptName: string) => boolean;
  getTunnelError: (scriptName: string) => string | null;
  getTunnelProviderLabel: (providerId: string) => string;
}

export interface UseWorkspaceScriptActionsInput {
  client: Pick<
    DaemonClient,
    | "startWorkspaceScript"
    | "killTerminal"
    | "listTunnelProviders"
    | "openWorkspaceScriptTunnel"
    | "closeWorkspaceScriptTunnel"
  > | null;
  serverId: string;
  workspaceId: string;
  scripts: WorkspaceDescriptor["scripts"];
  onScriptTerminalStarted?: (terminalId: string) => void;
}

const TUNNEL_PROVIDERS_STALE_MS = 15_000;

/**
 * How long a restart stays pending while waiting for the daemon to report the
 * script stopped. After this window the pending restart expires: if the daemon
 * never reports the stopped lifecycle, a later manual stop must not resurrect
 * an auto-start the user no longer asked for.
 */
export const PENDING_RESTART_TTL_MS = 10_000;

/** Pending restarts, keyed by script name; the value is the expiry time (epoch ms). */
export type PendingRestarts = Map<string, number>;

export function addPendingRestart(
  pending: PendingRestarts,
  scriptName: string,
  now: number = Date.now(),
  ttlMs: number = PENDING_RESTART_TTL_MS,
): void {
  pending.set(scriptName, now + ttlMs);
}

export function removePendingRestart(pending: PendingRestarts, scriptName: string): void {
  pending.delete(scriptName);
}

export function pruneExpiredPendingRestarts(
  pending: PendingRestarts,
  now: number = Date.now(),
): void {
  for (const [scriptName, expiresAt] of pending) {
    if (expiresAt <= now) {
      pending.delete(scriptName);
    }
  }
}

export function clearPendingRestarts(pending: PendingRestarts): void {
  pending.clear();
}

/**
 * Drops expired entries, then removes and returns the pending scripts the
 * daemon now reports as not running — the ones the restart effect must start.
 */
export function takePendingRestartsToStart(
  pending: PendingRestarts,
  scripts: readonly { scriptName: string; lifecycle: string }[],
  now: number = Date.now(),
): string[] {
  pruneExpiredPendingRestarts(pending, now);
  const ready: string[] = [];
  for (const script of scripts) {
    if (!pending.has(script.scriptName) || script.lifecycle === "running") continue;
    pending.delete(script.scriptName);
    ready.push(script.scriptName);
  }
  return ready;
}

/**
 * Run, stop, restart, local URL, and on-demand tunnel handling for a workspace's scripts,
 * shared by every surface that lists them.
 *
 * A restart outlives the press that asked for it — the second half waits for the daemon to
 * report the script stopped — so mount this once with the workspace screen and pass its actions to
 * each menu surface. Header placement and menu lifetime must not own pending restarts.
 */
export function useWorkspaceScriptActions({
  client,
  serverId,
  workspaceId,
  scripts,
  onScriptTerminalStarted,
}: UseWorkspaceScriptActionsInput): WorkspaceScriptActions {
  const { t } = useTranslation();
  const toast = useToast();
  const activeConnection = useHostRuntimeSnapshot(serverId)?.activeConnection ?? null;
  // COMPAT(workspaceScriptTunnels): added in v0.19.0, remove gate after 2027-06-01.
  const supportsTunnels = useSessionStore(
    (state) => state.sessions[serverId]?.serverInfo?.features?.workspaceScriptTunnels === true,
  );
  const pendingRestartRef = useRef<PendingRestarts>(new Map());
  const pendingRestartTimersRef = useRef<Map<string, ReturnType<typeof setTimeout>>>(new Map());

  const clearPendingRestart = useCallback((scriptName: string) => {
    const timer = pendingRestartTimersRef.current.get(scriptName);
    if (timer) {
      clearTimeout(timer);
      pendingRestartTimersRef.current.delete(scriptName);
    }
    removePendingRestart(pendingRestartRef.current, scriptName);
  }, []);

  const clearAllPendingRestarts = useCallback(() => {
    for (const timer of pendingRestartTimersRef.current.values()) {
      clearTimeout(timer);
    }
    pendingRestartTimersRef.current.clear();
    clearPendingRestarts(pendingRestartRef.current);
  }, []);

  // A pending restart belongs to the workspace/server/client that asked for it.
  // Switching any of them (or unmounting) drops it instead of letting a later
  // stopped lifecycle in the new context auto-start the script.
  useEffect(() => {
    return clearAllPendingRestarts;
  }, [workspaceId, serverId, client, clearAllPendingRestarts]);
  const [tunnelProvidersRequested, setTunnelProvidersRequested] = useState(false);
  const [openingTunnels, setOpeningTunnels] = useState<ReadonlySet<string>>(() => new Set());
  const [closingTunnels, setClosingTunnels] = useState<ReadonlySet<string>>(() => new Set());
  const [tunnelErrors, setTunnelErrors] = useState<Record<string, string>>({});

  const tunnelProvidersQuery = useFetchQuery({
    queryKey: ["tunnel-providers", serverId],
    dataShape: "list",
    queryFn: async () => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const response = await client.listTunnelProviders();
      return response.providers;
    },
    enabled: supportsTunnels && client !== null && tunnelProvidersRequested,
    staleTimeMs: TUNNEL_PROVIDERS_STALE_MS,
  });

  const tunnelProvidersRequestedRef = useRef(false);
  const tunnelProvidersFetchingRef = useRef(false);
  tunnelProvidersFetchingRef.current = tunnelProvidersQuery.isFetching;
  const tunnelProvidersNeedsRefreshRef = useRef(false);
  tunnelProvidersNeedsRefreshRef.current =
    tunnelProvidersQuery.isStale || tunnelProvidersQuery.isError;

  const refetchTunnelProviders = tunnelProvidersQuery.refetch;
  const loadTunnelProviders = useCallback(() => {
    if (!supportsTunnels || !client) return;
    if (!tunnelProvidersRequestedRef.current) {
      tunnelProvidersRequestedRef.current = true;
      setTunnelProvidersRequested(true);
      return;
    }
    if (!tunnelProvidersFetchingRef.current && tunnelProvidersNeedsRefreshRef.current) {
      void refetchTunnelProviders();
    }
  }, [client, refetchTunnelProviders, supportsTunnels]);

  const startScriptMutation = useMutation({
    mutationFn: async (scriptName: string) => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const result = await client.startWorkspaceScript(workspaceId, scriptName);
      if (result.error) {
        throw new Error(result.error);
      }
      return result;
    },
    onError: (error, scriptName) => {
      toast.show(
        error instanceof Error
          ? error.message
          : t("workspace.scripts.states.startFailed", { scriptName }),
        {
          variant: "error",
        },
      );
    },
    onSuccess: (result) => {
      if (result.terminalId) {
        onScriptTerminalStarted?.(result.terminalId);
      }
    },
  });
  const startScript = startScriptMutation.mutate;

  const stopScriptMutation = useMutation({
    mutationFn: async (scriptName: string) => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const terminalId = scripts.find((s) => s.scriptName === scriptName)?.terminalId;
      if (!terminalId) {
        throw new Error(t("workspace.scripts.states.stopFailed", { scriptName }));
      }
      const result = await client.killTerminal(terminalId);
      if (!result.success) {
        throw new Error(t("workspace.scripts.states.stopFailed", { scriptName }));
      }
    },
    onError: (error, scriptName) => {
      clearPendingRestart(scriptName);
      toast.show(
        error instanceof Error
          ? error.message
          : t("workspace.scripts.states.stopFailed", { scriptName }),
        {
          variant: "error",
        },
      );
    },
  });
  const stopScript = stopScriptMutation.mutate;

  const openTunnelMutation = useMutation({
    mutationFn: async ({ script, providerId }: { script: WorkspaceScript; providerId: string }) => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const result = await client.openWorkspaceScriptTunnel({
        workspaceId,
        scriptName: script.scriptName,
        providerId,
      });
      if (result.error) {
        throw new Error(result.error);
      }
    },
    onMutate: ({ script }) => {
      setOpeningTunnels((prev) => new Set(prev).add(script.scriptName));
      setTunnelErrors((prev) => {
        if (!(script.scriptName in prev)) return prev;
        const next = { ...prev };
        delete next[script.scriptName];
        return next;
      });
    },
    onError: (error, { script }) => {
      const message =
        error instanceof Error
          ? error.message
          : t("workspace.scripts.tunnel.openFailed", { scriptName: script.scriptName });
      setTunnelErrors((prev) => ({ ...prev, [script.scriptName]: message }));
      toast.show(message, { variant: "error" });
    },
    onSettled: (_data, _error, { script }) => {
      setOpeningTunnels((prev) => {
        if (!prev.has(script.scriptName)) return prev;
        const next = new Set(prev);
        next.delete(script.scriptName);
        return next;
      });
    },
  });
  const mutateOpenTunnel = openTunnelMutation.mutate;

  const closeTunnelMutation = useMutation({
    mutationFn: async (script: WorkspaceScript) => {
      if (!client) {
        throw new Error(t("common.errors.daemonClientUnavailable"));
      }
      const result = await client.closeWorkspaceScriptTunnel({
        workspaceId,
        scriptName: script.scriptName,
      });
      if (result.error) {
        throw new Error(result.error);
      }
    },
    onMutate: (script) => {
      setClosingTunnels((prev) => new Set(prev).add(script.scriptName));
      setTunnelErrors((prev) => {
        if (!(script.scriptName in prev)) return prev;
        const next = { ...prev };
        delete next[script.scriptName];
        return next;
      });
    },
    onError: (error, script) => {
      const message =
        error instanceof Error
          ? error.message
          : t("workspace.scripts.tunnel.stopFailed", { scriptName: script.scriptName });
      setTunnelErrors((prev) => ({ ...prev, [script.scriptName]: message }));
      toast.show(message, { variant: "error" });
    },
    onSettled: (_data, _error, script) => {
      setClosingTunnels((prev) => {
        if (!prev.has(script.scriptName)) return prev;
        const next = new Set(prev);
        next.delete(script.scriptName);
        return next;
      });
    },
  });
  const mutateCloseTunnel = closeTunnelMutation.mutate;

  // Restart = kill the script terminal, then start again once the daemon
  // reports the script as stopped (it tears the runtime entry down on exit).
  // Entries past their TTL are pruned here as well as by their expiry timer,
  // so a stopped lifecycle that arrives late never starts the script.
  useEffect(() => {
    const ready = takePendingRestartsToStart(pendingRestartRef.current, scripts);
    for (const scriptName of ready) {
      const timer = pendingRestartTimersRef.current.get(scriptName);
      if (timer) {
        clearTimeout(timer);
        pendingRestartTimersRef.current.delete(scriptName);
      }
      startScript(scriptName);
    }
  }, [scripts, startScript]);

  // Clear inline tunnel errors once a script stops or its tunnel recovers.
  useEffect(() => {
    setTunnelErrors((prev) => {
      const keys = Object.keys(prev);
      if (keys.length === 0) return prev;
      let changed = false;
      const next = { ...prev };
      for (const scriptName of keys) {
        const script = scripts.find((entry) => entry.scriptName === scriptName);
        if (!script || script.lifecycle !== "running" || script.tunnel?.state === "ready") {
          delete next[scriptName];
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [scripts]);

  const restart = useCallback(
    (scriptName: string) => {
      const pending = pendingRestartRef.current;
      const existingTimer = pendingRestartTimersRef.current.get(scriptName);
      if (existingTimer) {
        clearTimeout(existingTimer);
      }
      addPendingRestart(pending, scriptName);
      const timer = setTimeout(() => {
        pendingRestartTimersRef.current.delete(scriptName);
        pending.delete(scriptName);
      }, PENDING_RESTART_TTL_MS);
      pendingRestartTimersRef.current.set(scriptName, timer);
      stopScript(scriptName);
    },
    [stopScript],
  );

  const copyUrl = useCallback(
    (target: WorkspaceScriptLinkTarget) => {
      void Clipboard.setStringAsync(target.url);
      toast.copied(target.label);
    },
    [toast],
  );

  const resolveLocalLink = useCallback(
    (script: WorkspaceScript): WorkspaceScriptLinkTarget | null =>
      resolveWorkspaceScriptLink({ script, activeConnection }),
    [activeConnection],
  );

  const openTunnel = useCallback(
    (script: WorkspaceScript, providerId: string) => {
      mutateOpenTunnel({ script, providerId });
    },
    [mutateOpenTunnel],
  );

  const closeTunnel = useCallback(
    (script: WorkspaceScript) => {
      mutateCloseTunnel(script);
    },
    [mutateCloseTunnel],
  );

  const isOpeningTunnel = useCallback(
    (scriptName: string) => openingTunnels.has(scriptName),
    [openingTunnels],
  );

  const isClosingTunnel = useCallback(
    (scriptName: string) => closingTunnels.has(scriptName),
    [closingTunnels],
  );

  const getTunnelError = useCallback(
    (scriptName: string) => tunnelErrors[scriptName] ?? null,
    [tunnelErrors],
  );

  const tunnelProviders = tunnelProvidersQuery.data ?? EMPTY_PROVIDERS;
  const tunnelProvidersStatus = resolveTunnelProvidersStatus({
    requested: tunnelProvidersRequested,
    isPending: tunnelProvidersQuery.isPending,
    isError: tunnelProvidersQuery.isError,
  });
  const tunnelProvidersError = resolveTunnelProvidersError({
    isError: tunnelProvidersQuery.isError,
    error: tunnelProvidersQuery.error,
    fallback: t("workspace.scripts.tunnel.providersLoadFailed"),
  });

  const getTunnelProviderLabel = useCallback(
    (providerId: string) =>
      tunnelProviders.find((provider) => provider.id === providerId)?.label ?? providerId,
    [tunnelProviders],
  );

  return useMemo(
    () => ({
      serverId,
      start: startScript,
      stop: stopScript,
      restart,
      copyUrl,
      resolveLocalLink,
      isStartPending: startScriptMutation.isPending,
      isStopPending: stopScriptMutation.isPending,
      supportsTunnels,
      tunnelProviders,
      tunnelProvidersStatus,
      tunnelProvidersError,
      loadTunnelProviders,
      openTunnel,
      closeTunnel,
      isOpeningTunnel,
      isClosingTunnel,
      getTunnelError,
      getTunnelProviderLabel,
    }),
    [
      serverId,
      startScript,
      stopScript,
      restart,
      copyUrl,
      resolveLocalLink,
      startScriptMutation.isPending,
      stopScriptMutation.isPending,
      supportsTunnels,
      tunnelProviders,
      tunnelProvidersStatus,
      tunnelProvidersError,
      loadTunnelProviders,
      openTunnel,
      closeTunnel,
      isOpeningTunnel,
      isClosingTunnel,
      getTunnelError,
      getTunnelProviderLabel,
    ],
  );
}

function resolveTunnelProvidersStatus({
  requested,
  isPending,
  isError,
}: {
  requested: boolean;
  isPending: boolean;
  isError: boolean;
}): TunnelProvidersLoadStatus {
  if (!requested) return "idle";
  if (isPending) return "loading";
  if (isError) return "error";
  return "ready";
}

function resolveTunnelProvidersError({
  isError,
  error,
  fallback,
}: {
  isError: boolean;
  error: unknown;
  fallback: string;
}): string | null {
  if (!isError) return null;
  return error instanceof Error ? error.message : fallback;
}

const EMPTY_PROVIDERS: readonly TunnelProviderInfo[] = [];
