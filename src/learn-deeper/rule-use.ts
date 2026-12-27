import type { RecordReader } from "../record/index.js";

export interface RuleUse {
  heeded: number;
  ignored: number;
  wrong: number;
  unresolved: number;
  reports: number;
  followedAt?: string;
}

const field = (column: string, key: string) => `json_extract(CASE WHEN json_valid(${column}) THEN ${column} END,'$.${key}')`;
const clock = (column: string) => `rtrim(${column},'Z')`;

/** Read the matcher results only for edits the capture journal can place
 * after this receipt. An opaque first edit leaves the outcome unknown.
 * A prose rule is followed when later edits stayed clean, or when its command
 * passed and no edit contradicted it. A hand-in stop is heeded when the next
 * commit meets the obligation, and ignored when that commit runs without it.
 * Delivery alone never counts. */
export function ruleUseLedger(hooks: RecordReader | undefined, project: string, checkout: string, entry: string, revision: string, after: string,
  commands: readonly string[] = []): RuleUse | undefined {
  if (!hooks || hooks.diagnostic || hooks.version < 19) return undefined;
  try {
    const rows = hooks.all<{ moment: string; outcome: string; ended: string | null }>(`
      WITH command_input(commands) AS (VALUES (?)), receipts AS (
        SELECT d.id,d.session_id,d.agent_id,d.ts,d.moment,${field("d.detail", "rule_path")} AS path,s.ended_at AS ended,
          ${field("d.detail", "rule_cursor")} AS cursor,
          EXISTS(SELECT 1 FROM followups f WHERE f.delivery_id=d.id AND f.kind='wrong'
            AND ${field("f.detail", "type")}='agent-report' AND ${field("f.detail", "entry_hash")}=? ) AS wrong
        FROM deliveries d LEFT JOIN rule_use_ends s ON s.session_id=d.session_id
        WHERE d.project_id=? AND d.checkout=? AND d.entry_id=? AND d.action='given'
          AND ${clock("d.ts")}>${clock("?")} AND ${field("d.detail", "entry_hash")}=?
          AND ${field("d.detail", "rule_path")}<>'' ORDER BY d.rowid DESC LIMIT 1025
      )
      SELECT r.moment,r.ended,CASE WHEN r.wrong THEN 'wrong'
        WHEN r.cursor IS NULL OR (SELECT min(id) FROM journal)>r.cursor+1 THEN NULL
        WHEN r.moment='anchor-touch' THEN CASE WHEN ${clock("r.ended")}>${clock("r.ts")} AND (
          (EXISTS(SELECT 1 FROM journal j WHERE ${editBeforeEnd})
          AND NOT EXISTS(SELECT 1 FROM journal j WHERE ${editBeforeEnd} AND (
            NOT EXISTS(SELECT 1 FROM followups f WHERE f.delivery_id=r.id AND f.detail=j.edit_key AND f.kind='followed')
            OR EXISTS(SELECT 1 FROM followups f WHERE f.delivery_id=r.id AND f.detail=j.edit_key AND f.kind='missed'))))
          OR (json_array_length(commands)>0
          AND NOT EXISTS(SELECT 1 FROM journal j WHERE ${editBeforeEnd}
            AND EXISTS(SELECT 1 FROM followups f WHERE f.delivery_id=r.id AND f.detail=j.edit_key AND f.kind='missed'))
          AND NOT EXISTS(SELECT 1 FROM json_each(commands) c WHERE coalesce((
            SELECT j.exit_code=0 AND j.shell_incomplete=0 FROM journal j
            WHERE j.session_id=r.session_id AND j.kind='command' AND j.rule_root_command=1 AND j.text=c.value
            AND ${clock("j.ts")}>${clock("r.ts")} AND ${clock("j.ts")}<=${clock("r.ended")}
            AND j.id>coalesce((SELECT max(e.id) FROM journal e WHERE ${editBeforeEnd.replaceAll("j.", "e.")}),0)
            ORDER BY j.id DESC LIMIT 1),0)=0)))
          THEN 'followed' END
        WHEN r.moment='hand-in' THEN CASE
          WHEN EXISTS(SELECT 1 FROM followups f WHERE f.delivery_id=r.id AND f.kind='missed') THEN 'missed'
          WHEN EXISTS(SELECT 1 FROM followups f WHERE f.delivery_id=r.id AND f.kind='followed') THEN 'followed'
        END
        ELSE (
          SELECT CASE
            WHEN j.edit_key<>'' AND EXISTS(SELECT 1 FROM deliveries d
              WHERE d.project_id=? AND d.checkout=? AND d.entry_id=? AND d.session_id=r.session_id AND d.agent_id=r.agent_id
              AND d.moment='bump' AND d.action='control' AND ${field("d.detail", "entry_hash")}=?
              AND ${field("d.detail", "rule_path")}=r.path AND ${field("d.detail", "rule_edit_key")}=j.edit_key
              AND ${clock("d.ts")}>${clock("r.ts")} AND ${clock("d.ts")}<=${clock("j.ts")}) THEN 'missed'
            WHEN EXISTS(SELECT 1 FROM followups f WHERE f.delivery_id=r.id AND f.detail=j.edit_key AND f.kind='missed') THEN 'missed'
            WHEN EXISTS(SELECT 1 FROM followups f WHERE f.delivery_id=r.id AND f.detail=j.edit_key AND f.kind='followed') THEN 'followed'
          END FROM journal j WHERE ${edits} ORDER BY j.id LIMIT 1
        ) END AS outcome
      FROM receipts r CROSS JOIN command_input`, JSON.stringify(commands), revision, project, checkout, entry, after, revision,
      project, checkout, entry, revision);
    if (rows.length > 1024) return undefined;
    const reports = hooks.get<{ count: number }>(`SELECT count(DISTINCT ${field("f.detail", "invocation")}) AS count
      FROM deliveries d JOIN followups f ON f.delivery_id=d.id
      WHERE d.project_id=? AND d.checkout=? AND d.entry_id=? AND f.kind='wrong' AND ${clock("f.ts")}>${clock("?")}
      AND ${field("f.detail", "type")}='agent-report' AND ${field("f.detail", "entry_hash") }=?`,
    project, checkout, entry, after, revision)?.count ?? 0;
    const result: RuleUse = { heeded: 0, ignored: 0, wrong: 0, unresolved: 0, reports };
    // A report that could not be tied to one firing still counts against the
    // rule, once per session. A tied report is already on its receipt.
    const untied = hooks.get<{ n: number }>(`SELECT count(DISTINCT d.session_id) AS n
      FROM deliveries d JOIN followups f ON f.delivery_id=d.id
      WHERE d.project_id=? AND d.checkout=? AND d.entry_id=? AND d.session_id LIKE 'mex:wrong:%'
      AND f.kind='wrong' AND ${clock("f.ts")}>${clock("?")}
      AND ${field("f.detail", "type")}='agent-report' AND ${field("f.detail", "entry_hash")}=?`,
    project, checkout, entry, after, revision)?.n ?? 0;
    result.wrong += untied;
    for (const row of rows) {
      if (row.moment === "anchor-touch") {
        if (row.outcome === "followed" && row.ended && (!result.followedAt || Date.parse(row.ended) > Date.parse(result.followedAt))) result.followedAt = row.ended;
      } else if (row.outcome === "followed") result.heeded++;
      else if (row.outcome === "missed") result.ignored++;
      else if (row.outcome === "wrong") result.wrong++;
      else result.unresolved++;
    }
    return result;
  } catch { return undefined; }
}

// A subagent's edits live under mex:sub: + session + newline + agent id
// (capture.subagentLedgerID). A main-agent receipt never reads that journal.
const edits = `j.session_id=CASE WHEN r.agent_id='' THEN r.session_id ELSE 'mex:sub:' || r.session_id || char(10) || r.agent_id END AND j.kind='edit' AND j.text=r.path AND ${clock("j.ts")}>${clock("r.ts")}`;
const editBeforeEnd = `${edits} AND ${clock("j.ts")}<=${clock("r.ended")}`;
