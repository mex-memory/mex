import { useEffect, useId, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode, type RefObject } from "react";
import type { MachineProject } from "@mex/hub-contracts/machine";
import { Activity, BookOpen, Check, ChevronsUpDown, Folder, House, ListChecks, Menu, Plus, Settings, X } from "lucide-react";
import { Link } from "react-router-dom";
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
  { section: "settings", label: "Settings", icon: Settings },
  { section: "setup", label: "Setup", icon: ListChecks },
] as const;

function RepoSwitcher({ project, projects, setup, switchRepo, addRepo }: {
  project?: MachineProject;
  projects?: MachineProject[];
  setup: boolean;
  switchRepo: (id?: string) => void;
  addRepo: () => void;
}) {
  const [open, setOpen] = useState(false);
  const wrapper = useRef<HTMLDivElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const menuId = useId();
  const firstFocus = useRef(0);
  const items = () => Array.from(wrapper.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]') ?? []);

  useLayoutEffect(() => {
    if (open) items().at(firstFocus.current)?.focus({ preventScroll: true });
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

  function openMenu(index = 0) {
    firstFocus.current = index;
    setOpen(true);
  }

  function moveFocus(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.stopPropagation();
      close();
      return;
    }
    const list = items();
    const index = list.indexOf(document.activeElement as HTMLButtonElement);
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
        aria-label={`Repo switcher: ${project?.name ?? "All repos"}`} className={styles.switcher}
        onClick={() => open ? close() : openMenu()} onKeyDown={event => {
          if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
          if (open) return;
          event.preventDefault();
          openMenu(event.key === "ArrowDown" ? 0 : -1);
        }} ref={trigger} type="button">
        <Folder aria-hidden="true" />
        <span><small>Repo</small><strong>{project?.name ?? "All repos"}</strong></span>
        <ChevronsUpDown aria-hidden="true" />
      </button>
      {open && (
        <div aria-label="Repos" className={styles.repoMenu} id={menuId} onKeyDown={moveFocus} role="menu">
          <button aria-current={!project ? "true" : undefined} onClick={() => { close(); switchRepo(); }}
            role="menuitem" tabIndex={-1} type="button">
            <span>All repos</span>
            <span className={styles.repoMeta}>{projects?.length}</span>
            {!project && <Check aria-hidden="true" />}
          </button>
          {projects && projects.length > 0 && <div role="separator" />}
          {projects?.map(({ id, name }) => (
            <button aria-current={project?.id === id ? "true" : undefined} key={id} onClick={() => { close(); switchRepo(id); }}
              role="menuitem" tabIndex={-1} type="button">
              <code>{name}</code>
              {project?.id === id && setup && <span className={styles.repoMeta}>Setting up</span>}
              {project?.id === id && <Check aria-hidden="true" />}
            </button>
          ))}
          <div role="separator" />
          <button onClick={() => { close(); addRepo(); }} role="menuitem" tabIndex={-1} type="button">
            <Plus aria-hidden="true" /> Add repo
          </button>
        </div>
      )}
    </div>
  );
}

export function DashboardFrame({ active, children, main, project, projects, setup, session, status, sectionHref, switchRepo, addRepo }: {
  active: DashboardSection;
  children: ReactNode;
  main: RefObject<HTMLElement | null>;
  project?: MachineProject;
  projects?: MachineProject[];
  setup: boolean;
  session: DashboardSession;
  status: "Running" | "Reconnecting" | "Stopped" | "Refreshing";
  sectionHref: (section: DashboardSection) => string;
  switchRepo: (id?: string) => void;
  addRepo: () => void;
}) {
  const [open, setOpen] = useState(false);
  const menuButton = useRef<HTMLButtonElement>(null);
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
        <Button aria-controls="mex-sidebar" aria-expanded={open} aria-label={open ? "Close menu" : "Open menu"}
          onClick={() => setOpen(!open)} ref={menuButton} size="icon" type="button" variant="ghost">
          {open ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
        </Button>
      </header>
      <aside aria-label="MEX" className={styles.sidebar} data-open={open} id="mex-sidebar">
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
        <footer className={styles.footer}>
          <div className={styles.footerRow}>
            <p className={styles.running} data-running={status === "Running"}>
              <span aria-hidden="true" />{status}{session.version && <> · <code>{session.version}</code></>}
            </p>
            <ThemeToggle />
          </div>
          {session.home && !session.home.isDefault && <p className={styles.homePath}>MEX home <code>{session.home.path}</code></p>}
        </footer>
      </aside>
      <main className={styles.main} id="main-content" ref={main} tabIndex={-1}>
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
        <Link aria-current={page === active ? "page" : undefined} key={page} to={href(page)}>{label}{page === "review" && reviewCount !== undefined && <> <span className={styles.tabCount}>{reviewCount}</span></>}</Link>
      ))}
    </nav>
  );
}
