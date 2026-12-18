import type { MachineProject } from "@mex/hub-contracts/machine";
import { useState, type ReactNode } from "react";
import { Link, useSearchParams } from "react-router-dom";
import { CheckoutField } from "./knowledge-fields";
import { dashboardPath } from "./routes";
import styles from "./knowledge-tools.module.css";

export type KnowledgeToolsScope = { project?: MachineProject; projects: readonly MachineProject[] };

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
    {!project && !projects.length ? <>
      <p>{page === "rules" ? "Add a repo to see its rule files." : "Add a repo to preview its brief."}</p>
      <Link to={dashboardPath("setup") + suffix}>Add a repo</Link>
    </> : !project ? <>
      <p>{page === "rules" ? "Which repo’s rule files do you want to see?" : "Which repo do you want to preview a brief for?"}</p>
      <ul className={styles.repos}>{projects.map(({ id, name }) => <li key={id}>
        <Link to={dashboardPath(page, id) + suffix}>{name}</Link>
      </li>)}</ul>
    </> : !checkout ? <p>Open a checkout of this repo in MEX to continue.</p> : <>
      {checkouts.length > 1 && <div className={styles.checkout}>
        <CheckoutField onChange={setSelected} path={checkout.path} paths={checkouts.map(({ path }) => path)} />
      </div>}
      {children(checkout.path, project.id)}
    </>}
  </div>;
}
