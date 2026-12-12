import { useRef, useState, type ReactNode, type RefObject } from "react";
import type { MachineProject } from "@mex/hub-contracts/machine";
import { Activity, BookOpen, Check, ChevronsUpDown, Folder, House, ListChecks, Menu, Plus, Settings, X } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "../components/primitives/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "../components/primitives/dropdown-menu";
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
  return (
    <DropdownMenu modal={false}>
      <DropdownMenuTrigger aria-label={`Repo switcher: ${project?.name ?? "All repos"}`} className={styles.switcher}>
        <Folder aria-hidden="true" />
        <span><small>Repo</small><strong>{project?.name ?? "All repos"}</strong></span>
        <ChevronsUpDown aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent aria-label="Repos" className={styles.repoMenu} sideOffset={6}>
        <DropdownMenuItem aria-current={!project ? "true" : undefined} onClick={() => switchRepo()}>
          <span>All repos</span>
          <span className={styles.repoMeta}>{projects?.length}</span>
          {!project && <Check aria-hidden="true" />}
        </DropdownMenuItem>
        {projects && projects.length > 0 && <hr />}
        {projects?.map(({ id, name }) => (
          <DropdownMenuItem aria-current={project?.id === id ? "true" : undefined} key={id} onClick={() => switchRepo(id)}>
            <code>{name}</code>
            {project?.id === id && setup && <span className={styles.repoMeta}>Setting up</span>}
            {project?.id === id && <Check aria-hidden="true" />}
          </DropdownMenuItem>
        ))}
        <hr />
        <DropdownMenuItem onClick={addRepo}><Plus aria-hidden="true" /> Add repo</DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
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
  status: "Running" | "Reconnecting" | "Stopped" | "Updates paused";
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
      <div className={styles.mobileBar}>
        <HubBrand />
        <Button aria-controls="mex-sidebar" aria-expanded={open} aria-label={open ? "Close menu" : "Open menu"}
          onClick={() => setOpen(!open)} ref={menuButton} size="icon" type="button" variant="ghost">
          {open ? <X aria-hidden="true" /> : <Menu aria-hidden="true" />}
        </Button>
      </div>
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

export function DashboardTabs({ section, page, href }: {
  section: DashboardSection; page: DashboardPage; href: (page: DashboardPage) => string;
}) {
  const active = page === "knowledge" ? "items" : page;
  const label = sections.find(entry => entry.section === section)?.label;
  return (
    <nav aria-label={label} className={styles.tabs}>
      {sectionTabs(section).map(({ page, label }) => (
        <Link aria-current={page === active ? "page" : undefined} key={page} to={href(page)}>{label}</Link>
      ))}
    </nav>
  );
}
