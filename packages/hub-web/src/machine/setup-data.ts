import { useEffect, useState } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import type { MachineDeepAgentId, MachineDeepOffer, MachineSetupLearning, MachineRepoSetup, MachineSetupQuestion, MachineSetupSnapshot, MachineSetupStep } from "@mex/hub-contracts/machine";
import { HubProblemError } from "./api";
import { queryOptions, type ControlConnection } from "./data";
import { knowledgeSaveError, retryKnowledgeBusy, useKnowledgeWrite } from "./knowledge-write-state";
import { chooseRepoActions, getSetup, setupActions } from "./setup-api";
import type { SetupControls, SetupPreview } from "./types";

export function useLiveSetup({ events, csrfToken, reportDataError }: ControlConnection, repoId?: string) {
  const client = useQueryClient();
  const key = ["setup", repoId] as const;
  const query = useQuery({
    queryKey: key, queryFn: ({ signal }) => getSetup(repoId, signal),
    ...queryOptions(events), placeholderData: undefined, refetchIntervalInBackground: false,
  });
  const raw = query.data?.repo;
  const api = setupActions(repoId ?? "", csrfToken);
  useEffect(() => { if (query.error) reportDataError(query.error); }, [query.error, reportDataError]);

  const write = useKnowledgeWrite();
  const [feedback, setFeedback] = useState<string>();
  const [answered, setAnswered] = useState<{ checkout: string; questions: MachineSetupQuestion[] }>();
  const waiting = raw?.questions ?? [];
  const outcomes = raw && answered?.checkout === raw.checkout ? answered.questions : [];
  const repo = raw && { ...raw, questions: [
    ...waiting.filter(({ id }) => !outcomes.some(question => question.id === id)), ...outcomes,
  ] };

  function updateRepo(update: (value: MachineRepoSetup) => MachineRepoSetup) {
    client.setQueryData<MachineSetupSnapshot>(key, current => current?.repo && current.repo.checkout === raw?.checkout
      ? { ...current, repo: update(current.repo) } : current);
    void client.invalidateQueries({ queryKey: ["setup"], exact: false }, { cancelRefetch: false });
  }

  function apply<T>(save: (key: string) => Promise<T>, done: (result: T) => void) {
    setFeedback(undefined);
    const request = crypto.randomUUID();
    void write.run(onRetry => retryKnowledgeBusy(() => save(request), onRetry), done, error => {
      reportDataError(error);
      setFeedback(knowledgeSaveError(error, "Couldn’t save. Try again."));
      if (error instanceof HubProblemError && error.status === 409) {
        void client.invalidateQueries({ queryKey: key });
      }
    });
  }

  function stepSaved(step: MachineSetupStep) {
    updateRepo(value => value.steps.some(({ jobId }) => jobId === step.jobId)
      ? { ...value, steps: value.steps.map(current => current.jobId === step.jobId ? step : current) }
      : { ...value, steps: [...value.steps, step], offerRevision: undefined, learnDeeper: undefined });
    void client.invalidateQueries({ queryKey: ["jobs"] });
  }

  function questionsSaved(result: { questions: MachineSetupQuestion[] }) {
    if (raw) setAnswered({ checkout: raw.checkout, questions: [...outcomes, ...result.questions] });
    updateRepo(value => ({ ...value, questions: value.questions.filter(q => !result.questions.some(({ id }) => id === q.id)) }));
  }

  const controls: SetupControls = {
    changeStep(id, action) {
      const revision = raw?.steps.find(({ jobId }) => jobId === id)?.revision;
      if (revision) apply(key => api.step(id, action, revision, key), stepSaved);
    },
    replyToQuestion(_repo, id, choice) {
      const revision = waiting.find(q => q.id === id)?.revision;
      if (revision && (choice === "1" || choice === "2" || choice === "3" || choice === "skip")) {
        apply(key => api.answer({ action: "answer", question: { id, revision }, choice }, key), questionsSaved);
      }
    },
    skipQuestions() {
      const questions = waiting.flatMap(({ id, revision }) => revision && !outcomes.some(q => q.id === id) ? [{ id, revision }] : []);
      if (questions.length) apply(key => api.answer({ action: "skipAll", questions }, key), questionsSaved);
    },
  };
  function rerun(withoutGit: boolean) {
    if (!raw || raw.missingCheckout || raw.repoId !== repoId) return;
    const selection = { path: raw.checkout, rerunFor: raw.repoId, ...(withoutGit && { withoutGit }) };
    apply(requestId => chooseRepoActions(csrfToken).start({ requestId, repos: [selection] }), result => {
      const item = result.repos[0];
      if (item?.outcome !== "queued") setFeedback(item?.reason ?? "Couldn’t start setup. Try again.");
      void client.invalidateQueries({ queryKey: ["setup"] });
      void client.invalidateQueries({ queryKey: ["jobs"] });
    });
  }
  return { query, repo, controls, rerun, pending: write.pending, feedback: write.status ?? feedback };
}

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
            ...offer.quote, revision: "1".repeat(64), agent: selected === "codex" ? "Codex" : "Claude Code",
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
