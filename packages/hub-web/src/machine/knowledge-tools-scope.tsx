import type { MachineProject } from "@mex/hub-contracts/machine";
import { ChevronRight, FolderGit2 } from "lucide-react";
import { useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CheckoutField } from "./knowledge-fields";
import { dashboardPath } from "./routes";
import styles from "./knowledge-tools.module.css";

export type KnowledgeToolsScope = { project?: MachineProject; projects: readonly MachineProject[] };

const emptyText = {
  share: "Add a repo to share personal notes with your team.",
  rules: "Add a repo to see its rule files.",
  brief: "Add a repo to preview its brief.",
};

const pickerText = {
  share: ["Share notes with your team", "Choose a repo to review personal notes and prepare a local Git branch. Nothing is pushed until you open a pull request."],
  rules: ["Agent rule files", "Choose a repo to compare its written instructions with the rules your agents receive."],
  brief: ["Session brief", "Choose a repo to see what an agent receives when a session starts."],
};

export function KnowledgeRepoPicker({ projects, page, suffix }: {
  projects: KnowledgeToolsScope["projects"];
  page: keyof typeof pickerText;
  suffix: string;
}) {
  const [title, description] = pickerText[page];
  return <section className={styles.picker}>
    <h2>{title}</h2>
    {projects.length ? <>
      <p>{description}</p>
      <ul className={styles.repos} aria-label="Choose a repo" role="list">
        {projects.map(({ id, name, checkouts }) => {
          const current = checkouts.find(c => c.exists && c.state === "on") ?? checkouts.find(c => c.exists);
          return <li key={id}>
            <Link aria-label={name} to={dashboardPath(page, id) + suffix}>
              <FolderGit2 aria-hidden />
              <span><strong dir="auto">{name}</strong><small title={current?.path}>{current?.path ?? "Checkout unavailable"}</small></span>
              <ChevronRight aria-hidden />
            </Link>
          </li>;
        })}
      </ul>
    </> : <>
      <p>{emptyText[page]}</p>
      <Link to={dashboardPath("setup") + suffix}>Add a repo</Link>
    </>}
  </section>;
}

export function KnowledgeToolScope({ project, projects, page, children }: KnowledgeToolsScope & {
  page: "rules" | "brief";
  children: (checkout: string, repoId: string) => ReactNode;
}) {
  const [params] = useSearchParams();
  const [selected, setSelected] = useState<string>();
  const checkouts = project?.checkouts.filter(checkout => checkout.exists) ?? [];
  const checkout = checkouts.find(({ path }) => path === selected) ?? checkouts.find(({ state }) => state === "on") ?? checkouts[0];
  const fixture = params.get("fixture");
  const suffix = fixture ? "?" + new URLSearchParams({ fixture }) : "";
  return <div className={styles.page}>
    {!project ? <KnowledgeRepoPicker page={page} projects={projects} suffix={suffix} /> : !checkout ? <p>Open a checkout of this repo in mex to continue.</p> : <>
      {checkouts.length > 1 && <div className={styles.checkout}>
        <CheckoutField onChange={setSelected} path={checkout.path} paths={checkouts.map(({ path }) => path)} />
      </div>}
      {children(checkout.path, project.id)}
    </>}
  </div>;
}
