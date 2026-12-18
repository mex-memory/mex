import { Check, CircleDashed, CircleHelp, CircleX, TriangleAlert } from "lucide-react";
import type { KnowledgeStatus } from "./types";
import shared from "./machine.module.css";

export const knowledgeStatuses = [
  { key: "upToDate", slug: "up-to-date", label: "Up to date", help: "The code matched at the last check.", color: "var(--chart-up-to-date)", Icon: Check },
  { key: "codeChanged", slug: "code-changed", label: "Code changed", help: "The code changed. Review the source to see if the guidance still applies.", color: "var(--chart-code-changed)", Icon: TriangleAlert },
  { key: "outOfDate", slug: "out-of-date", label: "Out of date", help: "The check failed. mex keeps this guidance out of agent sessions.", color: "var(--chart-out-of-date)", Icon: CircleX },
  { key: "notChecked", slug: "not-checked", label: "Not checked", help: "mex hasn’t verified this against the code. Open the item for details.", color: "var(--chart-not-checked)", Icon: CircleDashed },
] as const;

export const proposalStatus = {
  key: "proposed", slug: "proposed", label: "Needs your input", Icon: CircleHelp,
  help: "Open a suggestion to use it, edit it or dismiss it. Your agents won’t receive it until you approve it.",
} as const;

export function KnowledgeStatusLabel({ status, className, iconOnly }: { status: KnowledgeStatus | "proposed"; className?: string; iconOnly?: boolean }) {
  const { Icon, label, help } = status === "proposed" ? proposalStatus : knowledgeStatuses.find(({ key }) => key === status)!;
  return <span className={className} data-knowledge-status={status} title={help}><Icon aria-hidden="true" />{iconOnly ? <span className={shared.srOnly}>{label}</span> : label}</span>;
}
