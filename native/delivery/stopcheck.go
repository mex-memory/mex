package delivery

// Proof checks at Stop (plan sheet 42, layer E; surface-01). When the agent
// is about to end a turn in which it edited files, MEX checks only what it
// saw itself in that turn: the capture journal's edits and commands, the
// session's changed lines and the light entry snapshot. It never runs a
// repo command. A failing check sends the agent back once, with one reason
// naming every check that failed and what to do next.
//
// Never twice: the checks share the speed bump's once-per-rule state for the
// epoch, a stop the host marks as already continuing (stop_active) is never
// sent back, and nothing is sent back when that state can't be saved. Any
// error gives the empty reply. A rule the agent already went past a speed
// bump to break is named once, for the person, on that turn's stop. A stop
// that sends the agent back also says, in one short line, what was asked.
// Neither line is a second send-back, and neither is sent when nothing happened.

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"math"
	"os"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/graph"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/index/shift"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
	"github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

const (
	// A Stop needs a complete turn to tell whether a check is missing.
	stopJournalRows = 4096
	// stopMaxObligations bounds the CI obligations one reason names.
	stopMaxObligations = 4
	// stopMaxNamed bounds the files or tests one line names.
	stopMaxNamed = 4
	// stopTestsRule is the budget id of the direct-tests check: one rule.
	stopTestsRule = "mex:direct-tests"
)

// stopFinding is one failed check: the rule it spends from the shared
// budget, and its line in the reason.
type stopFinding struct {
	rule             string
	line             string
	title, checkKind string
	proof            []string
	// files are the checkout-relative files the finding is about.
	files []string
}

// stopTurn is what the journal says happened since the last stop.
type stopTurn struct {
	rows      []record.JournalEntry
	editIndex map[int64]int
	parsed    map[int64]stopCommand
	shellCall map[int64]int64
	// lastEdit is each edited file's last edit row id.
	lastEdit   map[string]int64
	proofEdits map[string]int64
	changed    ChangedLines
	// commands is true when the turn ran a shell command.
	commands bool
}

// StopChecks decides one stop event. The caller passes only events from
// agents whose profile can send the agent back at Stop.
func StopChecks(ev contract.Event, env Environment) (reply contract.Reply) {
	if env.CaptureDisabled || ev.Kind != contract.Stop || ev.SessionID == "" || ev.AgentID != "" || ev.ProjectID == "" || ev.Checkout == "" || env.RecordDirectory == "" {
		return contract.Reply{}
	}
	if env.fault("stop-check") {
		return contract.Reply{}
	}
	// No record yet means no journal: a stop never creates one.
	hooksDB := filepath.Join(env.RecordDirectory, "hooks.db")
	if _, err := os.Stat(hooksDB); err != nil {
		return contract.Reply{}
	}
	h, err := record.OpenHooks(record.Location{Directory: env.RecordDirectory, Hooks: hooksDB})
	if err != nil {
		env.fail("stop-check", err)
		return contract.Reply{}
	}
	if env.KeepStopRecord != nil {
		defer env.KeepStopRecord(h)
	} else {
		defer h.Close()
	}

	// The turn: the journal rows since the last stop this session handled.
	// The cursor moves on every stop, sent back or not, so each turn is read
	// once.
	cursorFile := stopCursorPath(env.RecordDirectory, ev)
	cursor := loadStopCursor(cursorFile)
	previousStop, _ := time.Parse(time.RFC3339Nano, cursor.At)
	gap := env.StopCaptureGap.After(previousStop)
	rows, err := h.StopJournalAfter(ev.SessionID, cursor.Last, stopJournalRows)
	if err != nil {
		env.fail("stop-check", err)
		return contract.Reply{}
	}
	if len(rows) == 0 && !gap {
		return contract.Reply{}
	}
	now := env.Now
	if now.IsZero() {
		now = time.Now()
	}
	last := cursor.Last
	if len(rows) > 0 {
		last = rows[0].ID
	}
	if err := saveStopCursor(cursorFile, stopCursor{Last: last, At: now.UTC().Format(time.RFC3339Nano)}); err != nil {
		env.fail("stop-check", err)
		return contract.Reply{} // without a cursor the next stop could read this turn again
	}
	if ev.StopActive || gap || len(rows) > stopJournalRows {
		return contract.Reply{}
	}
	slices.Reverse(rows)
	turn := readTurn(rows, env.StopEdits)
	if len(turn.lastEdit) == 0 && !turn.commands {
		return contract.Reply{}
	}
	since := sync.OnceValue(func() time.Time { return turnStart(h, ev, cursor) })

	epoch, _, err := h.CurrentEpoch(ev.SessionID, ev.AgentID)
	if err != nil {
		env.fail("stop-check", err)
		return contract.Reply{}
	}
	budgetFile := bumpStatePath(env.RecordDirectory, ev)
	state := loadBumpState(budgetFile, epoch.Number)
	defer func() {
		if env.SessionActivity != nil {
			return
		}
		line := state.takeCrossingLine()
		if line == "" {
			return
		}
		if err := state.save(budgetFile); err != nil {
			env.fail("stop-check", err)
			return // untold on disk, so a later stop can still say it
		}
		if reply.PersonLine == "" {
			reply.PersonLine = line
		} else {
			reply.PersonLine += " " + line
		}
	}()

	var found []stopFinding
	if len(turn.lastEdit) > 0 {
		if snap, err := entries.LoadLight(env.RecordDirectory, env.Home, ev.ProjectID, ev.Checkout); err == nil {
			broadLearned := entries.CheckoutBroadLearned(env.RecordDirectory, ev.ProjectID, ev.Checkout)
			senv := &shapeEnv{recordDirectory: env.RecordDirectory, project: ev.ProjectID, checkout: ev.Checkout, hooks: h}
			defer senv.close()
			var full map[[2]string]*entries.Item
			fullItem := func(it *entries.Item) *entries.Item {
				if !snap.Light {
					return it
				}
				if full == nil {
					full = map[[2]string]*entries.Item{}
					if loaded, err := entries.Load(env.RecordDirectory, env.Home, ev.ProjectID, ev.Checkout); err == nil {
						for i := range loaded.Items {
							item := &loaded.Items[i]
							full[[2]string{item.Level, item.Entry.ID}] = item
						}
					}
				}
				item := full[[2]string{it.Level, it.Entry.ID}]
				if item == nil || item.Hash != it.Hash {
					return nil
				}
				return item
			}
			supported := func(it *entries.Item, rel string) bool {
				e := it.Entry
				v, ok, err := h.VerdictOf(ev.ProjectID, ev.Checkout, e.ID)
				if err != nil || (ok && (v.Verdict == broken || v.Verdict == changed)) {
					return false
				}
				if !e.Learned() {
					if e.Evidence == "mined" && (!ok || v.Verdict != held) {
						return false
					}
					item := fullItem(it)
					verdict := unknown
					if ok {
						verdict = v.Verdict
					}
					return item != nil && shape(candidate{item: item, rel: rel}, verdict, senv).action == "given"
				}
				// A Stop finding sends the agent back. A pointer cannot justify
				// that decision, even when the finding otherwise matched.
				if !ok || v.Verdict != held {
					return false
				}
				item := fullItem(it)
				return item != nil && shape(candidate{item: item, rel: rel}, held, senv).action == "given"
			}
			found = append(found, generatedFindings(ev, &snap, turn, state, broadLearned, supported, fullItem)...)
			found = append(found, obligationFindings(&snap, turn, state, broadLearned, supported)...)
			found = append(found, followFindings(ev, &snap, turn, state, broadLearned, supported, since)...)
		}
		if !state.Stopped[stopTestsRule] {
			if f, ok := directTestsFinding(ev, env, turn, found); ok {
				found = append(found, f)
			}
		}
	}
	if !state.Stopped[stopLockfileRule] {
		if f, ok := lockfileFinding(ev, env, turn, since); ok {
			found = append(found, f)
		}
	}
	if len(found) == 0 {
		return contract.Reply{}
	}
	for _, f := range found {
		state.Stopped[f.rule] = true
	}
	if err := state.save(budgetFile); err != nil {
		env.fail("stop-check", err)
		return contract.Reply{} // without a record it could send back twice
	}
	recordStopActivity(ev, env, epoch.Number, found)
	noteStopViolations(ev, env, found)
	line := stopPersonLine(found)
	if ev.Agent != "claude-code" && ev.Agent != "codex" {
		line = previousStopPersonLine(found)
	}
	return contract.Reply{Decision: contract.Deny, Reason: stopMessage(found), PersonLine: line}
}

func noteStopViolations(ev contract.Event, env Environment, found []stopFinding) {
	var monitor *PatternMonitor
	now := env.Now
	if now.IsZero() {
		now = time.Now()
	}
	for _, f := range found {
		// File-only follow-ups have their own session record and never enter
		// the pattern digest. They don't need a second write to that monitor.
		if f.checkKind != "follow" && strings.HasPrefix(f.rule, "mx_") {
			if monitor == nil {
				monitor = loadMonitor(env.RecordDirectory, ev.ProjectID)
			}
			monitor.note(f.rule, false, true, now)
		}
	}
	if monitor != nil {
		_ = monitor.save(env.RecordDirectory, ev.ProjectID)
	}
}

func previousStopPersonLine(found []stopFinding) string {
	if len(found) != 1 {
		return fmt.Sprintf("MEX asked the agent to follow up on %d checks before finishing.", len(found))
	}
	if found[0].checkKind == "follow" && len(found[0].proof) > 0 {
		return "MEX asked the agent to add " + found[0].proof[0] + " before finishing."
	}
	switch found[0].rule {
	case stopTestsRule:
		return "MEX asked the agent to run the tests before finishing."
	case stopLockfileRule:
		return "MEX asked the agent to fix the lockfile before finishing."
	default:
		return "MEX asked the agent to follow up on a check before finishing."
	}
}

// stopPersonLine is the one sentence the person sees. The reason is what the
// model is sent back with; this line is not that text.
func stopPersonLine(found []stopFinding) string {
	if len(found) == 0 {
		return ""
	}
	asks := make([]string, 0, len(found))
	for _, f := range found {
		switch {
		case (f.checkKind == "command" || f.checkKind == "tests") && len(f.proof) > 0:
			asks = append(asks, "run "+f.proof[0])
		case f.checkKind == "lockfile" && len(f.files) > 0:
			asks = append(asks, "fix "+f.files[0])
		case f.checkKind == "generated" && len(f.files) > 0:
			asks = append(asks, "regenerate "+f.files[0])
		case f.checkKind == "follow" && len(f.proof) > 0:
			asks = append(asks, "add "+joinOr(f.proof, "and"))
		case f.title != "":
			asks = append(asks, "follow up on "+f.title)
		default:
			asks = append(asks, "follow up on a check")
		}
	}
	return "asked the agent to " + joinOr(asks, "and") + " before finishing"
}

// readTurn indexes a turn's edit rows. Commands are matched in order later.
// StopEdit is bounded, local metadata about a journal edit, without file text.
type StopEdit struct {
	Path          string        `json:"path"`
	At            string        `json:"at"`
	Ranges        []shift.Range `json:"ranges,omitempty"`
	Placed        bool          `json:"placed,omitempty"`
	Documentation bool          `json:"documentation,omitempty"`
	Whole         bool          `json:"whole,omitempty"`
	// Shell spans already use the worktree's line numbers.
	ShellSpans []LineSpan `json:"shell_spans,omitempty"`
}

func readTurn(rows []record.JournalEntry, edits []StopEdit) stopTurn {
	t := stopTurn{rows: rows, lastEdit: map[string]int64{},
		proofEdits: map[string]int64{}, changed: ChangedLines{}, editIndex: map[int64]int{},
		parsed: map[int64]stopCommand{}, shellCall: map[int64]int64{}}
	var commandID int64
	for i := len(rows) - 1; i >= 0; i-- {
		switch row := rows[i]; {
		case row.Kind == "command":
			commandID = row.ID
		case row.Kind == "edit" && (row.ShellPart > 0 || row.ShellPart == -1) && commandID != 0:
			t.shellCall[row.ID] = commandID
		default:
			commandID = 0
		}
	}
	byTool := make(map[[2]string]StopEdit, len(edits))
	for _, edit := range edits {
		key := [2]string{edit.Path, edit.At}
		if _, exists := byTool[key]; exists {
			byTool[key] = StopEdit{} // Can't tell which ranges belong to which edit.
		} else {
			byTool[key] = edit
		}
	}
	for i, r := range rows {
		switch {
		case r.Kind == "edit" && r.Text != "":
			t.editIndex[r.ID] = i
			t.lastEdit[r.Text] = r.ID
			if !shift.DocumentationPath(r.Text) {
				generated := false
				if commandID := t.shellCall[r.ID]; commandID != 0 {
					// Writes and their command are appended in one transaction.
					for _, command := range rows[i+1 : min(i+66, len(rows))] {
						if command.ID == commandID {
							generated = t.command(command).generatedAt(r)
							break
						}
					}
				}
				edit, known := byTool[[2]string{r.Text, r.TS}]
				if generated {
					delete(t.proofEdits, r.Text)
					delete(t.changed, r.Text)
				} else if !known || !edit.Documentation && (edit.Placed || edit.Whole || r.ShellPart > 0) {
					t.proofEdits[r.Text] = r.ID
				}
				if r.ShellPart > 0 && len(edit.ShellSpans) > 0 {
					t.changed.RecordWorktreeDiff(ChangedLines{r.Text: edit.ShellSpans})
				} else {
					t.changed.apply(r.Text, edit.Ranges, edit.Placed, !edit.Documentation, true)
				}
			}
		case r.Kind == "command":
			t.commands = true
		}
	}
	return t
}

// turnStart is when the turn began: the previous stop's time, else the
// session's start.
func turnStart(h *record.Hooks, ev contract.Event, cursor stopCursor) time.Time {
	if at, err := time.Parse(time.RFC3339Nano, cursor.At); err == nil {
		return at
	}
	if s, err := h.Session(ev.SessionID); err == nil && s != nil {
		if at, err := time.Parse(time.RFC3339Nano, s.StartedAt); err == nil {
			return at
		}
	}
	return time.Time{}
}

// ranAfter reports whether a command after the edit's row covers it.
// Edits and the command from one shell call share a timestamp: the check
// counts only when it runs after the writing parts. A check whose own exit
// is the command's non-zero status does not count. When the order cannot
// be known, the command covers the edit, so Stop does not send the agent back.
func (t stopTurn) ranAfter(after int64, match func(segment string) bool) bool {
	index, found := t.editIndex[after]
	if !found {
		return false
	}
	for _, r := range t.rows[index+1:] {
		if r.Kind != "command" {
			continue
		}
		if t.coveredBy(t.rows[index], r, match) {
			return true
		}
	}
	return false
}

func (t stopTurn) coveredBy(edit, command record.JournalEntry, match func(string) bool) bool {
	if command.ID <= edit.ID {
		return false
	}
	part := 0
	if t.shellCall[edit.ID] == command.ID {
		part = edit.ShellPart
	}
	// A discovered edit has one post-call snapshot. Even a check can write
	// files. Without an intermediate observation a passing check in that
	// same call might have covered the file, so leave it alone.
	return t.command(command).covers(part, edit.ShellPart == 0 && edit.TS != "" && command.TS == edit.TS, match)
}

func (t stopTurn) commandOutput(editID int64, match func(string) bool) bool {
	index := t.editIndex[editID]
	edit := t.rows[index]
	commandID := t.shellCall[editID]
	if commandID == 0 || !edit.ShellOutput {
		return false
	}
	for _, command := range t.rows[index+1:] {
		if command.ID == commandID {
			return t.command(command).ranInUnit(edit.ShellPart, match)
		}
	}
	return false
}

func (c stopCommand) ranInUnit(part int, match func(string) bool) bool {
	if part <= 0 || part > len(c.parts) {
		return false
	}
	unit := c.status[part-1].Unit
	for i, p := range c.parts[:part] {
		if c.status[i].Unit == unit && c.status[i].Ran && match(shellparse.WithoutRedirects(p.Text)) {
			return true
		}
	}
	return false
}

type stopCommand struct {
	parts  []shellparse.Part
	status []shellparse.PartStatus
}

func (t stopTurn) command(r record.JournalEntry) stopCommand {
	if r.ShellIncomplete {
		return stopCommand{}
	}
	if c, known := t.parsed[r.ID]; known {
		return c
	}
	parts := shellparse.OrderedParts(r.Text)
	exit := r.ShellExit
	if exit == nil && r.RunnerPart == 0 && r.RunnerParts == "" && !r.ShellObserved {
		exit = r.ExitCode
	}
	c := stopCommand{parts: parts, status: shellparse.PartStatuses(parts, exit, r.RunnerVerdicts()...)}
	t.parsed[r.ID] = c
	return c
}

// commandAfter reports whether there's a command row after the edit.
func (t stopTurn) commandAfter(after int64) bool {
	for _, r := range t.rows {
		if r.ID > after && r.Kind == "command" {
			return true
		}
	}
	return false
}

func (c stopCommand) covers(writePart int, legacySame bool, match func(segment string) bool) bool {
	if len(c.parts) > 0 && c.parts[0].Text == shellparse.TruncatedPart {
		return true
	}
	firstWriter := len(c.parts)
	if legacySame {
		// Old journal rows can only tell where the first possible write was.
		for i, part := range c.parts {
			if c.status[i].Ran && contentWriter(part.Text, match) {
				firstWriter = i
				break
			}
		}
	}
	for i, part := range c.parts {
		if !c.status[i].CouldPass || !match(shellparse.WithoutRedirects(part.Text)) {
			continue
		}
		if writePart > 0 && (writePart > len(c.parts) || c.status[i].Unit <= c.status[writePart-1].Unit) {
			continue
		}
		if !legacySame || firstWriter == len(c.parts) || c.status[i].Unit >= c.status[firstWriter].Unit {
			return true
		}
	}
	return false
}

// contentWriter is a part that can change a repo file. The check itself,
// a read, and a comment are not writers. A removal is: the check has to
// follow it when the removal is the only change.
func contentWriter(part string, match func(string) bool) bool {
	part = strings.TrimSpace(part)
	if part == "" || strings.HasPrefix(part, "#") || match(part) || shellparse.ProvenReadOnly(part) {
		return false
	}
	return true
}

// â”€â”€ CI obligations â”€â”€

// obligationFindings: knowledge-08's CI path obligations ("after changes in
// X, run Y") whose area the turn edited, where none of their commands ran
// after the last edit in that area. A check counts when it ran after that
// edit, and not when the hook can see that the check itself failed.
func obligationFindings(snap *entries.Snapshot, turn stopTurn, state *bumpState, broadLearned func(*entries.Entry) bool, supported func(*entries.Item, string) bool) []stopFinding {
	var out []stopFinding
	for i := range snap.Items {
		it := &snap.Items[i]
		e := it.Entry
		if e == nil || !stopObligation(e) || it.NeedsHintGate || state.Stopped[e.ID] {
			continue
		}
		commands := obligationCommands(e)
		if len(commands) == 0 {
			continue
		}
		var edited []string
		for rel := range turn.proofEdits {
			if inScope(it, rel) {
				edited = append(edited, rel)
			}
		}
		if len(edited) == 0 {
			continue
		}
		matches := func(segment string) bool {
			for _, c := range commands {
				if sameCommand(segment, c) {
					return true
				}
			}
			return false
		}
		var latest record.JournalEntry
		for i := len(turn.rows) - 1; i >= 0; i-- {
			row := turn.rows[i]
			if row.Kind == "command" && turn.command(row).covers(0, false, matches) {
				latest = row
				break
			}
		}
		edited = slices.DeleteFunc(edited, func(rel string) bool {
			id := turn.proofEdits[rel]
			return turn.commandOutput(id, matches) || turn.coveredBy(turn.rows[turn.editIndex[id]], latest, matches)
		})
		if len(edited) == 0 {
			continue
		}
		sort.Strings(edited)
		if broadLearned(e) || !supported(it, edited[0]) {
			continue
		}
		out = append(out, stopFinding{rule: e.ID, files: edited, title: e.OneLine, checkKind: "command", proof: commands, line: obligationLine(e, edited, commands)})
		if len(out) == stopMaxObligations {
			break
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].rule < out[j].rule })
	return out
}

// obligationCommands are the commands an obligation's command checks name.
func obligationCommands(e *entries.Entry) []string {
	var out []string
	for _, c := range e.Checks {
		if c.Kind != "command" {
			continue
		}
		if run, ok := c.Target["run"].(string); ok && strings.TrimSpace(run) != "" && !contains(out, run) {
			out = append(out, strings.TrimSpace(run))
		}
	}
	return out
}

// stopObligation is a procedure mined from CI or from a finish line in a
// root instruction file. Both name a command the agent was told to run.
func stopObligation(e *entries.Entry) bool {
	return e.Kind == "procedure" && (e.Source.Type == "ci" || e.Source.Type == "rule-file")
}

func obligationLine(e *entries.Entry, edited, commands []string) string {
	run := make([]string, len(commands))
	for i, c := range commands {
		run[i] = "`" + c + "`"
	}
	if e.Source.Type == "rule-file" {
		file := e.Source.Ref
		if file == "" {
			file = "the repo instructions"
		}
		return fmt.Sprintf("You edited %s. `%s` says to run %s before you finish, and %s not run since your last edit. Run %s now. (%s)",
			namedFiles(edited), file, joinOr(run, "and"), pick(len(run), "it has", "they have"), joinOr(run, "and"), e.ID)
	}
	where := ""
	if e.Source.Ref != "" {
		where = " in `" + e.Source.Ref + "`"
	}
	return fmt.Sprintf("You edited %s. CI runs %s%s for changes there, and %s not run since your last edit there. Run %s now. (%s)",
		namedFiles(edited), joinOr(run, "and"), where, pick(len(run), "it has", "they have"), joinOr(run, "and"), e.ID)
}

// sameCommand reports whether one shell segment runs an obligation's
// command. Whitespace and leading environment assignments are ignored, so
// are extra arguments after the command. A package script also matches when
// it ran through the same manager from inside its package (`cd
// packages/api && npm test` for `npm run -w packages/api test`).
func sameCommand(segment, command string) bool {
	got, want := commandWords(segment), commandWords(command)
	if len(got) == 0 || len(want) == 0 {
		return false
	}
	if len(got) >= len(want) && equalWords(got[:len(want)], want) {
		return true
	}
	gm, gs := scriptOf(got)
	wm, ws := scriptOf(want)
	return gs != "" && gm == wm && gs == ws
}

func commandWords(segment string) []string {
	words := shellparse.Words(strings.TrimSpace(segment))
	for len(words) > 0 && envAssignment(words[0]) {
		words = words[1:]
	}
	return words
}

func envAssignment(w string) bool {
	eq := strings.IndexByte(w, '=')
	if eq <= 0 {
		return false
	}
	for i, c := range w[:eq] {
		if !(c == '_' || c >= 'A' && c <= 'Z' || c >= 'a' && c <= 'z' || i > 0 && c >= '0' && c <= '9') {
			return false
		}
	}
	return true
}

func equalWords(a, b []string) bool {
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

var scriptManagers = map[string]bool{"npm": true, "pnpm": true, "yarn": true, "bun": true}

// scriptFlagValues are the manager flags whose next word is a value, not the
// script.
var scriptFlagValues = map[string]bool{"-w": true, "--workspace": true, "--filter": true, "-F": true, "-C": true, "--dir": true, "--prefix": true, "--cwd": true}

// scriptOf names the manager and package script a command runs, or "".
func scriptOf(words []string) (manager, script string) {
	if len(words) < 2 || !scriptManagers[path.Base(words[0])] {
		return "", ""
	}
	manager = path.Base(words[0])
	for i := 1; i < len(words); i++ {
		w := words[i]
		switch {
		case w == "--":
			return "", ""
		case scriptFlagValues[w]:
			i++
		case strings.HasPrefix(w, "-"):
		case w == "run" || w == "run-script":
		case w == "workspace" && manager == "yarn":
			i++
		default:
			return manager, w
		}
	}
	return "", ""
}

// â”€â”€ Direct tests â”€â”€

// directTestsFinding: the definitions this turn changed have tests that call
// them directly, and no test command after the last edit to those files ran
// the whole suite or named one of those tests. Filename conventions supply
// a counterpart when there is no direct graph evidence.
func directTestsFinding(ev contract.Event, env Environment, turn stopTurn, obligations []stopFinding) (stopFinding, bool) {
	covered := map[string]bool{}
	for _, f := range obligations {
		for _, rel := range f.files {
			covered[rel] = true
		}
	}
	turnChanges := turn.changed
	if env.Changed != nil {
		// Direct callers can supply their own exact ranges.
		turnChanges = ChangedLines{}
		root, err := place.AbsolutePath(ev.Checkout)
		if err != nil {
			return stopFinding{}, false
		}
		for file, spans := range env.Changed {
			if rel, ok := place.RelativeToCheckout(root, file); ok {
				turnChanges[rel] = spans
			}
		}
	}
	cover := newScriptCover(ev.Checkout)
	wholeSuite := func(segment string) bool { return commandCoversTests(segment, cover) }
	changed := ChangedLines{}
	var sourceFiles []string
	for rel := range turn.proofEdits {
		if covered[rel] || graph.TestPath(rel) || shift.DocumentationPath(rel) ||
			turn.commandOutput(turn.proofEdits[rel], wholeSuite) {
			continue
		}
		sourceFiles = append(sourceFiles, rel)
	}
	sort.Strings(sourceFiles)
	if len(sourceFiles) > maxChangedFiles {
		return stopFinding{}, false
	}
	for _, rel := range sourceFiles {
		spans := turnChanges[rel]
		if len(spans) > 0 && spans[len(spans)-1].To != math.MaxInt32 &&
			!turn.ranAfter(turn.proofEdits[rel], wholeSuite) {
			changed[rel] = spans
		}
	}
	fallback := ev.Agent == "claude-code" || ev.Agent == "codex"
	if len(changed) == 0 && !fallback {
		return stopFinding{}, false
	}
	symbols := map[string][]graph.Symbol{}
	var view graph.View
	if len(changed) > 0 {
		var ix *index.Reader
		var done func()
		view, ix, done = graphViewIndex(ev, env)
		if done != nil {
			defer done()
			for _, def := range changedDefinitions(view, ix, changed, true) {
				symbols[def.Path] = append(symbols[def.Path], def)
			}
		}
	}
	var root *os.Root
	defer func() {
		if root != nil {
			root.Close()
		}
	}()
	var direct, names, conventional []string
	for _, rel := range sourceFiles {
		tests, definitions := directTests(view, symbols[rel])
		fromGraph := len(tests) > 0
		if !fromGraph {
			if !fallback || path.Ext(rel) != ".rs" && len(conventionPaths(rel)) == 0 {
				continue
			}
			if root == nil {
				var err error
				root, err = os.OpenRoot(ev.Checkout)
				if err != nil {
					break
				}
			}
			if info, err := root.Stat(filepath.FromSlash(rel)); err != nil || !info.Mode().IsRegular() {
				continue
			}
			tests = conventionTests(root, rel, turnChanges[rel])
		}
		if len(tests) == 0 || turn.ranAfter(turn.proofEdits[rel], func(segment string) bool {
			if !fromGraph && !conventionRunner(segment, rel) {
				return false
			}
			return wholeSuite(segment) || !cover.notTests[segment] && testCommand(segment) && namesAny(segment, tests)
		}) {
			continue
		}
		if fromGraph {
			direct = append(direct, tests...)
			names = append(names, definitions...)
		} else {
			conventional = append(conventional, tests...)
		}
	}
	if len(direct) == 0 && len(conventional) == 0 {
		return stopFinding{}, false
	}
	line := ""
	if len(direct) > 0 {
		sort.Strings(direct)
		sort.Strings(names)
		direct, names = slices.Compact(direct), slices.Compact(names)
		line = fmt.Sprintf("Your edit is near %s. No test run since your last edit included the %s that %s %s directly: %s. Run %s now.",
			namedFiles(names), pick(len(direct), "test", "tests"), pick(len(direct), "calls", "call"), pick(len(names), "it", "them"),
			namedFiles(direct), pick(len(direct), "it", "them"))
	}
	if len(conventional) > 0 {
		sort.Strings(conventional)
		conventional = slices.Compact(conventional)
		line = strings.TrimSpace(line + " Run the matching " + pick(len(conventional), "test", "tests") +
			" for your edited files: " + namedFiles(conventional) + ".")
	}
	tests := append(append([]string{}, direct...), conventional...)
	return stopFinding{rule: stopTestsRule, title: "Direct tests", checkKind: "tests", proof: tests, files: tests, line: line}, true
}

// namesAny reports a command word naming one of the test files: the path,
// a path ending in it, its folder, or its file name.
func namesAny(segment string, tests []string) bool {
	words := shellparse.Words(segment)
	if len(words) < 2 {
		return false
	}
	for _, w := range words[1:] {
		if strings.HasPrefix(w, "-") {
			continue
		}
		w = strings.TrimPrefix(path.Clean(strings.ReplaceAll(w, "\\", "/")), "./")
		if w == "." || w == "" {
			continue
		}
		for _, t := range tests {
			if t == w || strings.HasSuffix(t, "/"+w) || strings.HasPrefix(t, strings.TrimSuffix(w, "/")+"/") || path.Base(t) == w {
				return true
			}
		}
	}
	return false
}

// â”€â”€ The reason â”€â”€

func stopMessage(found []stopFinding) string {
	var b strings.Builder
	b.WriteString("MEX is sending you back once before you finish. From what it saw this turn:")
	for _, f := range found {
		b.WriteString("\n\n- ")
		b.WriteString(f.line)
	}
	b.WriteString("\n\nIf a command can't run here, tell the person why instead of skipping it. MEX won't send you back for these again.")
	return b.String()
}

func namedFiles(files []string) string {
	shown := files
	if len(shown) > stopMaxNamed {
		shown = shown[:stopMaxNamed]
	}
	parts := make([]string, len(shown))
	for i, f := range shown {
		parts[i] = "`" + f + "`"
	}
	text := strings.Join(parts, ", ")
	if rest := len(files) - len(shown); rest > 0 {
		text += fmt.Sprintf(" and %d more", rest)
	}
	return text
}

func joinOr(items []string, word string) string {
	switch len(items) {
	case 0:
		return ""
	case 1:
		return items[0]
	}
	return strings.Join(items[:len(items)-1], ", ") + " " + word + " " + items[len(items)-1]
}

// pick is one for a count of one, else many.
func pick(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

// â”€â”€ The turn cursor â”€â”€

// stopCursor is the last journal row a stop in this session has read, and
// when that stop ran.
type stopCursor struct {
	Last int64  `json:"last"`
	At   string `json:"at,omitempty"`
}

func stopCursorPath(recordDirectory string, ev contract.Event) string {
	sum := sha256.Sum256([]byte(ev.Agent + "\x00" + ev.SessionID + "\x00" + ev.AgentID))
	return filepath.Join(recordDirectory, "stop-turn", hex.EncodeToString(sum[:12])+".json")
}

// PruneStopCursors removes turn cursors older than the journal keeps rows.
// Such a cursor points at rows already gone, so a resumed session loses
// nothing. Bounded like the other session-file prunes.
func PruneStopCursors(recordDirectory string, now time.Time) {
	if recordDirectory == "" {
		return
	}
	dir := filepath.Join(recordDirectory, "stop-turn")
	files, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for i, f := range files {
		if i >= 256 {
			return
		}
		if info, err := f.Info(); err == nil && info.Mode().IsRegular() && now.Sub(info.ModTime()) > record.JournalMaxAge {
			_ = os.Remove(filepath.Join(dir, f.Name()))
		}
	}
}

func loadStopCursor(file string) stopCursor {
	var c stopCursor
	if data, err := os.ReadFile(file); err == nil && len(data) < 4096 {
		_ = json.Unmarshal(data, &c)
	}
	c.Last = max(c.Last, 0)
	return c
}

func saveStopCursor(file string, c stopCursor) error {
	if err := os.MkdirAll(filepath.Dir(file), 0o700); err != nil {
		return err
	}
	data, err := json.Marshal(c)
	if err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", file, os.Getpid())
	if err := os.WriteFile(tmp, data, 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, file); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}
