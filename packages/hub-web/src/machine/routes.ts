import { matchPath } from "react-router-dom";

export type DashboardSection = "home" | "knowledge" | "activity" | "settings" | "setup";

const route = <S extends DashboardSection, P extends string>(section: S, path: P, tab?: string, machine = false) => ({
  section, path, tab, machine,
});

export const dashboardRoutes = {
  home: route("home", "/"),
  knowledge: route("knowledge", "/knowledge"),
  items: route("knowledge", "/knowledge/items", "Items"),
  review: route("knowledge", "/knowledge/review", "Review"),
  rules: route("knowledge", "/knowledge/rule-files", "Rule files"),
  brief: route("knowledge", "/knowledge/brief", "Brief preview"),
  sessions: route("activity", "/activity/sessions", "Sessions"),
  jobs: route("activity", "/activity/jobs", "Jobs"),
  usage: route("activity", "/activity/usage", "Usage"),
  repo: route("settings", "/settings/repo", "This repo"),
  general: route("settings", "/settings/general", "General", true),
  agents: route("settings", "/settings/agents", "Agents", true),
  privacy: route("settings", "/settings/privacy", "Privacy", true),
  storage: route("settings", "/settings/storage", "Storage", true),
  health: route("settings", "/settings/health", "Health", true),
  uninstall: route("settings", "/settings/uninstall", "Uninstall", true),
  setup: route("setup", "/setup"),
  quick: route("setup", "/setup/quick"),
  questions: route("setup", "/setup/questions"),
  deepOffer: route("setup", "/setup/deep-analysis"),
  ready: route("setup", "/setup/done"),
  deep: route("activity", "/activity/deep-analysis"),
} as const;

export type DashboardPage = keyof typeof dashboardRoutes;

const detailParam: Partial<Record<DashboardPage, string>> = { items: "entryKey", review: "cardKey", sessions: "sessionId", agents: "agent" };

export function routePattern(page: DashboardPage, scoped = false) {
  const { path } = dashboardRoutes[page];
  const param = detailParam[page];
  return (scoped ? "/repos/:projectId" : "") + (scoped && path === "/" ? "" : path) + (param ? "/:" + param + "?" : "");
}

export function repoPrefix(repoId?: string) {
  return repoId ? "/repos/" + encodeURIComponent(repoId) : "";
}

export function dashboardPath(page: DashboardPage, repoId?: string) {
  const { path, machine } = dashboardRoutes[page];
  const prefix = machine ? "" : repoPrefix(repoId);
  return prefix && path === "/" ? prefix : prefix + path;
}

export function sectionPath(section: DashboardSection, repoId?: string) {
  return dashboardPath(section === "activity" ? "sessions" : section === "settings" ? repoId ? "repo" : "general" : section, repoId);
}

const pages = Object.keys(dashboardRoutes) as DashboardPage[];

export function sectionTabs(section: DashboardSection) {
  return pages.flatMap(page => {
    const { section: parent, tab } = dashboardRoutes[page];
    return parent === section && tab ? [{ page, label: tab }] : [];
  });
}

function repoScope(pathname: string) {
  const scope = /^\/repos\/([^/]+)(\/.*)?$/u.exec(pathname);
  if (!scope) return { path: pathname };
  try { return { repoId: decodeURIComponent(scope[1]!), path: scope[2] || "/" }; }
  catch { return { path: pathname }; }
}

export function dashboardLocation(pathname: string, search: string) {
  const { repoId, path } = repoScope(pathname);
  const page = pages.find(page => matchPath(routePattern(page), path));
  const params = new URLSearchParams(search);
  let redirect: string | undefined;
  if ((page === "knowledge" || page === "items") && params.get("view") === "rules") {
    params.delete("view");
    redirect = dashboardRoutes.rules.path;
  } else if (page && repoId && dashboardRoutes[page].machine) {
    redirect = path;
  } else if (!page) {
    if (matchPath("/review/:cardKey?", path)) redirect = "/knowledge" + path;
    else if (matchPath("/knowledge/share", path)) {
      params.delete("item");
      redirect = dashboardRoutes.items.path;
    } else if (matchPath("/knowledge/:entryKey", path)) redirect = "/knowledge/items" + path.slice("/knowledge".length);
    else if (matchPath("/agents/:agent?", path)) redirect = "/settings" + path;
    else if (matchPath("/jobs", path)) redirect = dashboardRoutes.jobs.path;
    else if (matchPath("/activity", path)) redirect = dashboardRoutes.sessions.path;
    else if (matchPath("/settings", path)) redirect = dashboardRoutes.general.path;
  }
  const target = redirect && (!redirect.startsWith("/settings/") ? repoPrefix(repoId) + redirect : redirect);
  return { repoId, path, page, redirect: target || undefined, search: params.size ? "?" + params : "" };
}
