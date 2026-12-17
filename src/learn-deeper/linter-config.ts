const enforcing = new Set(["error", "warn", "on", "true", "1", "2"]);

function ruleEnforcing(value: unknown): boolean {
  if (typeof value === "number") return value > 0;
  if (typeof value === "string") return enforcing.has(value.toLowerCase());
  if (Array.isArray(value)) return ruleEnforcing(value[0]);
  return false;
}

function rulesTable(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const rules = (value as { rules?: unknown }).rules;
  if (!rules || typeof rules !== "object" || Array.isArray(rules)) return undefined;
  return rules as Record<string, unknown>;
}

/** Strip comments so a mentioned name is not treated as a setting. */
function withoutComments(config: string): string {
  return config.replace(/\/\*[\s\S]*?\*\//gu, "").replace(/(^|\s)\/\/.*$/gmu, "$1").replace(/(^|\s)#.*$/gmu, "$1");
}

export type DisabledRule = { value: "off" | 0; array: boolean };

/** Only a parsed rules table can prove absence or an explicit off value. */
export function linterRule(config: string, rule: string): { enabled: boolean; disabled?: DisabledRule } | undefined {
  if (!rule || rule.length > 200 || /[\n\r]/u.test(rule)) return undefined;
  const text = withoutComments(config);
  let parsed: unknown;
  try { parsed = JSON.parse(config); } catch {
    try { parsed = JSON.parse(text); } catch { parsed = undefined; }
  }
  const rules = rulesTable(parsed);
  if (rules) {
    if (!Object.hasOwn(rules, rule)) return { enabled: false };
    const setting = rules[rule];
    // Capture only the severity. Options can contain private configuration.
    const value = Array.isArray(setting) ? setting[0] : setting;
    if (value === "off" || value === 0) return { enabled: false, disabled: { value, array: Array.isArray(setting) } };
    return ruleEnforcing(setting) || setting === true ? { enabled: true } : undefined;
  }
  const escaped = rule.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
  const match = new RegExp(`(?:["']${escaped}["']|\\b${escaped}\\b)\\s*[:=]\\s*["']?(error|warn|on|off|true|false|0|1|2)["']?`, "iu").exec(text);
  return match && enforcing.has(match[1]!.toLowerCase()) ? { enabled: true } : undefined;
}

export function linterRuleEnabled(config: string, rule: string): boolean | undefined {
  return linterRule(config, rule)?.enabled;
}
