import { useEffect, useId, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { MachineProject } from "@mex/hub-contracts/machine";
import { Activity, ArrowLeft, BookOpen, Check, ChevronDown, ChevronRight, House, ListChecks, Menu, Plus, Settings, X } from "lucide-react";
import { Link, useLocation, useNavigate, useNavigationType } from "react-router-dom";
import { Button } from "../components/primitives/button";
import shell from "../styles/shell.module.css";
import type { DashboardSession } from "./api";
import { sectionTabs, type DashboardPage, type DashboardSection } from "./routes";
import { HubBrand, ThemeToggle } from "./ui";
import styles from "./frame.module.css";

const sections = [
  { section: "home", label: "Home", icon: House },
  { section: "knowledge", label: "Knowledge", icon: BookOpen },
  { section: "activity", label: "Activity", icon: Activity },
  { section: "setup", label: "Setup", icon: ListChecks },
  { section: "settings", label: "Settings", icon: Settings },
] as const;

function repoFolder(project: MachineProject) {
  return project.checkouts.find(item => item.exists)?.path ?? project.checkouts[0]?.path ?? project.id;
}

function RepoSwitcher({ project, projects, setup, switchRepo, addRepo }: {
  project?: MachineProject;
  projects?: MachineProject[];
  setup: boolean;
  switchRepo: (id?: string) => void;
  addRepo: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const menuId = useId();
  const firstFocus = useRef<number | undefined>(undefined);
  const items = () => Array.from(wrapper.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);
  const repeated = useMemo(() => {
    const seen = new Set<string>(), duplicates = new Set<string>();
    for (const repo of projects ?? []) {
      const name = repo.name.toLowerCase();
      if (seen.has(name)) duplicates.add(name);
      seen.add(name);
    }
    return duplicates;
  }, [projects]);
  const folder = project && repeated.has(project.name.toLowerCase()) ? repoFolder(project) : undefined;
  const searchable = (projects?.length ?? 0) >= 8;
  const filter = searchable ? query.trim().toLowerCase() : "";
  const matches = !open ? [] : (projects ?? []).flatMap(repo => {
    const name = repo.name.toLowerCase();
    if (name.includes(filter)) return [{ repo, path: repeated.has(name) ? repoFolder(repo) : undefined }];
    const match = repo.checkouts.find(item => item.path.toLowerCase().includes(filter));
    return match ? [{ repo, path: match.path }] : [];
  });

  useLayoutEffect(() => {
    if (!open) return;
    if (firstFocus.current === undefined && search.current) search.current.focus();
    else items().at(firstFocus.current ?? 0)?.focus();
  }, [open]);

  useEffect(() => {
    if (!open) return;
    function closeOutside(event: PointerEvent) {
      if (event.target instanceof Node && !wrapper.current?.contains(event.target)) setOpen(false);
    }
    document.addEventListener("pointerdown", closeOutside);
    return () => document.removeEventListener("pointerdown", closeOutside);
  }, [open]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }

  function openMenu(index?: number) {
    setQuery("");
    firstFocus.current = index;
    setOpen(true);
  }

  function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Escape" || (event.key === "Tab" && event.shiftKey && (!search.current || event.target === search.current))) {
      event.preventDefault();
      event.stopPropagation();
      close();
      return;
    }
    if (event.target === search.current) {
      if (event.key === "Enter" && filter && matches.length) {
        event.preventDefault();
        // A shared name needs an explicit choice between the matching folders.
        if (matches.length > 1) items()[0]?.focus();
        else { close(); switchRepo(matches[0].repo.id); }
      }
      if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
      event.preventDefault();
      items().at(event.key === "ArrowDown" ? 0 : -1)?.focus();
      return;
    }
    if (search.current && event.key.length === 1 && event.key !== " " && !event.ctrlKey && !event.metaKey && !event.altKey) {
      event.preventDefault();
      search.current.focus();
      setQuery(query + event.key);
      return;
    }
    const list = items();
    const index = list.indexOf(document.activeElement as HTMLButtonElement);
    if (search.current && index === 0 && event.key === "ArrowUp") {
      event.preventDefault();
      search.current.focus();
      return;
    }
    const nextIndex: Record<string, number> = {
      ArrowDown: (index + 1) % list.length,
      ArrowUp: (index - 1 + list.length) % list.length,
      Home: 0,
      End: list.length - 1,
    };
    const next = nextIndex[event.key];
    if (next === undefined) return;
    event.preventDefault();
    list[next]?.focus();
  }

  return (
    <div className={styles.repoSwitcher} ref={wrapper}
      onBlur={event => { if (!event.currentTarget.contains(event.relatedTarget)) setOpen(false); }}>
      <button aria-controls={open ? menuId : undefined} aria-expanded={open} aria-haspopup="menu"
        aria-label={`Repo switcher: ${project?.name ?? "Workspace"}${folder ? ", " + folder : ""}`} className={styles.switcher}
        title={folder ?? project?.name}
        onClick={event => open ? close() : openMenu(event.detail ? 0 : undefined)} onKeyDown={event => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          if (open) return;
          event.preventDefault();
          openMenu(event.key === "ArrowDown" ? 0 : -1);
        }} ref={trigger} type="button">
        <span><strong>{project?.name ?? "Workspace"}</strong>
          {folder && <small dir="rtl"><bdi>{folder}</bdi></small>}
        </span>
        <ChevronDown aria-hidden="true" />
      </button>
      {open && (
        <div className={styles.repoMenu} onKeyDown={moveFocus}>
          {searchable && <input aria-controls={menuId} aria-label="Find a repo" placeholder="Search by name or folder" type="search"
            ref={search} value={query} onChange={event => setQuery(event.target.value)} />}
          {filter && !matches.length && <p role="status">No matching repos</p>}
          <div aria-label="Repos" id={menuId} role="menu">
            {!filter && <button aria-current={!project ? "true" : undefined} onClick={() => { close(); switchRepo(); }}
              role="menuitem" tabIndex={searchable ? 0 : -1} type="button">
              <span>Workspace</span>
              <span className={styles.repoMeta}>{projects?.length}</span>
              {!project && <Check aria-hidden="true" />}
            </button>}
            {!filter && matches.length > 0 && <div role="separator" />}
            {matches.map(({ repo: { id, name }, path }, index) => (
              <button aria-current={project?.id === id ? "true" : undefined} key={id} onClick={() => { close(); switchRepo(id); }}
                role="menuitem" tabIndex={filter && index === 0 ? 0 : -1} type="button">
                <span><code>{name}</code>{path && <small>{path}</small>}</span>
                {project?.id === id && setup && <span className={styles.repoMeta}>Setting up</span>}
                {project?.id === id && <Check aria-hidden="true" />}
              </button>
            ))}
            <div role="separator" />
            <button onClick={() => { close(); addRepo(); }} role="menuitem" tabIndex={filter && !matches.length ? 0 : -1} type="button">
              <Plus aria-hidden="true" /> Add repo
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

/** Only step back through dashboard entries seen in this tab. Filters on a page
 * stay with that page, and a direct link never takes someone off the dashboard. */
function Back({ home }: { home: string }) {
  const { pathname, key } = useLocation();
  const action = useNavigationType();
  const navigate = useNavigate();
  const history = useRef<{ key: string; pathname: string }[]>([]);
  const cursor = useRef(-1);
  const [distance, setDistance] = useState(0);
  useLayoutEffect(() => {
    const entries = history.current;
    if (entries[cursor.current]?.key === key) return;
    if (action === "POP") {
      cursor.current = entries.findIndex(entry => entry.key === key);
      if (cursor.current < 0) entries.length = 0;
    }
    if (action === "PUSH" || cursor.current < 0) {
      entries.length = ++cursor.current;
      if (entries.length >= 100) { entries.shift(); cursor.current--; }
    }
    entries[cursor.current] = { key, pathname };
    let previous = cursor.current - 1;
    while (previous >= 0 && entries[previous].pathname === pathname) previous--;
    setDistance(previous < 0 ? 0 : cursor.current - previous);
  }, [key, pathname, action]);
  if (!distance && pathname === "/") return null;
  const fallback = pathname === home.split("?")[0] ? home.replace(/^[^?]+/u, "/") : home;
  return <button type="button" className={styles.back} aria-label="Back"
    onClick={() => distance ? navigate(-distance) : navigate(fallback, { replace: true })}>
    <ArrowLeft aria-hidden="true" /><span>Back</span>
  </button>;
}

export function DashboardFrame({ active, children, main, project, projects, setup, session, sectionHref, switchRepo, addRepo }: {
  active: DashboardSection;
  children: ReactNode;
  main: RefObject<HTMLElement | null>;
  project?: MachineProject;
  projects?: MachineProject[];
  setup: boolean;
  session: DashboardSession;
  sectionHref: (section: DashboardSection) => string;
  switchRepo: (id?: string) => void;
  addRepo: () => void;
}) {
  const [open, setOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) return;
    const mobile = window.matchMedia("(max-width: 800px)");
    const reset = () => setOpen(false);
    mobile.addEventListener("change", reset);
    return () => mobile.removeEventListener("change", reset);
  }, [open]);
  const closeMenu = () => {
    if (!open) return;
    setOpen(false);
    menuButton.current?.focus();
  };

  return (
    <div className={styles.frame} onKeyDown={event => { if (event.key === "Escape" && !event.defaultPrevented) closeMenu(); }}>
      <a className={shell.skipLink} href="#main-content">Skip to main content</a>
      <header className={styles.mobileBar}>
        <HubBrand />
        <ThemeToggle />
        <Button aria-controls="mex-sidebar" aria-expanded={open} aria-label={open ? "Close menu" : "Open menu"}
          onClick={() => setOpen(!open)} ref={menuButton} size="icon" type="button" variant="ghost">
          {open ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
        </Button>
      </header>
      <aside aria-label="mex" className={styles.sidebar} data-open={open} id="mex-sidebar">
        <div className={styles.desktopBrand}><HubBrand /></div>
        <RepoSwitcher addRepo={() => { closeMenu(); addRepo(); }} project={project} projects={projects} setup={setup}
          switchRepo={id => { closeMenu(); switchRepo(id); }} />
        <nav aria-label="Primary">
          <ul className={styles.sections} role="list">
            {sections.filter(({ section }) => section !== "setup" || setup).map(({ section, label, icon: Icon }) => (
              <li key={section}>
                <Link aria-current={active === section ? "page" : undefined} onClick={closeMenu} to={sectionHref(section)}>
                  <Icon aria-hidden="true" /> {label}
                </Link>
              </li>
            ))}
          </ul>
        </nav>
        {session.home && !session.home.isDefault && (
          <footer className={styles.footer}>
            <p className={styles.homePath}>mex data folder <code>{session.home.path}</code></p>
          </footer>
        )}
      </aside>
      <main className={styles.main} id="main-content" ref={main} tabIndex={-1}>
        <div className={styles.toolbar}>
          <Back home={sectionHref("home")} />
          <div className={styles.trail} aria-hidden="true">
            <span>{project?.name ?? "Workspace"}</span>
            <ChevronRight />
            {sections.find(item => item.section === active)?.label}
          </div>
          <div className={styles.desktopTheme}><ThemeToggle /></div>
        </div>
        <div className={styles.content}>{children}</div>
      </main>
    </div>
  );
}

export function DashboardTabs({ section, page, href, reviewCount }: {
  section: DashboardSection; page: DashboardPage; href: (page: DashboardPage) => string; reviewCount?: number;
}) {
  const active = page === "knowledge" ? "items" : page;
  const label = sections.find(entry => entry.section === section)?.label;
  return (
    <nav aria-label={label} className={styles.tabs}>
      {sectionTabs(section).map(({ page, label }) => (
        <Link aria-current={page === active ? "page" : undefined} key={page} to={href(page)}>{label}{page === "review" && !!reviewCount && <> <span className={styles.tabCount}>{reviewCount}</span></>}</Link>
      ))}
    </nav>
  );
}
