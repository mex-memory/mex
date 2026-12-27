import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type MouseEvent, type ReactNode } from "react";
import type { MachineProject } from "@mex/hub-contracts/machine";
import { ArrowLeft, ArrowRight, BookOpen, CircleHelp, LockKeyhole, Plus, Search, Users } from "lucide-react";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router-dom";
import { Button } from "../components/primitives/button";
import { Input } from "../components/primitives/input";
import { NativeSelect, NativeSelectOption } from "../components/primitives/native-select";
import { CodeText } from "./CodeText";
import { HubProblemError } from "./api";
import type { HubEventState } from "./data";
import { proposalSearch } from "./deep-analysis-links";
import { useForgotten, useKnowledgeActions, useKnowledgeItem, useKnowledgeLanding, useKnowledgePage } from "./knowledge-data";
import { KnowledgeAddDialog } from "./KnowledgeAddDialog";
import { KnowledgeBriefPage } from "./KnowledgeBrief";
import { KnowledgeDate, KnowledgeDetailPanel } from "./KnowledgeDetail";
import { KnowledgeAreaGrid, KnowledgeGrouping, KnowledgeKindGrid, kindCopy } from "./KnowledgeGroups";
import { KnowledgeRules } from "./KnowledgeRules";
import { audienceLabels, kindLabels, knowledgeSourceLabels, scopeLabel } from "./knowledge-labels";
import { KnowledgeStatusLabel, knowledgeStatuses, proposalStatus } from "./KnowledgeStatus";
import { dashboardPath } from "./routes";
import type { ForgottenItem, KnowledgeActions, KnowledgeDetail, KnowledgeFilters, KnowledgeItem, KnowledgeLandingData, KnowledgePreview, KnowledgeStatusCounts } from "./types";
import type { PageLoad } from "./ui";
import styles from "./knowledge.module.css";
import shared from "./machine.module.css";

const number = new Intl.NumberFormat();
const filterNames = ["q", "kind", "audience", "status", "repo", "area", "source", "trial"] as const;
type FilterName = typeof filterNames[number];

const narrowLayout = "(max-width: 1023px)";
function subscribeToLayout(listener: () => void) {
  const media = window.matchMedia(narrowLayout);
  media.addEventListener("change", listener);
  return () => media.removeEventListener("change", listener);
}
const isNarrow = () => window.matchMedia(narrowLayout).matches;

interface KnowledgeScope {
  project?: MachineProject;
  projects: readonly MachineProject[];
  tabs?: ReactNode;
  renderHeader?: (title: React.Ref<HTMLHeadingElement>, action: ReactNode) => ReactNode;
}

export interface KnowledgeConnection {
  events: HubEventState;
  csrfToken: string;
  reportDataError: (error: unknown) => void;
}

type KnowledgePageProps = KnowledgeScope & ({ knowledge: KnowledgePreview; live?: undefined } | {
  knowledge?: undefined;
  live: KnowledgeConnection;
});

interface KnowledgeView {
  items: KnowledgeItem[];
  total: number;
  /** Out-of-date items that match the search but are left out, as mex recall leaves them out. */
  heldBack?: number;
  counts: KnowledgeStatusCounts;
  updating?: string;
  partial?: KnowledgeLandingData["partial"];
  landing?: KnowledgeLandingData;
  areas: KnowledgeLandingData["groups"]["byArea"];
  detail?: KnowledgeDetail;
  detailMissing?: boolean;
  detailLoad?: PageLoad;
  forgotten: readonly ForgottenItem[];
  forgottenCount?: number;
  load?: PageLoad;
  loadMore?: () => void;
  fetching?: boolean;
}

const emptyCounts = (): KnowledgeStatusCounts => ({ upToDate: 0, limited: 0, codeChanged: 0, outOfDate: 0, notChecked: 0, noCheck: 0 });

interface FilterOption {
  value: string;
  label: string;
  optionLabel?: string;
  display?: ReactNode;
}

const kindOptions = Object.entries(kindLabels).map(([value, label]) => ({ value, label }));
const audienceOptions = Object.entries(audienceLabels).filter(([value]) => value !== "hint").map(([value, label]) => ({ value, label }));
const statusSymbols = { upToDate: "✓", limited: "◐", codeChanged: "⚠", outOfDate: "⊗", notChecked: "◌", noCheck: "—" };
const sourceOptions = Object.entries(knowledgeSourceLabels).map(([value, label]) => ({ value, label }));
const statusOptions: readonly FilterOption[] = [
  ...knowledgeStatuses.map(({ key, slug, label }) => ({
    value: slug, label, optionLabel: `${statusSymbols[key]} ${label}`,
    display: <KnowledgeStatusLabel className={styles.status} status={key} />,
  })),
  { value: proposalStatus.slug, label: proposalStatus.label, display: <KnowledgeStatusLabel className={styles.status} status="proposed" /> },
];

function FilterMenu({ label, all, value, choices, onSelect }: {
  label: string;
  all: string;
  value?: string;
  choices: readonly FilterOption[];
  onSelect: (value: string) => void;
}) {
  const selected = choices.find((choice) => choice.value === value);
  return (
    <div className={styles.filter} data-active={Boolean(selected)}>
      <span aria-hidden="true">{selected?.display ?? selected?.label ?? label}</span>
      <NativeSelect aria-label={label} className={styles.filterSelect} onChange={(event) => onSelect(event.target.value)} value={selected?.value ?? ""}>
        <NativeSelectOption value="">{all}</NativeSelectOption>
        {choices.map((choice) => (
          <NativeSelectOption key={choice.value} value={choice.value}>{choice.optionLabel ?? choice.label}</NativeSelectOption>
        ))}
      </NativeSelect>
    </div>
  );
}

function RefreshingItems() {
  return <span className={styles.updating} role="status">Refreshing saved items and check results…</span>;
}

function KnowledgeSummary({ counts, total, browseHref, onToggle, breakdown, updating }: {
  updating?: string;
  counts: KnowledgeStatusCounts;
  total: number;
  browseHref?: string;
  breakdown?: KnowledgeLandingData["breakdown"];
  onToggle: (status: string) => void;
}) {
  return (
    <section aria-label="Knowledge status totals" className={styles.summary}>
      <div className={styles.summaryTop}>
        <p><strong>{number.format(total)}</strong> {total === 1 ? "item" : "items"}</p>
        {breakdown && <span className={styles.breakdown}>{[
          breakdown.personal && number.format(breakdown.personal) + " personal",
          breakdown.team && number.format(breakdown.team) + " team",
          breakdown.trial && number.format(breakdown.trial) + " temporary",
        ].filter(Boolean).join(" · ")}</span>}
        {browseHref && total > 0 && (
          <Link className={shared.textLink} to={browseHref}>View all items <ArrowRight aria-hidden="true" /></Link>
        )}
      </div>
      <ul aria-label="Filter by knowledge status" className={styles.legend} role="list">
        {knowledgeStatuses.map(({ key, slug, label, color }, index) => counts[key] > 0 && (
          <li key={key}>
            <button onClick={() => onToggle(slug)} type="button">
              <span className={styles.segment} aria-hidden="true" title={`${label} · ${number.format(counts[key])}`}
                style={{
                  insetInlineStart: 100 * knowledgeStatuses.slice(0, index).reduce((sum, status) => sum + counts[status.key], 0) / total + "%",
                  width: 100 * counts[key] / total + "%", backgroundColor: color,
                }} />
              <KnowledgeStatusLabel className={styles.status} status={key} />
              <strong>{number.format(counts[key])}</strong>
            </button>
          </li>
        ))}
      </ul>
      <div className={styles.checkInfo}>
        <details>
          <summary>When does mex check the code?</summary>
          <p>mex runs available checks after setup and Deep analysis. When you save a personal note here, mex looks for code references and checks what it can. It checks again when a connected agent starts a session and rechecks affected items when the agent reads or edits files. Refreshing this list only loads saved results.</p>
        </details>
        {updating && <RefreshingItems />}
      </div>
      {counts.outOfDate > 0 && <p className={styles.statusHelp}>mex holds back out-of-date items until you fix or retire them.</p>}
    </section>
  );
}

function KnowledgeRow({ item, href, repo, active }: { item: KnowledgeItem; href: string; repo?: string; active: boolean }) {
  const origin = item.origin ?? (item.audience === "hint" ? "memory" : item.audience === "team" ? "reviews" : "notes");
  return (
    <tr data-selected={active}>
      <td>
        <Link aria-current={active ? "page" : undefined} className={styles.itemLink} data-item-key={item.key} to={href}><CodeText text={item.oneLine} /></Link>
        <div className={styles.itemMeta}>
          {knowledgeSourceLabels[origin]}{repo && <> · {repo}</>}
          {item.trial && <span className={styles.trialTag}>{item.status === "upToDate" || item.status === "limited" ? "Live" : "Temporary"}</span>}
        </div>
      </td>
      <td><KnowledgeStatusLabel className={styles.status} status={item.proposal ? "proposed" : item.status} /></td>
      {!item.proposal && <>
        <td><span className={styles.audience} data-team={item.audience === "team"}>
          {item.audience === "team" ? <Users aria-hidden /> : <LockKeyhole aria-hidden />}{audienceLabels[item.audience]}
        </span></td>
        <td className={styles.given}>{number.format(item.givenIn7Days ?? 0)}<span className={styles.givenLabel}> given in 7 days</span></td>
      </>}
    </tr>
  );
}

function KnowledgeLoad({ load, label }: { load: PageLoad; label: string }) {
  if (load.loading) return <p className={shared.pageState} role="status">Loading {label}…</p>;
  if (!load.error) return null;
  return <div className={shared.pageState}>
    <p role="status">Couldn’t load {label}.</p>
    <Button onClick={load.retry} size="sm" type="button" variant="outline">Retry</Button>
  </div>;
}

function KnowledgePartial({ partial, repoNames }: { partial: KnowledgeView["partial"]; repoNames: ReadonlyMap<string, string> }) {
  if (!partial?.length) return null;
  return <div role="status" className={shared.muted}>
    {partial.map(({ repoId, note }) => <p key={(repoId ?? "") + note}>{repoId && repoNames.has(repoId) && `${repoNames.get(repoId)} · `}{note}</p>)}
  </div>;
}

function ForgottenView({ items, repoNames, backHref, titleRef, load, loadMore, fetching, partial, restore }: {
  items: readonly ForgottenItem[];
  repoNames: ReadonlyMap<string, string>;
  backHref: string;
  titleRef: React.Ref<HTMLHeadingElement>;
  load?: PageLoad;
  loadMore?: () => void;
  fetching?: boolean;
  partial?: KnowledgeView["partial"];
  restore?: (item: ForgottenItem, onRetry: () => void) => Promise<void>;
}) {
  const { hash } = useLocation();
  const table = useRef<HTMLTableElement>(null);
  const focused = useRef("");
  const [restoring, setRestoring] = useState<{ key: string; status?: string; error?: string }>();
  useEffect(() => {
    if (hash === focused.current) return;
    const row = Array.from(table.current?.tBodies[0]?.rows ?? []).find(({ id }) => "#" + encodeURIComponent(id) === hash);
    if (row) {
      row.focus();
      focused.current = hash;
    } else {
      focused.current = "";
    }
  }, [hash, items]);

  return (
    <div className={styles.page}>
      <Link className={`${shared.textLink} ${styles.back}`} to={backHref}><ArrowLeft aria-hidden="true" /> Knowledge</Link>
      <header className={styles.forgottenHeader}>
        <h2 ref={titleRef} tabIndex={-1}>Forgotten or dropped</h2>
        <p className={shared.muted}>Agents no longer receive these items.{items.some(item => item.restorable) && " You can restore dropped items when a copy is available."}</p>
      </header>
      {load && <KnowledgeLoad label="forgotten or dropped items" load={load} />}
      <KnowledgePartial partial={partial} repoNames={repoNames} />
      {items.length ? (
        <div className={styles.listCard}>
          <table aria-label="Forgotten or dropped items" className={styles.forgottenTable} ref={table}>
            <thead><tr><th scope="col">Item</th><th scope="col">When</th><th scope="col">Repo</th><th scope="col">What happened</th></tr></thead>
            <tbody>
              {items.map((item) => {
                const { id, repoId, audience, at, reason, disposition, oneLine, restorable } = item;
                const key = `${repoId}:${audience}:${id}`;
                const busy = restoring?.key === key && !restoring.error;
                return (
                  <tr id={key} key={key} tabIndex={-1}>
                    <th scope="row">{oneLine ? <CodeText text={oneLine} /> : <code>{id}</code>}</th>
                    <td><KnowledgeDate at={at} /></td>
                    <td>{repoNames.get(repoId) ?? "Unknown repo"}</td>
                    <td>
                      <strong>{disposition === "dropped" ? "Dropped" : "Forgotten"}</strong>{reason && <p>{reason}</p>}
                      {restorable && restore && <div className={styles.forgottenAction}>
                        <Button size="sm" type="button" variant="outline" disabled={!!restoring && !restoring.error} title={busy ? "Restoring this item…" : undefined}
                          aria-label={`Restore ${oneLine ?? id}`}
                          onClick={() => {
                            setRestoring({ key });
                            void restore(item, () => setRestoring({ key, status: "mex is busy, retrying…" })).then(() => setRestoring(undefined), (error: unknown) => setRestoring({
                              key, error: error instanceof HubProblemError && error.problem?.detail || "Couldn’t restore it. Try again.",
                            }));
                          }}>{busy ? "Restoring…" : "Restore"}</Button>
                        {restoring?.key === key && restoring.status && !restoring.error && <span role="status">{restoring.status}</span>}
                        {restoring?.key === key && restoring.error && <p role="alert">{restoring.error}</p>}
                      </div>}
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      ) : !load?.loading && !load?.error && <p className={`${styles.listCard} ${styles.emptyForgotten}`}>No forgotten or dropped items.</p>}
      {loadMore && (
        <div className={styles.paging}>
          <Button disabled={fetching} onClick={loadMore} title={fetching ? "Loading more items…" : undefined} size="sm" type="button" variant="outline">Load more</Button>
        </div>
      )}
    </div>
  );
}

function useKnowledgeRoute({ project, projects }: KnowledgeScope) {
  const entryKey = useParams().entryKey?.replace(":personal:", ":onlyYou:");
  const [params] = useSearchParams();
  const hasFilters = filterNames.some((name) => params.get(name)?.trim());
  const showList = Boolean(entryKey || params.get("view") === "list" || hasFilters);
  const statusParam = params.get("status");
  const activeStatus = statusParam === proposalStatus.slug ? proposalStatus : knowledgeStatuses.find(({ slug }) => slug === statusParam);
  const audience = activeStatus === proposalStatus ? null : params.get("audience");
  const q = params.get("q") ?? "";
  const filters: KnowledgeFilters = {
    scopeId: project?.id,
    repoId: project ? undefined : projects.find(({ id }) => id === params.get("repo"))?.id,
    kind: kindOptions.find(({ value }) => value === params.get("kind"))?.value as KnowledgeFilters["kind"],
    audience: audienceOptions.find(({ value }) => value === (audience === "personal" ? "onlyYou" : audience))?.value as KnowledgeFilters["audience"],
    status: activeStatus?.key,
    source: sourceOptions.find(({ value }) => value === params.get("source"))?.value as KnowledgeFilters["source"],
    trial: activeStatus !== proposalStatus && params.get("trial") === "true" || undefined,
    area: params.get("area") || undefined,
    query: q.slice(0, 256),
  };
  return { entryKey, params, showList, hasFilters, activeStatus, filters, q };
}

type KnowledgeRoute = ReturnType<typeof useKnowledgeRoute>;

function KnowledgeBrowser({ project, projects, tabs, renderHeader, route, view, knowledge, live }: KnowledgeScope & {
  route: KnowledgeRoute;
  view: KnowledgeView;
  knowledge: KnowledgeActions | KnowledgePreview;
  live?: boolean;
}) {
  const { entryKey, params, showList, filters, activeStatus, q } = route;
  const statusFilter = activeStatus?.slug;
  const proposals = statusFilter === "proposed";
  const { items, landing, detail, forgotten, load, detailLoad } = view;
  const narrow = useSyncExternalStore(subscribeToLayout, isNarrow);
  const navigate = useNavigate();
  // Let the original request finish, but never take the reader away from a newer route.
  const location = useLocation();
  const activeLocation = useRef<typeof location | null>(location);
  useLayoutEffect(() => {
    activeLocation.current = location;
    return () => { activeLocation.current = null; };
  }, [location]);
  const basePath = dashboardPath("knowledge", project?.id);
  const itemsPath = dashboardPath("items", project?.id);
  const linkTo = (path: string, query = params) => `${path}${query.size ? `?${query}` : ""}`;
  const landingParams = new URLSearchParams(params);
  landingParams.delete("reviewForShare");
  const listHref = linkTo(basePath, landingParams);
  filterNames.forEach((name) => landingParams.delete(name));
  landingParams.delete("view");
  const allKnowledgeHref = linkTo(basePath, landingParams);
  const browseParams = new URLSearchParams(landingParams);
  browseParams.set("view", "list");
  const browseHref = linkTo(itemsPath, browseParams);
  const grouping = params.get("view") === "area" ? "area" : "kind";
  const [query, setQuery] = useState(q);
  const writtenQuery = useRef<string | null>(null);
  const [notice, setNotice] = useState("");
  const [addOpen, setAddOpen] = useState(false);
  const [addSession, setAddSession] = useState(0);
  const addTrigger = useRef<HTMLButtonElement | null>(null);
  const areaOptions = filters.area ? [...new Set([
    ...view.areas.map(({ pattern }) => pattern), filters.area,
  ])].map((value) => ({ value, label: scopeLabel([value]) })) : [];
  const total = Object.values(view.counts).reduce((sum, count) => sum + count, 0);
  const repoNames = new Map(projects.map(({ id, name }) => [id, name]));
  const now = new Date();
  const isForgotten = entryKey === "forgotten";
  const title = useRef<HTMLHeadingElement>(null);
  const detailTitle = useRef<HTMLHeadingElement>(null);
  const browser = useRef<HTMLDivElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const previousKey = useRef<string | undefined>(undefined);
  const focusedDetail = useRef<string | undefined>(undefined);
  const previousList = useRef(showList);
  const firstNewRow = useRef<number | null>(null);

  useLayoutEffect(() => {
    if (entryKey && entryKey !== previousKey.current && (narrow || !previousList.current)) document.scrollingElement?.scrollTo(0, 0);
    const focusKey = view.detailMissing ? entryKey + ":missing" : entryKey;
    if (entryKey && detailTitle.current && focusedDetail.current !== focusKey) {
      focusedDetail.current = focusKey;
      detailTitle.current.focus({ preventScroll: true });
    } else if (!entryKey && !browser.current?.contains(document.activeElement)) {
      const row = Array.from(browser.current?.querySelectorAll<HTMLAnchorElement>("[data-item-key]") ?? [])
        .find((link) => link.dataset.itemKey === previousKey.current);
      (row ?? title.current)?.focus();
    }
    if (!entryKey) focusedDetail.current = undefined;
    previousKey.current = entryKey;
    previousList.current = showList;
  }, [entryKey, detail?.key, detailLoad?.loading, detailLoad?.error, showList, narrow, view.detailMissing]);

  useLayoutEffect(() => {
    if (firstNewRow.current !== null) {
      browser.current?.querySelectorAll<HTMLAnchorElement>("[data-item-key]")[firstNewRow.current]?.focus();
      firstNewRow.current = null;
    }
  }, [items.length]);

  useEffect(() => {
    if (writtenQuery.current !== q) setQuery(q);
    writtenQuery.current = null;
  }, [q]);
  useEffect(() => {
    const search = query.trim();
    if (search === q || isForgotten) return;
    const timer = window.setTimeout(() => {
      const next = new URLSearchParams(params);
      if (search) next.set("q", search);
      else next.delete("q");
      writtenQuery.current = search;
      navigate({ pathname: basePath, search: next.toString() }, { replace: true });
    }, 200);
    return () => window.clearTimeout(timer);
  }, [basePath, isForgotten, navigate, params, q, query]);

  function changeFilter(name: FilterName, value: string) {
    const next = new URLSearchParams(params);
    const search = query.trim();
    if (search) next.set("q", search);
    else next.delete("q");
    if (name === "status" && value === "proposed") {
      next.delete("trial");
      next.delete("audience");
    }
    if (value) next.set(name, value);
    else next.delete(name);
    if (!filterNames.some((filter) => next.has(filter))) next.set("view", "list");
    navigate(linkTo(basePath, next));
  }

  function clearFilters() {
    setQuery("");
    searchInput.current?.focus();
    navigate(browseHref);
  }

  function itemHref(item: KnowledgeItem, query = params) {
    return linkTo(`${itemsPath}/${encodeURIComponent(item.key)}`, query);
  }

  function startAdd(event: MouseEvent<HTMLButtonElement>) {
    addTrigger.current = event.currentTarget;
    setAddSession((session) => session + 1);
    setAddOpen(true);
  }

  const addButton = <Button aria-haspopup="dialog" className={styles.addButton} onClick={startAdd} type="button"><Plus aria-hidden="true" /> Add a note</Button>;
  const header = renderHeader?.(title, projects.length ? addButton : null) ?? <header className={styles.header}>
    <h1 className={shared.pageTitle} ref={title} tabIndex={-1}>Knowledge</h1>
    {projects.length > 0 && addButton}
  </header>;
  const addDialog = <KnowledgeAddDialog
    finalFocus={() => addTrigger.current?.isConnected ? addTrigger.current : false}
    key={addSession}
    onClose={() => setAddOpen(false)}
    onSave={async (request, onRetry) => {
      const { item } = await knowledge.createNote(request, onRetry);
      setAddOpen(false);
      if (activeLocation.current !== location) return;
      setQuery("");
      addTrigger.current = null;
      navigate(itemHref(item, showList ? browseParams : params));
    }}
    open={addOpen}
    preferredRepo={filters.repoId}
    project={project}
    projects={projects}
  />;

  if (isForgotten) return <div className={styles.page}>
    {header}
    {tabs}
    <ForgottenView backHref={allKnowledgeHref} fetching={view.fetching} items={forgotten} load={load} loadMore={view.loadMore}
      partial={view.partial} repoNames={repoNames} titleRef={detailTitle}
      restore={knowledge.restoreItem && (async (item, onRetry) => {
        const reply = await knowledge.restoreItem!({ key: `${item.repoId}:${item.audience}:${item.id}` }, onRetry);
        if (reply.type !== "ok") throw new Error("Trial changed");
        if (activeLocation.current !== location) return;
        setNotice("Item restored to Knowledge.");
        navigate(itemHref(reply.item, browseParams));
      })} />
    {addDialog}
  </div>;

  return (
    <div className={styles.page} data-detail={Boolean(entryKey)} ref={browser}>
      <div className={styles.overview}>
        {header}
        {tabs}
        {!!landing?.proposalCount && <Link className={styles.proposals} to={itemsPath + proposalSearch(landingParams.toString())}>
          <CircleHelp aria-hidden="true" />
          {number.format(landing.proposalCount)} {landing.proposalCount === 1 ? "suggested rule needs" : "suggested rules need"} your input
          <ArrowRight aria-hidden="true" />
        </Link>}
        {showList ? <>
          <Link className={`${shared.textLink} ${styles.back}`} to={allKnowledgeHref}><ArrowLeft aria-hidden="true" /> All kinds and areas</Link>
          <div className={styles.listHeading}>
            <h2>{proposals ? "Suggested rules" : filters.kind ? kindCopy[filters.kind].title : filters.area ? scopeLabel([filters.area]) : "Items"}</h2>
            <span>{number.format(view.total)} {view.total === 1 ? "item" : "items"}{filters.kind && <> · {kindCopy[filters.kind].description}</>}</span>
            {view.updating && <RefreshingItems />}
          </div>
        </> : total > 0 && !load?.loading && <KnowledgeSummary
          updating={view.updating}
          browseHref={browseHref}
          breakdown={landing?.breakdown}
          counts={view.counts}
          onToggle={(slug) => changeFilter("status", statusFilter === slug ? "" : slug)}
          total={total}
        />}
        {(showList || total > 0 || !!view.forgottenCount) && <div className={styles.toolbar} data-landing={!showList}>
          <div className={styles.search}>
            <Search aria-hidden="true" />
            <Input aria-label="Search knowledge" maxLength={256} onChange={(event) => setQuery(event.target.value)} placeholder="Search knowledge…" ref={searchInput} type="search" value={query} />
          </div>
          {showList ? <div className={styles.filters}>
            <FilterMenu all="All saved items" choices={statusOptions} label="Status" onSelect={(value) => changeFilter("status", value)} value={statusFilter} />
            <FilterMenu all="All sources" choices={sourceOptions} label="Source" onSelect={(value) => changeFilter("source", value)} value={filters.source} />
            {!proposals && <>
              <FilterMenu all="Everyone" choices={audienceOptions} label="Who" onSelect={(value) => changeFilter("audience", value)} value={filters.audience} />
              <label className={styles.trialFilter}>
                <input checked={Boolean(filters.trial)} onChange={event => changeFilter("trial", event.target.checked ? "true" : "")} type="checkbox" /> Temporary items
              </label>
            </>}
            {!project && (
              <FilterMenu all="Workspace" choices={projects.map(({ id, name }) => ({ value: id, label: name }))} label="Repo" onSelect={(value) => changeFilter("repo", value)} value={filters.repoId} />
            )}
            {filters.area && (
              <FilterMenu all="All areas" choices={areaOptions} label="Area" onSelect={(value) => changeFilter("area", value)} value={filters.area} />
            )}
          </div> : <KnowledgeGrouping onChange={(value) => {
            const next = new URLSearchParams(params);
            if (value === "area") next.set("view", value);
            else next.delete("view");
            navigate(linkTo(basePath, next));
          }} value={grouping} />}
          {!showList && <div className={styles.relatedLinks}>
            {!tabs && <Link className={shared.textLink} to={linkTo(dashboardPath("rules", project?.id), landingParams)}>Rule files</Link>}
            {view.forgottenCount !== 0 && <Link className={shared.textLink} to={linkTo(`${itemsPath}/forgotten`)}>
              Forgotten or dropped{view.forgottenCount !== undefined && ` (${number.format(view.forgottenCount)})`}
            </Link>}
          </div>}
        </div>}
        {showList && activeStatus && !(proposals && entryKey) && items.length > 0 && <p className={styles.statusHelp} role="status">{activeStatus.help}</p>}
        {showList && q && !statusFilter && !!view.heldBack && <p className={`${shared.muted} ${styles.heldBack}`} role="status">
          {number.format(view.heldBack)} out-of-date {view.heldBack === 1 ? "item" : "items"}{items.length ? " also" : ""} {view.heldBack === 1 ? "matches" : "match"}. mex holds {view.heldBack === 1 ? "it" : "them"} back from your agents.{" "}
          <button className={shared.textLink} type="button" onClick={() => changeFilter("status", "out-of-date")}>Show {view.heldBack === 1 ? "it" : "them"}</button>
        </p>}
        <KnowledgePartial partial={view.partial} repoNames={repoNames} />
        {load?.error && <KnowledgeLoad label="Knowledge" load={{ ...load, loading: false }} />}
        <span className={shared.srOnly} role="status">{notice}</span>
      </div>
      {landing?.groups.byKind.length ? (
        grouping === "area" ? <KnowledgeAreaGrid
          groups={landing.groups.byArea}
          href={({ pattern, repoId }, item) => {
            const next = new URLSearchParams(params);
            next.set("area", pattern);
            if (!project && repoId) next.set("repo", repoId);
            return item ? itemHref(item, next) : linkTo(basePath, next);
          }}
          repoNames={project ? undefined : repoNames}
          total={total}
        /> : <KnowledgeKindGrid groups={landing.groups.byKind} repoNames={project ? undefined : repoNames} href={(kind, item) => {
          const next = new URLSearchParams(params);
          next.set("kind", kind);
          return item ? itemHref(item, next) : linkTo(basePath, next);
        }} />
      ) : <div className={styles.workspace}>
        {items.length > 0 ? (
          <section aria-label="Knowledge items" className={styles.listCard}>
            <div className={styles.itemTableWrap}>
              <table aria-label="Items" className={styles.itemTable} data-proposals={proposals} data-many={live && items.length > 100}>
                <thead><tr>
                  <th scope="col">Item</th><th scope="col">Status</th>
                  {!proposals && <><th scope="col">Who</th><th scope="col">Given in 7 days</th></>}
                </tr></thead>
                <tbody>
                  {items.map((item) => (
                    <KnowledgeRow
                      active={item.key === entryKey}
                      href={itemHref(item)}
                      item={item}
                      key={item.key}
                      repo={project ? undefined : repoNames.get(item.repoId) ?? "Unknown repo"}
                    />
                  ))}
                </tbody>
              </table>
            </div>
            <div className={styles.paging}>
              <p role="status">Showing {number.format(items.length)} of {number.format(view.total)}</p>
              {view.loadMore && (
                <Button
                  disabled={view.fetching}
                  title={view.fetching ? "Loading more items…" : undefined}
                  onClick={() => {
                    firstNewRow.current = items.length;
                    view.loadMore?.();
                  }}
                  size="sm"
                  variant="outline"
                >Load more</Button>
              )}
            </div>
          </section>
        ) : load?.loading ? (
          <KnowledgeLoad label="Knowledge" load={load} />
        ) : !load?.error && (
          <section aria-label="Knowledge items" className={`${styles.listCard} ${styles.empty}`}>
            {proposals && !q && !filters.source && !filters.kind && !filters.area && !filters.repoId ? (
              <><CircleHelp aria-hidden="true" /><p role="status">No suggested rules need your input.</p><Link className={shared.textLink} to={browseHref}>View saved items</Link></>
            ) : !showList && landing?.proposalCount ? (
              <p>Review the suggestions above to choose which rules your agents can use.</p>
            ) : total === 0 && !route.hasFilters ? (
              <>
                <BookOpen aria-hidden="true" />
                {projects.length ? <p>Add a note about a command or rule your agents should know.</p> : <>
                  <p>Set up a repo to see its commands, rules and notes.</p>
                  <Link className={shared.textLink} to={linkTo(dashboardPath("setup"))}>Add a repo</Link>
                </>}
              </>
            ) : (
              <><Search aria-hidden="true" /><p role="status">{view.heldBack ? "All matches are out of date." : "No items match these filters."}</p><Button onClick={clearFilters} size="sm" variant="outline">Clear filters</Button></>
            )}
          </section>
        )}
        {entryKey ? (
          !detail && (detailLoad?.loading || detailLoad?.error) ? <div className={styles.detailColumn}>
            <Link className={`${shared.textLink} ${styles.back}`} to={listHref}><ArrowLeft aria-hidden="true" /> Knowledge</Link>
            <KnowledgeLoad label="item" load={detailLoad} />
          </div> : <KnowledgeDetailPanel
            backHref={listHref}
            canEditHint={live}
            item={detail}
            repo={detail && !project ? repoNames.get(detail.repoId) ?? "Unknown repo" : undefined}
            key={entryKey}
            retryRefresh={detailLoad?.error ? detailLoad.retry : undefined}
            knowledge={knowledge}
            narrow={narrow}
            now={now}
            onForgotten={() => {
              if (activeLocation.current !== location) return;
              setNotice("Item moved to Forgotten or dropped.");
              navigate(listHref, { replace: true });
            }}
            onUpdated={(updated) => {
              if (activeLocation.current === location && updated.key !== entryKey) navigate(itemHref(updated), { replace: true });
            }}
            titleRef={detailTitle}
          />
        ) : null}
      </div>}
      {addDialog}
    </div>
  );
}

function FixtureKnowledgePage({ knowledge, ...scope }: KnowledgeScope & { knowledge: KnowledgePreview }) {
  const route = useKnowledgeRoute(scope);
  const { entryKey, filters, showList } = route;
  const filterKey = JSON.stringify(filters);
  const [paging, setPaging] = useState({ filterKey, pageCount: 1 });
  const first = knowledge.getPage(filters);
  let page = first;
  const items = [...first.items];
  for (let n = 1; paging.filterKey === filterKey && n < paging.pageCount && page.nextCursor; n++) {
    page = knowledge.getPage(filters, page.nextCursor);
    items.push(...page.items);
  }
  const forgotten = knowledge.forgotten.filter(({ repoId }) => !scope.project || repoId === scope.project.id);
  const item = entryKey && entryKey !== "forgotten" ? knowledge.getDetail(entryKey) : undefined;
  const view: KnowledgeView = {
    items, total: first.total, heldBack: first.heldBack, counts: first.counts.status, updating: first.updatingSince,
    landing: showList ? undefined : knowledge.getLanding(scope.project?.id),
    areas: filters.area ? knowledge.getLanding(scope.project?.id ?? filters.repoId).groups.byArea : [],
    forgotten, forgottenCount: forgotten.length,
    detail: !scope.project || item?.repoId === scope.project.id ? item : undefined,
    loadMore: entryKey !== "forgotten" && page.nextCursor ? () => setPaging({ filterKey, pageCount: paging.filterKey === filterKey ? paging.pageCount + 1 : 2 }) : undefined,
  };
  return <KnowledgeBrowser {...scope} knowledge={knowledge} route={route} view={view} />;
}

function LiveKnowledgePage({ live, ...scope }: KnowledgeScope & { live: KnowledgeConnection }) {
  const route = useKnowledgeRoute(scope);
  const { entryKey, filters, showList } = route;
  const { events, csrfToken, reportDataError } = live;
  const isForgotten = entryKey === "forgotten";
  const repo = filters.scopeId ?? filters.repoId;
  const list = useKnowledgePage(filters, events, showList && !isForgotten);
  const landing = useKnowledgeLanding(repo, events, !showList || Boolean(filters.area && !isForgotten));
  const detail = useKnowledgeItem(isForgotten ? undefined : entryKey, events);
  const forgotten = useForgotten(repo, events, isForgotten);
  const actions = useKnowledgeActions(csrfToken, reportDataError);
  useEffect(() => {
    for (const error of [list.error, landing.error, detail.error, forgotten.error]) if (error) reportDataError(error);
  }, [list.error, landing.error, detail.error, forgotten.error, reportDataError]);

  const firstPage = list.data?.pages[0];
  const firstForgotten = forgotten.data?.pages[0];
  const active = isForgotten ? forgotten : showList ? list : landing;
  const current = isForgotten ? firstForgotten : showList ? firstPage : landing.data;
  const paging = isForgotten ? forgotten : list;
  const counts = (showList ? firstPage?.counts.status : undefined) ?? emptyCounts();
  if (!showList && landing.data) {
    for (const group of landing.data.groups.byKind) {
      for (const { key } of knowledgeStatuses) counts[key] += group.statusCounts[key];
    }
  }
  const items = list.data?.pages.flatMap((page) => page.items) ?? [];
  const forgottenItems = forgotten.data?.pages.flatMap((page) => page.items) ?? [];
  const detailMissing = detail.error instanceof HubProblemError && detail.error.status === 404;
  const item = !detailMissing && (!scope.project || detail.data?.repoId === scope.project.id) ? detail.data : undefined;
  const hasLandingItems = Boolean(landing.data?.groups.byKind.length || landing.data?.proposalCount);
  const view: KnowledgeView = {
    items, total: firstPage?.total ?? 0, heldBack: firstPage?.heldBack, counts,
    landing: !showList && !(landing.data?.updatingSince && !hasLandingItems) ? landing.data : undefined,
    areas: landing.data?.groups.byArea ?? [],
    detail: item, detailMissing, detailLoad: entryKey ? { loading: detail.isPending, error: detail.isError && !detailMissing, retry: () => void detail.refetch() } : undefined,
    forgotten: forgottenItems, forgottenCount: landing.data?.forgottenCount,
    updating: current?.updatingSince, partial: current?.partial,
    load: {
      loading: active.isPending || Boolean(current?.updatingSince && (isForgotten ? !forgottenItems.length : showList ? !items.length : !hasLandingItems)),
      error: active.isError, retry: () => void active.refetch(),
    },
    loadMore: paging.hasNextPage ? () => void paging.fetchNextPage({ cancelRefetch: false }) : undefined,
    fetching: paging.isFetching,
  };
  return <KnowledgeBrowser {...scope} knowledge={actions} live route={route} view={view} />;
}

export default function KnowledgePage({ knowledge, live, tool, ...scope }: KnowledgePageProps & { tool?: "rules" | "brief" }) {
  const [params] = useSearchParams();
  if (tool === "brief") return knowledge
    ? <KnowledgeBriefPage {...scope} tools={knowledge.tools} />
    : <KnowledgeBriefPage {...scope} live={live} />;
  if (tool === "rules" || params.get("view") === "rules") return knowledge
    ? <KnowledgeRules {...scope} tools={knowledge.tools} />
    : <KnowledgeRules {...scope} live={live} />;
  return knowledge ? <FixtureKnowledgePage {...scope} knowledge={knowledge} /> : <LiveKnowledgePage {...scope} live={live} />;
}
