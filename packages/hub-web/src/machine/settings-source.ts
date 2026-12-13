import { useEffect, useState } from "react";
import { HubProblemError } from "./api";
import { useSettings, useSettingChange, useSignOut, type ControlConnection } from "./data";
import { knowledgeSaveError, useKnowledgeWrite } from "./knowledge-write-state";
import type { MachineSettings, SettingsPreview, SettingsWrite } from "./types";

export type SettingChange = Exclude<SettingsWrite, { type: "signOut" }>;

/** The revision the page saw, so a newer value from the terminal or another tab is never overwritten. */
export function expectedRevision(settings: MachineSettings, write: SettingChange): string | undefined {
  const repo = "repoId" in write && write.repoId ? settings.repos.find(entry => entry.id === write.repoId) : undefined;
  switch (write.type) {
    case "globalPower": return settings.everywhere.revision;
    case "capture": return repo ? repo.capture.revision : settings.capture.revision;
    case "checkoutPower": return settings.repos.flatMap(entry => entry.checkouts).find(checkout => checkout.path === write.path)?.revision;
    case "sharing": return repo?.sharing.revision;
    case "telemetry": return settings.telemetry.revision;
    case "repoPower": return repo?.power.revision;
    case "alwaysOn": return repo?.alwaysOn.revision;
    case "weeklyRefresh": return repo?.weeklyRefresh.revision;
    case "deepAgent": return repo?.deepAgent.revision;
    case "background": return settings.general.background.revision;
    case "learnFromTyping": return settings.general.learnFromTyping.revision;
    case "aiLimit": return settings.general.aiLimit.revision;
    case "agentMemory": return settings.privacy.agentMemory.revision;
    case "hintExpiry": return settings.privacy.hintExpiry.revision;
  }
}

/** The connected page's settings, written through the same request as every other tab. */
export function useLiveSettings(live: ControlConnection | undefined) {
  const query = useSettings(live?.events ?? "open", Boolean(live));
  const change = useSettingChange(live ?? { events: "open", csrfToken: "", reportDataError: () => {} });
  const signOut = useSignOut(live ?? { events: "open", csrfToken: "", reportDataError: () => {} });
  const reportDataError = live?.reportDataError;
  useEffect(() => { if (query.error) reportDataError?.(query.error); }, [query.error, reportDataError]);
  const settings = query.data?.settings;
  const preview: SettingsPreview | undefined = settings && {
    settings,
    write: (request, onRetry = () => {}) => {
      if (request.type === "signOut") return signOut(request.scope).then(() => ({}), () => ({}));
      const revision = expectedRevision(settings, request);
      if (!revision) throw new Error("Reload the page; this setting changed.");
      return change({ change: request, revision, onRetry });
    },
  };
  return {
    preview, issue: query.data?.issue, updating: Boolean(query.data?.updatingSince),
    readOnly: Boolean(query.data?.issue?.startsWith("record.db schema version ")),
    load: { loading: !settings && !query.isError && !query.data?.issue, error: query.isError, retry: () => void query.refetch() },
  };
}

export interface SettingsEdits {
  disabled?: boolean;
  save: (target: string, request: SettingChange) => void;
  savedFor: (target: string) => number | undefined;
  error: string;
  status?: string;
  pending: boolean;
}

/** Each change saves at once; its row says "Saved", and a refused value gets its plain message. */
export function useSettingsEdits(preview: SettingsPreview, readOnly?: boolean): SettingsEdits {
  const [feedback, setFeedback] = useState<{ target: string; count: number } | null>(null);
  const [error, setError] = useState("");
  const saving = useKnowledgeWrite();
  return {
    disabled: readOnly || saving.pending,
    pending: saving.pending,
    status: saving.status,
    error,
    save: (target, request) => {
      if (readOnly) return;
      setError("");
      void saving.run(retry => Promise.resolve().then(async () => { await preview.write(request, retry); }),
        () => setFeedback(current => ({ target, count: (current?.count ?? 0) + 1 })),
        failure => setError(failure instanceof HubProblemError ? knowledgeSaveError(failure, "Couldn’t save the setting. Try again.")
          : failure instanceof Error && failure.message ? failure.message : "Couldn’t save the setting. Try again."));
    },
    savedFor: target => feedback?.target === target ? feedback.count : undefined,
  };
}
