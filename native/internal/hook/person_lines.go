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
// collapsed notice the person can open; that counts as shown. Codex looks the
// same on every surface from a hook, so it has only the "" row; its terminal
// also shows tool moments and SessionStart, the latter only with the first
// prompt. The rollout's first line names the Codex surface, if this ever
// needs to be finer.
var personDisplay = map[string]map[string][]contract.Kind{
	"claude-code": {
		"cli":            {contract.SessionStart, contract.Prompt, contract.PreTool, contract.PostTool, contract.Stop},
		"claude-desktop": {contract.Prompt, contract.PreTool, contract.PostTool, contract.Stop},
		"claude-vscode":  {contract.Prompt, contract.PreTool, contract.PostTool, contract.Stop},
		"":               {contract.Prompt, contract.Stop},
	},
	"codex": {
		"": {contract.Prompt, contract.Stop},
	},
}

// Queued lines wait for a turn boundary. At a tool moment the host already
// shows the deny itself, the turn's events merge into one line at Stop, and
// tool hooks stay off hooks.db.
var outboxMoments = []contract.Kind{contract.SessionStart, contract.Prompt, contract.Stop}

// displaySurface names the surface row for this hook. Only Claude reports
// one; an unknown, long or missing value uses the common row.
func displaySurface(agent string, getenv Env) string {
	if agent != "claude-code" || getenv == nil {
		return ""
	}
	surface := getenv("CLAUDE_CODE_ENTRYPOINT")
	if _, known := personDisplay[agent][surface]; !known {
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

func personLine(text, next string) string {
	text, next = plainLineText(text), plainLineText(next)
	text = strings.TrimPrefix(strings.TrimPrefix(strings.TrimPrefix(text, "MEX · "), "MEX: "), "MEX ")
	if what, step, ok := strings.Cut(text, " · "); ok && next == "" {
		text, next = what, step
	}
	if text == "" {
		return ""
	}
	if next == "" {
		next = "mex what"
	}
	const prefix, divider = "MEX · ", " · "
	next = shortenLine(next, 45)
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
	visible := showsPersonLine(a.ev, a.surface)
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
			_ = delivery.SettleSessionActivity(a.ev, hooks, events, a.now)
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
			return eventLines, personLine("More session activity is in mex what", "mex what")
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

func mergeEventLines(lines []localrecord.SessionLine) string {
	var fragments []string
	for _, l := range lines {
		if !slices.Contains(fragments, l.Text) {
			fragments = append(fragments, l.Text)
		}
	}
	line := strings.Join(fragments, " and ")
	if len(line) <= 96 || len(fragments) == 1 {
		return line
	}
	fragments = fragments[:0]
	for _, l := range lines {
		fragment := l.Text
		switch l.Receipt {
		case "edit_stop":
			fragment, _, _ = strings.Cut(fragment, " over ")
		case "stop_send_back":
			fragment = strings.TrimSuffix(strings.Replace(fragment, "asked the agent to ", "asked to ", 1), " before finishing")
		}
		if !slices.Contains(fragments, fragment) {
			fragments = append(fragments, fragment)
		}
	}
	return strings.Join(fragments, " and ")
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
