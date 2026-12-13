export const RELEASE_ROUTE_PATTERNS = Object.freeze({
  home: "/",
  repo: "/repos/:projectId",
});

export const RELEASE_ROUTE_KEYS = Object.freeze(Object.keys(RELEASE_ROUTE_PATTERNS));

// The two Home routes share one lazy page. Other workbenches load their own chunks.
export const RELEASE_ROUTE_MANIFEST_HINTS = Object.freeze({
  home: Object.freeze(["HomePage", "src/machine/HomePage.tsx"]),
  repo: Object.freeze(["HomePage", "src/machine/HomePage.tsx", "RepoPage"]),
  sessions: Object.freeze(["SessionsPage", "src/machine/SessionsPage.tsx"]),
  jobs: Object.freeze(["JobsPage", "src/machine/JobsPage.tsx"]),
  usage: Object.freeze(["UsagePage", "src/machine/UsagePage.tsx"]),
  knowledge: Object.freeze(["KnowledgePage", "src/machine/KnowledgePage.tsx", "src/machine/KnowledgeShare.tsx"]),
  review: Object.freeze(["ReviewPage", "src/machine/ReviewPage.tsx"]),
  agents: Object.freeze(["AgentsPage", "src/machine/AgentsPage.tsx"]),
  settings: Object.freeze(["SettingsPage", "src/machine/SettingsPage.tsx"]),
  storage: Object.freeze(["StoragePage", "src/machine/StoragePage.tsx"]),
  health: Object.freeze(["HealthPage", "src/machine/HealthPage.tsx"]),
  uninstall: Object.freeze(["UninstallPage", "src/machine/UninstallPage.tsx"]),
  setup: Object.freeze(["SetupPage", "src/machine/SetupPage.tsx"]),
  intro: Object.freeze(["IntroPage", "src/machine/IntroPage.tsx"]),
  setupSteps: Object.freeze(["SetupJourneyPage", "src/machine/SetupJourneyPage.tsx", "ChooseRepos", "src/machine/ChooseRepos.tsx"]),
  deepOffer: Object.freeze(["SetupLearning", "src/machine/SetupLearning.tsx"]),
  deep: Object.freeze(["DeepAnalysis", "src/machine/DeepAnalysis.tsx"]),
});

export function releaseWorkbenchPaths({ projectId }) {
  if (typeof projectId !== "string" || !/^[gf]-[a-f0-9]{24}$/u.test(projectId)) {
    throw new Error("The benchmark checkout must have a machine project ID.");
  }
  return {
    home: RELEASE_ROUTE_PATTERNS.home,
    repo: RELEASE_ROUTE_PATTERNS.repo.replace(":projectId", projectId),
  };
}
