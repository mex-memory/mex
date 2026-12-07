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
	"sort"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/graph"
	"github.com/mex-memory/mex/native/index/shift"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
	"github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

const (
	// stopJournalRows bounds the journal rows one stop reads. A longer turn
	// is read in parts: the rows past the bound are read at the next stop.
	stopJournalRows = 2048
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
	rule string
	line string
	// files are the checkout-relative files the finding is about.
	files []string
}

// stopTurn is what the journal says happened since the last stop.
type stopTurn struct {
	rows []record.JournalEntry
	// lastEdit is each edited file's last edit row id, and lastEditAt the
	// time that row was written, after the edit.
	lastEdit   map[string]int64
	lastEditAt map[string]time.Time
	proofEdits map[string]int64
	changed    ChangedLines
	// commands is true when the turn ran a shell command.
	commands bool
	// since is when the turn began: the previous stop, else the session's
	// start. Zero when neither is known.
	since time.Time
}

// StopChecks decides one stop event. The caller passes only events from
// agents whose profile can send the agent back at Stop.
func StopChecks(ev contract.Event, env Environment) (reply contract.Reply) {
	if ev.Kind != contract.Stop || ev.SessionID == "" || ev.AgentID != "" || ev.ProjectID == "" || ev.Checkout == "" || env.RecordDirectory == "" {
		return contract.Reply{}
	}
	// No record yet means no journal: a stop never creates one.
	hooksDB := filepath.Join(env.RecordDirectory, "hooks.db")
	if _, err := os.Stat(hooksDB); err != nil {
		return contract.Reply{}
	}
	h, err := record.OpenHooks(record.Location{Directory: env.RecordDirectory, Hooks: hooksDB})
	if err != nil {
		return contract.Reply{}
	}
	defer h.Close()

	// The turn: the journal rows since the last stop this session handled.
	// The cursor moves on every stop, sent back or not, so each turn is read
	// once.
	cursorFile := stopCursorPath(env.RecordDirectory, ev)
	cursor := loadStopCursor(cursorFile)
	rows, err := h.JournalAfter(ev.SessionID, cursor.Last, stopJournalRows)
	if err != nil || len(rows) == 0 {
		return contract.Reply{}
	}
	now := env.Now
	if now.IsZero() {
		now = time.Now()
	}
	if saveStopCursor(cursorFile, stopCursor{Last: rows[len(rows)-1].ID, At: now.UTC().Format(time.RFC3339Nano)}) != nil {
		return contract.Reply{} // without a cursor the next stop could read this turn again
	}
	turn := readTurn(rows, env.StopEdits)
	if (len(turn.lastEdit) == 0 && !turn.commands) || ev.StopActive {
		return contract.Reply{} // a turn that changed nothing, or a stop already sent back
	}
	turn.since = turnStart(h, ev, cursor)

	epoch, _, err := h.CurrentEpoch(ev.SessionID, ev.AgentID)
	if err != nil {
		return contract.Reply{}
	}
	budgetFile := bumpStatePath(env.RecordDirectory, ev)
	state := loadBumpState(budgetFile, epoch.Number)
	defer func() {
		line := state.takeCrossingLine()
		if line == "" {
			return
		}
		if state.save(budgetFile) != nil {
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
		}
		if !state.Stopped[stopTestsRule] {
			if f, ok := directTestsFinding(ev, env, turn, found); ok {
				found = append(found, f)
			}
		}
	}
	if !state.Stopped[stopLockfileRule] {
		if f, ok := lockfileFinding(ev, env, turn); ok {
			found = append(found, f)
		}
	}
	if len(found) == 0 {
		return contract.Reply{}
	}
	for _, f := range found {
		state.Stopped[f.rule] = true
	}
	if state.save(budgetFile) != nil {
		return contract.Reply{} // without a record it could send back twice
	}
	for _, f := range found {
		if strings.HasPrefix(f.rule, "mx_") {
			noteViolation(env.RecordDirectory, ev.ProjectID, f.rule, env.Now)
		}
	}
	return contract.Reply{Decision: contract.Deny, Reason: stopMessage(found), PersonLine: stopPersonLine(found)}
}

// stopPersonLine is the one sentence the person sees. The reason is what the
// model is sent back with; this line is not that text.
func stopPersonLine(found []stopFinding) string {
	if len(found) == 0 {
		return ""
	}
	if len(found) != 1 {
		return fmt.Sprintf("MEX asked the agent to follow up on %d checks before finishing.", len(found))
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

// readTurn indexes a turn's edit rows. Commands are matched in order later.
// StopEdit is bounded, local metadata about a journal edit, without file text.
type StopEdit struct {
	Path          string        `json:"path"`
	At            string        `json:"at"`
	Ranges        []shift.Range `json:"ranges,omitempty"`
	Placed        bool          `json:"placed,omitempty"`
	Documentation bool          `json:"documentation,omitempty"`
	Whole         bool          `json:"whole,omitempty"`
}

func readTurn(rows []record.JournalEntry, edits []StopEdit) stopTurn {
	t := stopTurn{rows: rows, lastEdit: map[string]int64{}, lastEditAt: map[string]time.Time{},
		proofEdits: map[string]int64{}, changed: ChangedLines{}}
	byTool := make(map[[2]string]StopEdit, len(edits))
	for _, edit := range edits {
		key := [2]string{edit.Path, edit.At}
		if _, exists := byTool[key]; exists {
			byTool[key] = StopEdit{} // Can't tell which ranges belong to which edit.
		} else {
			byTool[key] = edit
		}
	}
	for _, r := range rows {
		switch {
		case r.Kind == "edit" && r.Text != "":
			t.lastEdit[r.Text] = r.ID
			if !shift.DocumentationPath(r.Text) {
				edit, known := byTool[[2]string{r.Text, r.TS}]
				if !known || !edit.Documentation && (edit.Placed || edit.Whole) {
					t.proofEdits[r.Text] = r.ID
				}
				t.changed.apply(r.Text, edit.Ranges, edit.Placed, !edit.Documentation, true)
			}
			if at, err := time.Parse(time.RFC3339Nano, r.TS); err == nil {
				t.lastEditAt[r.Text] = at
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
	var editTS string
	for _, r := range t.rows {
		if r.ID == after {
			editTS = r.TS
			break
		}
	}
	for _, r := range t.rows {
		if r.ID <= after || r.Kind != "command" {
			continue
		}
		same := editTS != "" && r.TS == editTS
		if commandCoversEdit(r.Text, r.ExitCode, same, match) {
			return true
		}
	}
	return false
}

// commandAfter reports a command row after the edit, whatever it ran and
// however it exited. A generated file was rewritten when any later command
// ran and the file is newer; that is not a proof check.
func (t stopTurn) commandAfter(after int64) bool {
	for _, r := range t.rows {
		if r.ID > after && r.Kind == "command" {
			return true
		}
	}
	return false
}

// commandCoversEdit reports that command ran match after the edit.
// same is true when the edit and the command are one shell call.
func commandCoversEdit(command string, exit *int, same bool, match func(segment string) bool) bool {
	parts := shellparse.CommandParts(command)
	if len(parts) > 0 && strings.TrimSpace(parts[0]) == shellparse.TruncatedPart {
		return true
	}
	failedLast := exit != nil && *exit != 0
	lastCheck := -1
	for i, part := range parts {
		if !match(part) {
			continue
		}
		// Only the last part's status is the shell's. An earlier check
		// separated by ';' can have failed without the hook seeing it.
		if failedLast && i == len(parts)-1 {
			continue
		}
		lastCheck = i
	}
	if !same {
		return lastCheck >= 0
	}
	if lastCheck < 0 {
		return false
	}
	firstWriter, lastWriter := -1, -1
	for i, part := range parts {
		if !contentWriter(part, match) {
			continue
		}
		if firstWriter < 0 {
			firstWriter = i
		}
		lastWriter = i
	}
	if lastWriter < 0 || lastCheck > lastWriter {
		return true
	}
	if lastCheck < firstWriter {
		return false
	}
	return true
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
		var last int64
		var edited []string
		for rel, id := range turn.proofEdits {
			if inScope(it, rel) {
				edited = append(edited, rel)
				last = max(last, id)
			}
		}
		if len(edited) == 0 {
			continue
		}
		if turn.ranAfter(last, func(segment string) bool {
			for _, c := range commands {
				if sameCommand(segment, c) {
					return true
				}
			}
			return false
		}) {
			continue
		}
		sort.Strings(edited)
		if broadLearned(e) || !supported(it, edited[0]) {
			continue
		}
		out = append(out, stopFinding{rule: e.ID, files: edited, line: obligationLine(e, edited, commands)})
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
// the whole suite or named one of those tests. Silent without the file index
// or the graph, and for files an obligation that fired already covers.
func directTestsFinding(ev contract.Event, env Environment, turn stopTurn, obligations []stopFinding) (stopFinding, bool) {
	covered := map[string]bool{}
	for _, f := range obligations {
		for _, rel := range f.files {
			covered[rel] = true
		}
	}
	changed := ChangedLines{}
	var last int64
	turnChanges := turn.changed
	if env.Changed != nil {
		// Direct callers can supply their own exact ranges.
		turnChanges = ChangedLines{}
		for file, spans := range env.Changed {
			if rel, ok := place.RelativeToCheckout(ev.Checkout, file); ok {
				turnChanges[rel] = spans
			}
		}
	}
	for rel, spans := range turnChanges {
		id, editedNow := turn.proofEdits[rel]
		if !editedNow || covered[rel] || graph.TestPath(rel) || len(spans) == 0 ||
			spans[len(spans)-1].To == math.MaxInt32 {
			continue
		}
		changed[rel] = spans
		last = max(last, id)
	}
	if len(changed) == 0 {
		return stopFinding{}, false
	}
	// A whole suite, or a command whose script already runs the tests, settles
	// this without the graph. The script is read; nothing is executed.
	cover := newScriptCover(ev.Checkout)
	if turn.ranAfter(last, func(segment string) bool { return commandCoversTests(segment, cover) }) {
		return stopFinding{}, false
	}
	view, ix, done := graphViewIndex(ev, env)
	if done == nil {
		return stopFinding{}, false
	}
	defer done()
	symbols := changedDefinitions(view, ix, changed, true)
	direct, names := directTests(view, symbols)
	if len(direct) == 0 {
		return stopFinding{}, false
	}
	if turn.ranAfter(last, func(segment string) bool {
		if commandCoversTests(segment, cover) {
			return true
		}
		// A script we read and that does not run tests must not match just
		// because its text names a test file (`eslint src/a.test.ts`).
		if cover.notTests[segment] {
			return false
		}
		return testCommand(segment) && namesAny(segment, direct)
	}) {
		return stopFinding{}, false
	}
	line := fmt.Sprintf("Your edit is near %s. No test run since your last edit included the %s that %s %s directly: %s. Run %s now.",
		namedFiles(names), pick(len(direct), "test", "tests"), pick(len(direct), "calls", "call"), pick(len(names), "it", "them"),
		namedFiles(direct), pick(len(direct), "it", "them"))
	return stopFinding{rule: stopTestsRule, line: line}, true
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
