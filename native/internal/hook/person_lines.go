package hook

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/delivery"
	"github.com/mex-memory/mex/native/internal/adapter"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/filelock"
	"github.com/mex-memory/mex/native/internal/safefile"
	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

// What each host shows the person from a hook's systemMessage, by surface
// and moment, as seen in live sessions. Claude names its surface in
// CLAUDE_CODE_ENTRYPOINT; the "" row is for a value MEX has not seen and holds
// only moments every probed surface shows. Desktop folds lines under a
// collapsed notice the person can open; that counts as shown. Codex names its
// surface in the rollout's first line (originator). Its terminal shows every
// moment, and SessionStart only with the first prompt; an unknown or missing
// surface is served as the terminal is. VS Code shows lines in a card above
// the composer, but not with a blocking Stop (see blockHidesLine). The app
// shows no line at any moment: its lines wait, and `mex what` has them.
var personDisplay = map[string]map[string][]contract.Kind{
	"claude-code": {
		"cli":            {contract.SessionStart, contract.Prompt, contract.PreTool, contract.PostTool, contract.Stop},
		"claude-desktop": {contract.Prompt, contract.PreTool, contract.PostTool, contract.Stop},
		"claude-vscode":  {contract.Prompt, contract.PreTool, contract.PostTool, contract.Stop},
		"":               {contract.Prompt, contract.Stop},
	},
	"codex": {
		"codex-tui":     {contract.Prompt, contract.PreTool, contract.PostTool, contract.Stop},
		"codex_vscode":  {contract.Prompt, contract.PostTool, contract.Stop},
		"Codex Desktop": {},
		"":              {contract.Prompt, contract.Stop},
	},
}

// blockHidesLine names surfaces that show a blocking Stop's reason but not
// its line. The line waits for the next moment shown: the Stop that follows
// the send-back, else the next prompt.
var blockHidesLine = map[string]map[string]bool{
	"codex": {"codex_vscode": true},
}

// Queued lines wait for a turn boundary. At a tool moment the host already
// shows the deny itself, the turn's events merge into one line at Stop, and
// tool hooks stay off hooks.db.
var outboxMoments = []contract.Kind{contract.SessionStart, contract.Prompt, contract.Stop}

// displaySurface names the surface row for this hook. An unknown, long or
// missing value uses the common row. Only moments that can show a queued
// line look for it.
func displaySurface(ev contract.Event, h home) string {
	if ev.AgentID != "" || !slices.Contains(outboxMoments, ev.Kind) {
		return ""
	}
	var surface string
	switch ev.Agent {
	case "claude-code":
		if h.getenv != nil {
			surface = h.getenv("CLAUDE_CODE_ENTRYPOINT")
		}
	case "codex":
		surface = codexSurface(ev, h)
	}
	if _, known := personDisplay[ev.Agent][surface]; !known {
		return ""
	}
	return surface
}

const (
	errorLinePriority    = 10
	busyLinePriority     = 11
	judgeLinePriority    = 20
	offLinePriority      = 30
	adviceLinePriority   = 40
	personalLinePriority = 50
	deliveryLinePriority = 60
	ledgerLinePriority   = 70
	offerLinePriority    = 80
	eventLineCap         = 3
)

func managesPersonLines(ev contract.Event) bool {
	_, ok := personDisplay[ev.Agent]
	return ok
}

func showsPersonLine(ev contract.Event, surface string) bool {
	return ev.AgentID == "" && slices.Contains(outboxMoments, ev.Kind) &&
		slices.Contains(personDisplay[ev.Agent][surface], ev.Kind)
}

func plainLineText(text string) string {
	return strings.Join(strings.FieldsFunc(text, func(r rune) bool {
		return unicode.IsSpace(r) || unicode.IsControl(r) || unicode.Is(unicode.Cf, r)
	}), " ")
}

func shortenLine(text string, limit int) string {
	if len(text) <= limit {
		return text
	}
	end := limit - len("…")
	for end > 0 && !utf8.RuneStart(text[end]) {
		end--
	}
	return strings.TrimSpace(text[:end]) + "…"
}

// personLineRoom is the bytes a person line has for its text and next step.
const personLineRoom = 119 - len("MEX · ") - len(" · ")

func personLine(text, next string) string {
	text, next = plainLineText(text), plainLineText(next)
	text = strings.TrimPrefix(strings.TrimPrefix(strings.TrimPrefix(text, "MEX · "), "MEX: "), "MEX ")
	if what, step, ok := strings.Cut(text, " · "); ok && next == "" {
		text, next = what, step
	}
	if text == "" {
		return ""
	}
	// The next step says where to type it; the title gives way to it.
	next = localrecord.NextStep(next)
	const prefix, divider = "MEX · ", " · "
	if len(next) > 70 {
		next = localrecord.NextStep("")
	}
	text = shortenLine(text, 119-len(prefix)-len(divider)-len(next))
	return prefix + text + divider + next
}

type sessionOutbox struct {
	ev         contract.Event
	h          home
	directory  string
	surface    string
	now        time.Time
	events     []localrecord.SessionEvent
	lines      []localrecord.SessionLine
	judgeID    string
	stopRecord *localrecord.Hooks
}

func (a *sessionOutbox) identity() string {
	return place.ShortHash(a.ev.Agent + "\x00" + a.ev.SessionID + "\x00" + a.ev.Checkout)
}

func (a *sessionOutbox) info(key, kind, text, next string, priority int, transferable bool, receipt string) {
	if text = personLine(text, next); text != "" {
		a.lines = append(a.lines, localrecord.SessionLine{Key: key, Kind: kind, Text: text, Priority: priority, Transferable: transferable, Receipt: receipt})
	}
}

func (a *sessionOutbox) activity(epoch int, events []localrecord.SessionEvent, personText string) {
	if len(events) == 0 {
		return
	}
	var keys []string
	for i := range events {
		e := &events[i]
		e.Epoch = epoch
		e.Title = shortenLine(plainLineText(e.Title), 160)
		e.Files = boundedActivityTargets(e.Files)
		e.Proof = boundedActivityTargets(e.Proof)
		keys = append(keys, e.RuleID)
	}
	a.events = append(a.events, events...)
	if a.ev.AgentID != "" {
		return
	}
	slices.Sort(keys)
	key := "event:" + a.identity() + ":" + place.ShortHash(fmt.Sprint(epoch, ":", events[0].Kind, ":", strings.Join(keys, ",")))
	if events[0].Kind == "crossing" {
		// Crossing the same rule in another file is news; the same file is not.
		key += ":" + place.ShortHash(strings.Join(events[0].Files, ","))
	}
	a.lines = append(a.lines, localrecord.SessionLine{Key: key, Kind: "event", Receipt: events[0].Kind, Text: shortenLine(plainLineText(personText), 220)})
}

func boundedActivityTargets(values []string) []string {
	var bounded []string
	for _, v := range values {
		if len(v) <= 512 && v != "" && !strings.ContainsAny(v, "\x00\r\n") {
			bounded = append(bounded, v)
			if len(bounded) == 16 {
				break
			}
		}
	}
	return bounded
}

func (a *sessionOutbox) open() (*localrecord.Hooks, error) {
	for _, name := range []string{"hooks.db", "hooks.db-wal", "hooks.db-shm"} {
		if !safefile.Regular(filepath.Join(a.directory, name)) {
			return nil, fmt.Errorf("redirected hooks record")
		}
	}
	if a.stopRecord != nil {
		hooks := a.stopRecord
		a.stopRecord = nil
		return hooks, nil
	}
	return localrecord.OpenHooks(hooksLocation(a.h, a.directory))
}

func touchOutbox(path string) bool {
	f, err := os.OpenFile(path, os.O_WRONLY|os.O_CREATE|os.O_EXCL, 0600)
	if os.IsExist(err) {
		return true
	}
	return err == nil && f.Close() == nil
}

func outboxDirectory(path string, create bool) bool {
	if create && os.MkdirAll(path, 0700) != nil {
		return false
	}
	info, err := os.Lstat(path)
	return err == nil && info.IsDir() && info.Mode()&os.ModeSymlink == 0
}

func (a *sessionOutbox) render(profile adapter.Profile, reply contract.Reply) ([]byte, []string) {
	reply.PersonLine = ""
	render := func() ([]byte, []string) { return profile.Render(a.ev, reply) }
	if a.directory == "" || a.ev.SessionID == "" || len(a.ev.SessionID) > 512 {
		return render()
	}
	hasNew := len(a.lines)+len(a.events) > 0
	visible := showsPersonLine(a.ev, a.surface) &&
		!(a.ev.Kind == contract.Stop && reply.Decision == contract.Deny && blockHidesLine[a.ev.Agent][a.surface])
	settle := a.ev.Kind == contract.Stop && a.ev.AgentID == ""
	if !hasNew && !visible && !settle {
		return render()
	}
	base := filepath.Join(a.directory, "person-outbox")
	marker := filepath.Join(base, a.identity())
	shared := filepath.Join(base, "repo-"+place.ShortHash(a.ev.Checkout))
	hadPending := (visible || settle) && exists(marker)
	hasShared := visible && exists(shared)
	if !hasNew && !hadPending && !hasShared {
		return render()
	}
	if !outboxDirectory(base, hasNew) {
		return render()
	}
	hooks, err := a.open()
	if err != nil {
		a.stage(marker, shared)
		return render()
	}
	release := true
	defer func() {
		if release {
			_ = hooks.Close()
		}
	}()
	if hasNew && !a.save(hooks, marker, shared) {
		a.stage(marker, shared)
	}
	if hadPending {
		a.retryStaged(hooks, marker, shared)
	}
	session := hookSession(a.ev)
	if settle && hadPending {
		if events, err := hooks.UnsettledSessionEvents(session); err == nil {
			_ = delivery.SettleSessionActivity(a.ev, hooks, events, stopChanges(a.directory, a.ev).Rows, a.now)
		}
	}
	if !visible || a.h.afterOutput == nil || a.h.afterRun == nil {
		return render()
	}
	// Queue and settle independently. Only selection and acknowledgement
	// need the same exclusive lock through the stdout write.
	lock, err := filelock.Try(filepath.Join(base, "display"))
	if err != nil || lock == nil {
		return render()
	}
	defer func() {
		if release {
			filelock.Unlock(lock)
		}
	}()
	ackPath := filepath.Join(base, "printed")
	if data, err := boundedJudgeRead(ackPath, outboxSpoolBytes); err == nil {
		var previous printedLine
		if json.Unmarshal(data, &previous) != nil || !previous.complete(hooks, a.h, a.directory) {
			return render()
		}
		_ = os.Remove(ackPath)
	}
	pending, err := hooks.PendingSessionLines(session, hasNew || hasShared)
	if err != nil || len(pending) == 0 {
		return render()
	}
	pending = slices.DeleteFunc(pending, func(line localrecord.SessionLine) bool {
		return line.Kind == "judge" && line.Key != a.judgeID
	})
	turn := sessionTurn(a.directory, a.ev)
	infos, events, eventThisTurn, err := hooks.SessionLineBudget(session, turn)
	if err != nil {
		return render()
	}
	chosen, line := choosePersonLine(pending, infos, events, eventThisTurn)
	if len(chosen) == 0 {
		return render()
	}
	if chosen[0].Kind == "errors" || chosen[0].Kind == "busy" {
		current, mark := errorsNotice(a.directory, a.now)
		if chosen[0].Kind == "busy" {
			current, mark = busyNotice(a.directory, a.now)
		}
		chosen[0].Receipt = mark
		line = personLine(current, "")
	}
	if line != "" {
		seen, err := hooks.AlreadyShowedLine(session, chosen[0].Kind, line)
		if err != nil {
			return render()
		}
		if seen {
			line = ""
		}
	}
	if line == "" {
		_ = hooks.CompleteSessionLines(session, chosen, "", "", a.now)
		return render()
	}
	reply.PersonLine = line
	out, dropped := render()
	if slices.Contains(dropped, "person_line") || slices.Contains(dropped, "all") {
		return out, dropped
	}
	a.h.afterRun(func() {
		_ = hooks.Close()
		filelock.Unlock(lock)
	})
	release = false
	a.h.afterOutput(func() {
		printed := printedLine{Session: session, Lines: chosen, Text: line, Moment: string(a.ev.Kind), Now: a.now}
		if printed.complete(hooks, a.h, a.directory) {
			return
		}
		if data, err := json.Marshal(printed); err == nil && len(data) <= outboxSpoolBytes {
			writeOutboxLocal(a.directory, "person-outbox", "printed", data)
		}
	})
	return out, dropped
}

func (a *sessionOutbox) save(hooks *localrecord.Hooks, marker, shared string) bool {
	if !touchOutbox(marker) {
		return false
	}
	if slices.ContainsFunc(a.lines, func(line localrecord.SessionLine) bool { return line.Transferable }) && !touchOutbox(shared) {
		return false
	}
	return hooks.SaveSessionActivity(hookSession(a.ev), a.now, a.events, a.lines) == nil
}

func choosePersonLine(pending []localrecord.SessionLine, infos, events int, eventThisTurn bool) ([]localrecord.SessionLine, string) {
	var eventLines []localrecord.SessionLine
	for _, l := range pending {
		if l.Kind == "event" {
			eventLines = append(eventLines, l)
		}
	}
	if len(eventLines) != 0 && !eventThisTurn {
		if events > eventLineCap {
			return eventLines, ""
		}
		if events == eventLineCap {
			return eventLines, personLine("More happened in this session", "mex what")
		}
		return eventLines, personLine(mergeEventLines(eventLines), "mex what")
	}
	// A compaction nudge keeps its own once-per-context flag, which resets
	// after compaction. It must not spend the one info line: that would
	// leave the reset nudge queued for the rest of the session.
	if infos == 0 {
		for _, l := range pending {
			if l.Kind != "event" && l.Kind != "lever" {
				return []localrecord.SessionLine{l}, l.Text
			}
		}
	}
	for _, l := range pending {
		if l.Kind == "lever" {
			return []localrecord.SessionLine{l}, l.Text
		}
	}
	return nil, ""
}

// mergeEventLines makes one row of the turn's event lines. Each kind gives
// one part: one line as it is, several counted with the first rule named.
// When the row would be too long, the parts drop their rule titles, and the
// crossing keeps its title, the one the person most needs.
func mergeEventLines(lines []localrecord.SessionLine) string {
	var order []string
	byKind := map[string][]string{}
	for _, l := range lines {
		kind := l.Receipt
		if _, seen := byKind[kind]; !seen {
			order = append(order, kind)
		}
		if !slices.Contains(byKind[kind], l.Text) {
			byKind[kind] = append(byKind[kind], l.Text)
		}
	}
	join := func(short bool, room int) string {
		parts := make([]string, 0, len(order))
		for _, kind := range order {
			if part := mergeKind(kind, byKind[kind], short, room); part != "" && !slices.Contains(parts, part) {
				parts = append(parts, part)
			}
		}
		return strings.Join(parts, " and ")
	}
	if line := join(false, 0); len(line) <= eventTextBudget {
		return line
	}
	// An edit stopped in a file the agent then went ahead in is told by the
	// crossing itself.
	if crossings, ok := byKind["crossing"]; ok && len(byKind["edit_stop"]) > 0 {
		crossed := lineFiles(crossings, `" in `)
		if !slices.ContainsFunc(lineFiles(byKind["edit_stop"], "stopped 1 edit in "), func(f string) bool { return !slices.Contains(crossed, f) }) {
			delete(byKind, "edit_stop")
			order = slices.DeleteFunc(order, func(kind string) bool { return kind == "edit_stop" })
		}
	}
	// The crossing's title gets the room the rest of the short row leaves.
	line := join(true, 0)
	if _, crossed := byKind["crossing"]; crossed && len(line) > eventTextBudget {
		if titles := quotedTitles(byKind["crossing"]); len(titles) > 0 {
			line = join(true, max(16, eventTextBudget-(len(line)-len(titles[0]))))
		}
	}
	return line
}

// eventTextBudget is the text a line has room for before its next step.
var eventTextBudget = localrecord.PersonTextBudget

func mergeKind(kind string, texts []string, short bool, room int) string {
	switch kind {
	case "edit_stop":
		if len(texts) == 1 && !short {
			return texts[0]
		}
		n := len(texts)
		head := fmt.Sprintf("stopped %d %s", n, plural(n, "edit", "edits"))
		if short {
			return head
		}
		titles := quotedTitles(texts)
		if len(titles) == 0 {
			return head
		}
		return head + ": " + titles[0] + moreRules(len(titles)-1)
	case "crossing":
		if len(texts) == 1 && !short {
			return texts[0]
		}
		titles := quotedTitles(texts)
		files := map[string]bool{}
		for _, t := range texts {
			if _, file, ok := strings.Cut(t, `" in `); ok {
				files[file] = true
			}
		}
		where := ""
		if len(files) > 1 {
			where = fmt.Sprintf(" in %d files", len(files))
		} else {
			for file := range files {
				where = " in " + file
			}
		}
		if len(titles) == 0 {
			return "the agent went ahead against a rule" + where
		}
		if short && room > 0 {
			// Keep the title: shorten it to what the row has room for.
			title := strings.Trim(titles[0], `"`)
			return "the agent went ahead against " + delivery.QuotedTitle(title, room) + moreRules(len(titles)-1) + where
		}
		return "the agent went ahead against " + titles[0] + moreRules(len(titles)-1) + where
	case "stop_send_back":
		var asks []string
		for _, t := range texts {
			ask := strings.TrimSuffix(strings.TrimPrefix(t, "asked the agent to "), " before finishing")
			if !slices.Contains(asks, ask) {
				asks = append(asks, ask)
			}
		}
		if short {
			return "asked to " + strings.Join(asks, " and ")
		}
		return "asked the agent to " + strings.Join(asks, " and ") + " before finishing"
	}
	return strings.Join(texts, " and ")
}

// lineFiles are the files event lines name after marker: the crossing's
// trailing "in <file>", or the edit stop's "in <file>:". A line without one
// names "".
func lineFiles(texts []string, marker string) []string {
	var out []string
	for _, t := range texts {
		_, file, ok := strings.Cut(t, marker)
		if file, _, _ = strings.Cut(file, `: "`); !ok {
			file = ""
		}
		out = append(out, file)
	}
	return out
}

// quotedTitles are the distinct rule titles the lines name in quotes.
func quotedTitles(texts []string) []string {
	var out []string
	for _, t := range texts {
		start := strings.IndexByte(t, '"')
		if start < 0 {
			continue
		}
		end := strings.IndexByte(t[start+1:], '"')
		if end < 0 {
			continue
		}
		title := t[start : start+end+2]
		if !slices.Contains(out, title) {
			out = append(out, title)
		}
	}
	return out
}

func plural(n int, one, many string) string {
	if n == 1 {
		return one
	}
	return many
}

func moreRules(n int) string {
	if n <= 0 {
		return ""
	}
	return fmt.Sprintf(" and %d more %s", n, plural(n, "rule", "rules"))
}

func sessionTurn(directory string, ev contract.Event) string {
	path := filepath.Join(directory, "person-turn", place.ShortHash(ev.Agent+"\x00"+ev.SessionID))
	if data, err := boundedJudgeRead(path, 40); err == nil {
		return string(data)
	}
	return ""
}

func startPersonTurn(directory string, ev contract.Event, now time.Time) {
	if directory == "" || ev.AgentID != "" || ev.SessionID == "" || ev.Kind != contract.Prompt {
		return
	}
	dir := filepath.Join(directory, "person-turn")
	if outboxDirectory(dir, true) {
		writeOutboxLocal(directory, "person-turn", place.ShortHash(ev.Agent+"\x00"+ev.SessionID), []byte(now.UTC().Format(time.RFC3339Nano)))
	}
}

func writeOutboxLocal(directory, subdir, name string, data []byte) {
	if root, err := os.OpenRoot(directory); err == nil {
		defer root.Close()
		writeJudgeLocal(root, subdir, name, data)
	}
}

func (a *sessionOutbox) receipts(hooks *localrecord.Hooks, lines []localrecord.SessionLine) {
	for _, l := range lines {
		switch l.Kind {
		case "errors", "busy":
			markErrorsShown(a.directory, l.Receipt)
		case "judge", "advice", "ledger", "compact":
			var ids []string
			if json.Unmarshal([]byte(l.Receipt), &ids) == nil {
				for _, id := range ids {
					_ = hooks.MarkNotice(id, hookSession(a.ev), a.now)
				}
			}
		case "surface":
			_ = hooks.MarkSurfaceNotice(a.ev.ProjectID, l.Receipt)
		case "personal":
			a.commitPersonalReceipt(l)
		case "off":
			dir := filepath.Join(a.directory, "hook-notices")
			if os.MkdirAll(dir, 0700) == nil {
				touchOutbox(filepath.Join(dir, l.Key))
			}
		}
	}
}

func noticeIDs(ids ...string) string {
	data, _ := json.Marshal(ids)
	return string(data)
}
