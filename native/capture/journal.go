// Package capture saves what a person typed, what commands returned and which
// files the agent edited, and nothing else (plan sheets 21-23). The prompt
// hook saves typed text before the reply starts, so an interrupt or a
// terminal closed mid-reply loses nothing. Tool hooks save the command and its
// exit code, or an edited file's repo-relative path: never agent text, file
// contents or tool output.
//
// Everything here fails open. A capture that can't be saved is skipped; the
// agent call always goes on.
package capture

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"
	"sync"
	"time"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/safefile"
	"github.com/mex-memory/mex/native/internal/shellparse"
	"github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

const (
	// MaxTyped bounds one typed row. The filter reads at most 1,200
	// characters a message (sheet 21); the rest is kept for the person's last
	// ask and to keep a long paste recognisable as one.
	MaxTyped = 8 << 10
	// MaxCommand bounds one command row.
	MaxCommand = 2 << 10
	// MaxEditPath bounds one edit row. A longer path is skipped, never cut.
	MaxEditPath = 1 << 10
	// maxEditRows bounds the files one tool call records (a large patch).
	maxEditRows = 64
)

// Env is what capture needs from the hook.
type Env struct {
	RecordDirectory string
	Now             time.Time
	Getenv          func(string) string
	// Attributed are checkout-relative files this session already recorded
	// as edits. A later shell command does not journal them again unless
	// this command names them.
	Attributed []string
	// Share is the hook's one worktree snapshot. The rule check reads the
	// same one. Nil reads git on its own.
	Share *Share
	// Subagent keeps a subagent's rows, which never enter the journal: a
	// subagent's commands are not the person's. Stop reads them for the
	// main agent, which owns the subagent's work. Nil drops them.
	Subagent func(ts string, rows []record.JournalRow) error
}

func (e Env) getenv(k string) string {
	if e.Getenv == nil {
		return ""
	}
	return e.Getenv(k)
}

// Rows turns one event into journal rows. Only the main agent types. A
// subagent's commands and edits go under its own key (Save), so Stop can
// check them while a subagent's failure is never the person's "last failing
// command".
func Rows(ev contract.Event, env Env) []record.JournalRow {
	switch ev.Kind {
	case contract.Prompt:
		if ev.AgentID != "" {
			return nil
		}
		if ev.Prompt == nil || strings.TrimSpace(ev.Prompt.Text) == "" {
			return nil
		}
		text := Redact(ev.Prompt.Text)
		return []record.JournalRow{{Kind: "typed", Text: clip(text, MaxTyped), Marks: Marks(ev, env.getenv)}}
	case contract.PostTool, contract.PostToolFailure:
		if row, ok := commandRow(ev, ev.Tool); ok {
			// Edits stay before the command row. Stop reads the parts of
			// that command when they share a timestamp, so a check after
			// the writing part counts and a check before it does not.
			// A failed command still wrote its files; the exit stays on
			// the command row. An interrupt has not finished writing.
			if shellWrote(ev) {
				if edits := shellEditRows(ev, env, row); len(edits) > 0 {
					return append(edits, row)
				}
			}
			return []record.JournalRow{row}
		}
		return editRows(ev)
	}
	return nil
}

// editRows records the files a successful edit, write or patch changed, as
// paths relative to the session's checkout. Files outside it are left out.
// Like commands, they come from per-call events only, never from a batch.
func editRows(ev contract.Event) []record.JournalRow {
	t := ev.Tool
	if ev.Kind != contract.PostTool || t == nil || t.Output == nil || !t.Output.OK || t.Output.Interrupted || ev.Checkout == "" {
		return nil
	}
	var paths []string
	switch t.Name {
	case contract.ToolEdit, contract.ToolWrite:
		paths = []string{t.Input.Path}
	case contract.ToolPatch:
		for _, f := range t.Input.Files {
			paths = append(paths, f.Path)
		}
	case contract.ToolOther:
		paths = claudeEditPaths(ev, t)
	}
	var out []record.JournalRow
	seen := map[string]bool{}
	for _, p := range paths {
		rel, ok := EditPath(ev.Checkout, p)
		if !ok || seen[rel] {
			continue
		}
		seen[rel] = true
		row := record.JournalRow{Kind: "edit", Text: rel}
		if stopEvidence(ev) {
			row.ShellPart = -2
		}
		out = append(out, row)
		if len(out) == maxEditRows {
			break
		}
	}
	return out
}

// claudeEditPaths reads Claude Code edit tools the contract has no name for:
// MultiEdit (file_path) and NotebookEdit (notebook_path).
func claudeEditPaths(ev contract.Event, t *contract.Tool) []string {
	if ev.Agent != "claude-code" || (t.RawName != "MultiEdit" && t.RawName != "NotebookEdit") || len(t.RawInput) == 0 {
		return nil
	}
	var in struct {
		FilePath     string `json:"file_path"`
		NotebookPath string `json:"notebook_path"`
	}
	if json.Unmarshal(t.RawInput, &in) != nil {
		return nil
	}
	p := in.FilePath
	if t.RawName == "NotebookEdit" {
		p = in.NotebookPath
	}
	if p == "" {
		return nil
	}
	return []string{shellparse.Resolve(ev.Cwd, p)}
}

// EditPath is the checkout-relative path the journal would keep for an edit.
// It keeps the tool's spelling when a lexical checkout match is possible,
// and resolves OS aliases when that comparison fails.
func EditPath(checkout, p string) (string, bool) {
	if checkout == "" {
		return "", false
	}
	rel, ok := checkoutRelative(checkout, p)
	if !ok || len(rel) > MaxEditPath || !utf8.ValidString(rel) || HasSecret(rel) {
		return "", false
	}
	return rel, true
}

func checkoutRelative(checkout, p string) (string, bool) {
	if p == "" {
		return "", false
	}
	if rel, ok := plainRelative(checkout, p); ok {
		return rel, true
	}
	real, err := place.RealPath(checkout)
	if err != nil {
		return "", false
	}
	// Resolve the nearest existing ancestor: a deleted or moved file, or one
	// in a folder that no longer exists, still maps through OS aliases.
	dir, rest := filepath.FromSlash(p), []string{}
	for {
		if resolved, err := place.RealPath(dir); err == nil {
			return plainRelative(real, filepath.Join(append([]string{resolved}, rest...)...))
		}
		parent := filepath.Dir(dir)
		if parent == dir {
			break
		}
		rest = append([]string{filepath.Base(dir)}, rest...)
		dir = parent
	}
	return "", false
}

func plainRelative(checkout, p string) (string, bool) {
	native := filepath.FromSlash(p)
	if !filepath.IsAbs(native) {
		return "", false
	}
	rel, err := filepath.Rel(filepath.FromSlash(checkout), native)
	if err != nil {
		return "", false
	}
	rel = filepath.ToSlash(rel)
	if rel == "." || rel == ".." || strings.HasPrefix(rel, "../") || filepath.IsAbs(rel) {
		return "", false
	}
	return rel, true
}

// shellEditRows records files a finished shell command wrote inside the
// checkout, including a command whose check failed. A redirect to
// /dev/null, a path outside the checkout, and a command that only prints
// are not edits. A command whose text does not
// name the file is still an edit when git shows the file changed. A branch
// checkout is not that edit; a stash or merge beside another command hides
// the files git cannot attribute. A bulk change is not the agent writing
// each file.
func shellEditRows(ev contract.Event, env Env, commandRow record.JournalRow) []record.JournalRow {
	t := ev.Tool
	if t == nil || t.Name != contract.ToolShell || ev.Checkout == "" {
		return nil
	}
	cwd := ev.Cwd
	if cwd == "" {
		cwd = ev.Checkout
	}
	var out []record.JournalRow
	seen := map[string]bool{}
	add := func(rel string, part int) {
		if rel == "" || seen[rel] || shellparse.Scratch(rel) {
			return
		}
		seen[rel] = true
		out = append(out, record.JournalRow{Kind: "edit", Text: rel, ShellPart: part})
	}
	command := t.Input.Command
	if !shellparse.ProvenReadOnly(command) {
		modern := stopEvidence(ev)
		if modern {
			parts := shellparse.OrderedParts(command)
			status := shellparse.PartStatuses(parts, commandRow.ShellExit, commandRow.RunnerVerdicts()...)
			checkUnits := map[int]int{}
			for i, p := range parts {
				if status[i].Ran && checkUnits[status[i].Unit] == 0 && shellparse.CheckLike(p.Text) {
					checkUnits[status[i].Unit] = i + 1
				}
			}
			named := map[string]record.JournalRow{}
			for _, w := range shellparse.IndexedWrites(command, cwd) {
				rel, ok := EditPath(ev.Checkout, w.Path)
				if !ok || shellparse.Scratch(rel) {
					continue
				}
				seen[rel] = true // Don't discover a skipped write or an output file.
				if w.Part < len(status) && status[w.Part].Ran {
					check := checkUnits[status[w.Part].Unit]
					if !w.Output || check == 0 || check > w.Part+1 {
						named[rel] = record.JournalRow{Kind: "edit", Text: rel, ShellPart: w.Part + 1, ShellOutput: w.Output}
					}
				}
			}
			for _, edit := range named {
				out = append(out, edit)
			}
			sort.Slice(out, func(i, j int) bool {
				if out[i].ShellPart == out[j].ShellPart {
					return out[i].Text < out[j].Text
				}
				return out[i].ShellPart < out[j].ShellPart
			})
			if len(out) >= maxEditRows {
				return out[:maxEditRows]
			}
		} else {
			for _, w := range shellparse.Writes(command, cwd) {
				if rel, ok := EditPath(ev.Checkout, w.Path); ok {
					add(rel, 0)
				}
			}
		}
		// A failed call may have made named writes before it failed. A dirty
		// file it didn't name gives no evidence that this call touched it.
		if modern && (ev.Kind == contract.PostToolFailure || commandRow.RunnerPart < 0 || strings.Contains(commandRow.RunnerParts, "-")) {
			return out
		}
		if discover, block := shellparse.Discover(command, cwd); discover && !block {
			part := 0
			if modern {
				part = -1
			}
			for _, rel := range unmentionedWrites(ev, env, seen) {
				add(rel, part)
				if len(out) == maxEditRows {
					break
				}
			}
		}
	}
	return out
}

func stopEvidence(ev contract.Event) bool { return ev.Agent == "claude-code" || ev.Agent == "codex" }

// unmentionedWrites is the files git shows changed that this command did
// not name and the session has not already recorded. More than a small
// batch is a bulk change: none of them are journaled as edits.
func unmentionedWrites(ev contract.Event, env Env, named map[string]bool) []string {
	now := now(env)
	since := now.Add(-2 * time.Minute)
	skip := map[string]bool{}
	for _, rel := range env.Attributed {
		skip[rel] = true
	}
	if stopEvidence(ev) {
		since = time.Time{}
		if duration := ev.Tool.Output.Duration; duration > 0 {
			since = now.Add(-duration)
		}
		if env.RecordDirectory != "" && ev.SessionID != "" {
			if h, err := openHooks(env.RecordDirectory); err == nil {
				rows, err := h.StopJournalAfter(ev.SessionID, 0, 4096)
				h.Close()
				if err != nil {
					return nil
				}
				if since.IsZero() && len(rows) > 0 {
					since, _ = time.Parse(time.RFC3339Nano, rows[0].TS)
				}
				for _, row := range rows {
					if row.Kind == "edit" {
						skip[row.Text] = true
					}
				}
			}
		}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 500*time.Millisecond)
	defer cancel()
	var patch string
	var untracked []string
	var ok bool
	if env.Share != nil {
		patch, untracked, ok = env.Share.Snapshot(ctx, ev.Checkout)
	} else {
		patch, untracked, ok = WorktreeSnapshot(ctx, ev.Checkout)
	}
	if !ok || since.IsZero() {
		return nil
	}
	dirty := SnapshotFiles(patch, untracked)
	var out []string
	for _, rel := range dirty {
		rel = filepath.ToSlash(rel)
		if named[rel] || skip[rel] || shellparse.Scratch(rel) || !filepath.IsLocal(filepath.FromSlash(rel)) {
			continue
		}
		info, err := os.Lstat(filepath.Join(filepath.FromSlash(ev.Checkout), filepath.FromSlash(rel)))
		if err != nil || !info.Mode().IsRegular() {
			continue
		}
		mod := info.ModTime()
		if mod.Before(since) || mod.After(now) && stopEvidence(ev) || mod.After(now.Add(2*time.Second)) {
			continue
		}
		out = append(out, rel)
		if len(out) > 32 {
			return nil
		}
	}
	return out
}

// shellWrote reports a finished shell call, including one whose check
// exited non-zero. A background or interrupted call has not finished.
func shellWrote(ev contract.Event) bool {
	t := ev.Tool
	if t == nil || t.Output == nil || t.Output.Interrupted || t.Output.Background {
		return false
	}
	switch ev.Kind {
	case contract.PostTool:
		return t.Output.OK
	case contract.PostToolFailure:
		return true
	}
	return false
}

func commandRow(ev contract.Event, t *contract.Tool) (record.JournalRow, bool) {
	if t == nil || t.Name != contract.ToolShell || strings.TrimSpace(t.Input.Command) == "" {
		return record.JournalRow{}, false
	}
	// Claude Code sends PostToolUse per call and PostToolBatch per batch;
	// commands are taken from the per-call events only, never twice.
	hostExit := ExitCode(ev, t)
	exit := hostExit
	output := ""
	if t.Output != nil {
		output = t.Output.Text
	}
	// A pipeline's own code is its last stage's: only a runner summary tells.
	exit, piped := PipelineExit(t.Input.Command, output, exit)
	// Codex 0.170 sends a shell result without its "Exit code:" header, and
	// its transcript can leave out a failed command's completion. A runner's
	// own summary then decides, as for a pipeline.
	if exit == nil && !piped && ev.Agent == "codex" {
		exit = runnerSummary(output)
	}
	row := record.JournalRow{Kind: "command", Text: boundCommand(Redact(strings.TrimSpace(t.Input.Command))), ExitCode: exit}
	if stopEvidence(ev) && t.Output != nil {
		row.ShellObserved = true
		if ev.Cwd != "" && ev.Checkout != "" && row.Text == strings.TrimSpace(t.Input.Command) {
			rel, err := filepath.Rel(filepath.FromSlash(ev.Checkout), filepath.FromSlash(ev.Cwd))
			row.RuleRootCommand = err == nil && rel == "."
		}
		// A run moved to the background has started and reports to the agent
		// when it ends, so Stop counts it with its result unknown. A run cut
		// short didn't finish.
		row.ShellIncomplete = t.Output.Interrupted
		if !row.ShellIncomplete {
			row.ShellExit = hostExit
			verdicts := summaryParts(row.Text, output)
			if len(verdicts) == 1 {
				row.RunnerPart = verdicts[0]
			} else if len(verdicts) > 1 {
				parts := []byte(strings.Repeat(".", max(verdicts[len(verdicts)-1], -verdicts[len(verdicts)-1])))
				for _, part := range verdicts {
					if part > 0 {
						parts[part-1] = '+'
					} else {
						parts[-part-1] = '-'
					}
				}
				row.RunnerParts = string(parts)
			}
		}
	}
	// Otherwise a Codex row keeps its call id: its transcript has the code. A
	// later reader (never the hook) looks it up there. A pipeline's transcript
	// code is its last stage's, so it gets none.
	if row.ExitCode == nil && !piped && ev.Agent == "codex" && t.UseID != "" && len(t.UseID) <= record.MaxCallID && utf8.ValidString(t.UseID) && !strings.ContainsRune(t.UseID, 0) {
		row.CallID = t.UseID
	}
	return row, true
}

// ExitCode is the command's exit code when the agent says it, else nil. A
// command moved to the background has none yet: its OK only means it started.
// Claude Code reports success on PostToolUse and the code on failure; Codex
// gives a code only when its output carries an "Exit code:" header.
func ExitCode(ev contract.Event, t *contract.Tool) *int {
	if t == nil || t.Output == nil || t.Output.Background {
		return nil
	}
	if t.Output.ExitCode != nil {
		c := *t.Output.ExitCode
		return &c
	}
	if ev.Kind == contract.PostTool && ev.Agent == "claude-code" && t.Output.OK {
		zero := 0
		return &zero
	}
	return nil
}

// Marks says when typed text doesn't count as "a person said it": pasted
// text, and prompts from scripts or CI. Accepted suggestions aren't in any
// hook payload today, so they can't be marked yet.
func Marks(ev contract.Event, getenv func(string) string) string {
	pasted := ev.Prompt != nil && (!ev.Prompt.Typed || Pasted(ev.Prompt.Text))
	scripted := Scripted(ev.Agent, getenv)
	switch {
	case pasted && scripted:
		return "pasted,scripted"
	case pasted:
		return "pasted"
	case scripted:
		return "scripted"
	}
	return ""
}

// Scripted reports a prompt sent by a script, an SDK or CI. Claude Code marks
// its SDK entry points (sheet 22: "Claude marks them sdk"); CI runners set CI.
func Scripted(agent string, getenv func(string) string) bool {
	if getenv == nil {
		return false
	}
	if v := strings.ToLower(getenv("CI")); v != "" && v != "0" && v != "false" {
		return true
	}
	for _, k := range []string{"GITHUB_ACTIONS", "GITLAB_CI", "BUILDKITE", "JENKINS_URL", "TF_BUILD"} {
		if getenv(k) != "" {
			return true
		}
	}
	if agent == "claude-code" && strings.HasPrefix(strings.ToLower(getenv("CLAUDE_CODE_ENTRYPOINT")), "sdk") {
		return true
	}
	return false
}

// Patterns compile on first use: this package is linked into the hook shim,
// which would otherwise pay for every compile on each start.
var (
	stackLine = sync.OnceValue(func() *regexp.Regexp {
		return regexp.MustCompile(`(?m)^(?:\s+at .+\(.+:\d+(?::\d+)?\)|\s+at [\w.$<>]+ \(|\s*File ".+", line \d+|Traceback \(most recent call last\):|diff --git |@@ -\d+(?:,\d+)? \+\d+|\s*--> .+:\d+:\d+|.+:\d+:\d+: (?:error|warning)\b)`)
	})
	logLine = sync.OnceValue(func() *regexp.Regexp { return regexp.MustCompile(`(?m)^\[?\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}`) })
)

// Pasted reports text that looks pasted rather than typed: long text, many
// lines, or the shapes of logs, stack traces and diffs. Hosts don't say
// whether text was pasted, so this is a starting heuristic (plan values are
// tuned by learning-02's tests); a miss only means the filter weighs it as
// typed.
func Pasted(text string) bool {
	if utf8.RuneCountInString(text) > 1500 {
		return true
	}
	lines := strings.Count(text, "\n") + 1
	if lines >= 20 {
		return true
	}
	if len(stackLine().FindAllStringIndex(text, 3)) >= 2 || len(logLine().FindAllStringIndex(text, 3)) >= 3 {
		return true
	}
	// A fenced block of five or more lines.
	if i := strings.Index(text, "```"); i >= 0 {
		if j := strings.Index(text[i+3:], "```"); j >= 0 && strings.Count(text[i:i+3+j], "\n") >= 6 {
			return true
		}
	}
	return false
}

type secretPattern struct {
	re   *regexp.Regexp
	repl string
}

// Mirrors src/knowledge/gates.ts SECRETS, plus MEX's own producer tokens, so
// both sides hold the same line.
var secretPatterns = sync.OnceValue(func() []secretPattern {
	return []secretPattern{
		{regexp.MustCompile(`-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)`), Redacted},
		{regexp.MustCompile(`\b(?:AKIA|ASIA)[A-Z0-9]{16}\b`), Redacted},
		{regexp.MustCompile(`\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|sk-(?:proj-|ant-)?[A-Za-z0-9_-]{20,}|xox[baprs]-[A-Za-z0-9-]{16,}|mexi_[A-Za-z0-9_-]{8,})`), Redacted},
		// A secret's name may carry a prefix: DB_PASSWORD, STRIPE_API_KEY, GITHUB_TOKEN.
		{regexp.MustCompile(`(?i)\b((?:[A-Za-z0-9]+_)*(?:api[_ -]?key|secret[_ -]?key|private[_ -]?key|signing[_ -]?key|access[_ -]?token|auth[_ -]?token|refresh[_ -]?token|client[_ -]?secret|password|passwd|pgpassword|pwd|authorization|secret|token|credentials?)\s*[:=]\s*["']?(?:Bearer\s+)?)[A-Za-z0-9_+/.=-]{8,}`), "${1}" + Redacted},
		{regexp.MustCompile(`(?i)\b(Bearer\s+)[A-Za-z0-9_+/.=-]{16,}`), "${1}" + Redacted},
		// A password in a URL of any scheme: https, postgres, redis, amqp.
		{regexp.MustCompile(`(?i)\b([a-z][a-z0-9+.-]*://[^\s/@:]*:)[^\s/@]+@`), "${1}" + Redacted + "@"},
	}
})

// Redacted replaces each secret.
const Redacted = "[secret removed]"

// Redact replaces anything that looks like a secret. The row is kept, so the
// person's last ask survives, but the secret never reaches the disk.
func Redact(text string) string {
	for _, p := range secretPatterns() {
		text = p.re.ReplaceAllString(text, p.repl)
	}
	return text
}

// HasSecret reports text Redact would change.
func HasSecret(text string) bool { return Redact(text) != text }

// boundCommand keeps a command inside MaxCommand without hiding a
// check that runs after a long script. A heredoc or here-string body
// is dropped first. One huge part keeps its head, as before. Several
// parts keep the tail, and a dropped head is marked so Stop does not
// guess whether a check in it ran after a write.
func boundCommand(command string) string {
	if len(command) <= MaxCommand {
		return command
	}
	compact := shellparse.CompactCommand(command)
	if len(compact) <= MaxCommand && utf8.ValidString(compact) {
		return compact
	}
	parts := shellparse.OrderedParts(compact)
	dropped := false
	if len(parts) > 0 && parts[0].Text == shellparse.TruncatedPart {
		dropped = true
		parts = parts[1:]
	}
	if len(parts) <= 1 && !dropped {
		return clip(compact, MaxCommand)
	}
	const mark = shellparse.TruncatedPart + "\n"
	var kept []string
	n := 0
	for i := len(parts) - 1; i >= 0; i-- {
		p := shrinkPart(parts[i].Text)
		if i+1 < len(parts) {
			p += " " + parts[i+1].Before + " "
		}
		if n+len(p) > MaxCommand-len(mark) {
			dropped = true
			break
		}
		kept = append(kept, p)
		n += len(p)
	}
	for i, j := 0, len(kept)-1; i < j; i, j = i+1, j-1 {
		kept[i], kept[j] = kept[j], kept[i]
	}
	out := strings.Join(kept, "")
	if dropped {
		out = mark + out
	}
	if len(out) > MaxCommand {
		return clip(out, MaxCommand)
	}
	return out
}

func shrinkPart(p string) string {
	const max = 160
	if len(p) <= max {
		return p
	}
	prog := p
	if i := strings.IndexAny(p, " \t"); i > 0 && i < 40 {
		prog = p[:i]
	} else if len(prog) > 20 {
		prog = clip(prog, 20)
	}
	return prog + " …"
}

func clip(s string, max int) string {
	if len(s) <= max {
		return s
	}
	cut := max
	for cut > 0 && !utf8.RuneStart(s[cut]) {
		cut--
	}
	return s[:cut]
}

// Save writes the event's rows to the journal. Errors are returned for tests;
// the hook ignores them.
func Save(ev contract.Event, env Env) error {
	rows := Rows(ev, env)
	if len(rows) == 0 || ev.SessionID == "" || env.RecordDirectory == "" {
		return nil
	}
	at := now(env)
	ts := at.UTC().Format(time.RFC3339Nano)
	if ev.Tool != nil {
		key := RuleEditKey(ev, *ev.Tool, at)
		for i := range rows {
			if rows[i].Kind == "edit" {
				rows[i].EditKey = key
			}
		}
	}
	if ev.AgentID != "" {
		// The real session's journal stays the person's. The edit is kept
		// under a bookkeeping session so only this agent's receipt can match it.
		saveSubagentEdits(ev, env, ts, rows)
		if env.Subagent == nil {
			return nil
		}
		return env.Subagent(ts, rows)
	}
	h, err := openHooks(env.RecordDirectory)
	if err != nil {
		return err
	}
	defer h.Close()
	return h.AppendJournal(record.Session{SessionID: ev.SessionID, Agent: ev.Agent, ProjectID: ev.ProjectID, Checkout: ev.Checkout}, ts, rows)
}

// RuleEditKey joins Claude Code's batch to its per-tool event. Agents
// without batches can use the shared clock of the capture and delivery call.
func RuleEditKey(ev contract.Event, tool contract.Tool, at time.Time) string {
	key := "time:" + at.UTC().Format(time.RFC3339Nano)
	if tool.UseID != "" && len(tool.UseID) <= record.MaxCallID {
		key = "call:" + tool.UseID
	} else if ev.Agent == "claude-code" || ev.Kind == contract.PostToolBatch {
		return ""
	}
	// A subagent sharing the main session must not share the main agent's key.
	material := ev.Agent + "\x00" + key
	if ev.AgentID != "" {
		material += "\x00" + ev.AgentID
	}
	sum := sha256.Sum256([]byte(material))
	return hex.EncodeToString(sum[:])
}

// subagentLedgerID is the journal session for one subagent's edits. The
// ledger joins it as mex:sub: || session || char(10) || agent. An id that
// cannot round-trip is skipped, and that edit stays unknown.
func subagentLedgerID(session, agent string) string {
	if session == "" || agent == "" || strings.ContainsRune(session, '\n') || strings.ContainsRune(agent, '\n') {
		return ""
	}
	id := "mex:sub:" + session + "\n" + agent
	if len(id) > 512 {
		return ""
	}
	return id
}

func saveSubagentEdits(ev contract.Event, env Env, ts string, rows []record.JournalRow) {
	if ev.ProjectID == "" || ev.Checkout == "" || env.RecordDirectory == "" {
		return
	}
	var edits []record.JournalRow
	var paths []string
	for _, r := range rows {
		if r.Kind != "edit" || r.Text == "" {
			continue
		}
		edits = append(edits, r)
		paths = append(paths, r.Text)
	}
	if len(edits) == 0 {
		return
	}
	h, err := openHooks(env.RecordDirectory)
	if err != nil {
		return
	}
	defer h.Close()
	if id := subagentLedgerID(ev.SessionID, ev.AgentID); id != "" {
		_ = h.AppendJournal(record.Session{
			SessionID: id, Agent: "subagent", ProjectID: ev.ProjectID, Checkout: ev.Checkout,
		}, ts, edits)
	}
	// Compaction and the hand-in read the main session's epoch, not the subagent's.
	session := record.Session{SessionID: ev.SessionID, Agent: ev.Agent, ProjectID: ev.ProjectID, Checkout: ev.Checkout}
	_ = h.NoteEdits(session, "", paths)
	_ = h.NoteEdits(session, ev.AgentID, paths)
}

func now(env Env) time.Time {
	if env.Now.IsZero() {
		return time.Now()
	}
	return env.Now
}

func openHooks(directory string) (*record.Hooks, error) {
	for _, name := range []string{"hooks.db", "hooks.db-wal", "hooks.db-shm"} {
		if !safefile.Regular(filepath.Join(directory, name)) {
			return nil, errRedirected
		}
	}
	return record.OpenHooks(record.Location{Directory: directory, Hooks: filepath.Join(directory, "hooks.db")})
}

type captureError string

func (e captureError) Error() string { return string(e) }

const errRedirected = captureError("redirected hooks database")

// SessionStart enforces journal retention (90 days or 200 MB, oldest first)
// in bounded steps. What the filter consumed stays: Node's journal.consumed
// setting is only its cursor, and a later import reads past sessions.
func SessionStart(ev contract.Event, env Env) error {
	if ev.AgentID != "" || ev.ProjectID == "" || env.RecordDirectory == "" {
		return nil
	}
	h, err := openHooks(env.RecordDirectory)
	if err != nil {
		return err
	}
	defer h.Close()
	_, err = h.TrimJournal(now(env))
	return err
}

// Hook prunes at session start, saves journal rows, and keeps continuity and
// strict-hint state. A journal error lets Stop abstain on an incomplete turn.
func Hook(ev contract.Event, env Env) error {
	if ev.SessionID == "" || ev.ProjectID == "" || env.RecordDirectory == "" {
		return nil
	}
	if ev.Kind == contract.SessionStart {
		_ = SessionStart(ev, env)
		prunePending(env)
		if ev.Source != "compact" {
			pruneCompactionRecovery(env)
		}
	}
	saveErr := Save(ev, env)
	_ = filterMetadata(ev, env)
	_ = keepContinuity(ev, env)
	_ = track(ev, env, func(session, entryID string) bool {
		h, err := openHooks(env.RecordDirectory)
		if err != nil {
			return true // unknown counts as delivered: never promote on doubt
		}
		defer h.Close()
		given, err := h.Delivered(session, entryID)
		return err != nil || given
	})
	return saveErr
}

// prunePending drops strict-rule state left by sessions that ended mid-pair.
func prunePending(env Env) {
	dir := filepath.Join(env.RecordDirectory, "capture-pending")
	entries, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	cutoff := now(env).Add(-48 * time.Hour)
	for i, e := range entries {
		if i >= 1024 {
			return
		}
		if info, err := e.Info(); err == nil && info.Mode().IsRegular() && info.ModTime().Before(cutoff) {
			_ = os.Remove(filepath.Join(dir, e.Name()))
		}
	}
}
