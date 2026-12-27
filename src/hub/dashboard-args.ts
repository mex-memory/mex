/**
 * Bare `mex` and `mex hub` with only the flags the dashboard reads. The bootstrap opens
 * the dashboard for these before the command program loads; anything else (help, a port,
 * setup flags, a typo) goes through the full program and its parser.
 */
export interface DashboardArgs {
  readonly hub: boolean;
  readonly open: boolean;
  readonly foreground: boolean;
}

export function dashboardArgs(args: readonly string[]): DashboardArgs | undefined {
  const hub = args[0] === "hub";
  const flags = hub ? args.slice(1) : args;
  const known = hub ? ["--no-open", "--foreground"] : ["--no-open"];
  if (flags.some(flag => !known.includes(flag)) || new Set(flags).size !== flags.length) return undefined;
  return { hub, open: !flags.includes("--no-open"), foreground: flags.includes("--foreground") };
}
