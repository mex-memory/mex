import { useQueries, useQueryClient } from "@tanstack/react-query";
import type { MachineDeepAgentId, MachineDeepOffer, MachineSetupLearning } from "@mex/hub-contracts/machine";
import { HubProblemError } from "./api";
import type { ControlConnection } from "./data";
import { retryKnowledgeBusy } from "./knowledge-write-state";
import { setupActions } from "./setup-api";
import type { SetupPreview } from "./types";

export function useDeepOffers(repoIds: string[], agent: MachineDeepAgentId | undefined, live?: ControlConnection, preview?: SetupPreview) {
  const csrf = live?.csrfToken ?? "";
  const client = useQueryClient();
  const metadata = useQueries({ queries: repoIds.map(repoId => ({
    queryKey: ["deep-offer", repoId],
    queryFn: ({ signal }: { signal: AbortSignal }): Promise<MachineDeepOffer> => {
      if (!preview) return setupActions(repoId, csrf).offer(signal);
      const repo = preview.data.repos.find(row => row.repoId === repoId);
      return Promise.resolve({
        revision: "0".repeat(64), preferred: "claude-code",
        agents: [{ id: "claude-code", name: "Claude Code" }, { id: "codex", name: "Codex" }],
        run: repo?.steps.find(step => step.kind === "learn-deeper" && step.state !== "cancelled")?.jobId,
        blocked: repo?.learnDeeper?.state === "unavailable" ? repo.learnDeeper.reason : undefined,
      });
    },
    refetchInterval: (query: { state: { data?: MachineDeepOffer } }) => query.state.data?.preparing ? 2_000 : false as const,
    staleTime: 10_000, retry: false, networkMode: "always" as const,
  })) });
  const agents = metadata.find(row => row.data)?.data?.agents ?? [];
  const preferred = metadata[0]?.data?.preferred;
  const selected = agent ?? agents.find(row => !row.reason && row.id === preferred)?.id ?? agents.find(row => !row.reason)?.id;
  const canUse = agents.some(row => row.id === selected && !row.reason);
  const quotes = useQueries({ queries: repoIds.map((repoId, index) => {
    const current = metadata[index]?.data;
    return {
      queryKey: ["setup-quote", repoId, current?.revision, selected],
      enabled: !!selected && canUse && !!current && !current.blocked && !current.run,
      queryFn: ({ signal }: { signal: AbortSignal }): Promise<MachineSetupLearning> => {
        if (preview) {
          const offer = preview.data.repos.find(row => row.repoId === repoId)?.learnDeeper;
          if (offer?.state === "offered") return Promise.resolve({ state: "offered", quote: {
            ...offer.quote, agent: selected === "codex" ? "Codex" : "Claude Code",
          } });
          return Promise.resolve(offer ?? { state: "unavailable", reason: "Deep analysis is unavailable for this repository." });
        }
        const key = crypto.randomUUID();
        return retryKnowledgeBusy(() => setupActions(repoId, csrf).quote(current!.revision, selected!, key, signal)).catch(error => {
          // A scan can finish while the user switches agents. Re-read the revision
          // for this checkout so the next quote uses it. Never submit approval here.
          if (error instanceof HubProblemError && error.status === 409 && !signal.aborted) {
            void client.invalidateQueries({ queryKey: ["deep-offer", repoId], exact: true });
          }
          throw error;
        });
      },
      refetchInterval: (query: { state: { data?: MachineSetupLearning; status: string } }) =>
        query.state.data?.state === "unavailable" && query.state.data.retry || query.state.status === "error" ? 10_000
          // The analysis approval expires after five minutes. Renew it while the page is open so Start still works.
          : query.state.data?.state === "offered" && !preview ? 4 * 60_000 : false as const,
      staleTime: 4 * 60_000, retry: false, networkMode: "always" as const,
    };
  }) });
  return { agents, selected, metadata, quotes };
}
