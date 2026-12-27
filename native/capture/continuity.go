package capture

import (
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/tokens"
	"github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

// ContinuityTTL is how long 'where we left off' waits for the next session.
const ContinuityTTL = 14 * 24 * time.Hour

// Continuity is the per-branch snapshot behind 'where we left off' (sheet
// 22). The hooks keep it current; it holds no AI output. It is personal: it
// lives in the record directory, never in the repo.
type Continuity struct {
	Version     int       `json:"version"`
	ProjectID   string    `json:"project_id"`
	Checkout    string    `json:"checkout"`
	Branch      string    `json:"branch"`
	Head        string    `json:"head"`
	Session     string    `json:"session"`
	Agent       string    `json:"agent"`
	Updated     string    `json:"updated"`
	LastAsk     string    `json:"last_ask,omitempty"`
	TypedAskAt  string    `json:"typed_ask_at,omitempty"`
	LastFailure *Failure  `json:"last_failure,omitempty"`
	FailureAt   string    `json:"failure_at,omitempty"`
	NextSession []string  `json:"next_session,omitempty"` // items the filter labels next-session (learning-02)
	updatedAt   time.Time `json:"-"`
}

// Failure is a test, check, build, or package script that failed and has
// not been followed by a success of that same kind.
type Failure struct {
	Command string `json:"command"`
	Exit    int    `json:"exit"`
}

// NamedCommand is one part of a shell command whose exit is known.
// Key is set only for a test, a check, a build, or a package script.
// Equal keys are the same kind: the same runner, check, build, or script.
type NamedCommand struct {
	Text  string
	Key   string
	Worth bool
}

// CommandParts names the parts of a command the next session can attribute
// an exit to. Delivery installs the recognition the test check and the
// recipe matching already use. Empty means the exit cannot be given to a
// named part, so it is neither a standing failure nor a resolution.
var CommandParts func(checkout, command string, exit int) []NamedCommand

const (
	maxAsk     = 160
	maxFailCmd = 120
)

// ContinuityPath is <record dir>/continuity/<hash of checkout and branch>.json.
func ContinuityPath(recordDirectory, checkout, branch string) string {
	return filepath.Join(recordDirectory, "continuity", place.ShortHash(checkout+"\x00"+branch)+".json")
}

// ReadContinuity reads the snapshot for a checkout's branch.
func ReadContinuity(recordDirectory, checkout, branch string) (Continuity, bool) {
	var c Continuity
	if err := readJSON(ContinuityPath(recordDirectory, checkout, branch), &c); err != nil || c.Version != 1 || c.Branch != branch || c.Checkout != checkout {
		return Continuity{}, false
	}
	t, err := time.Parse(time.RFC3339, c.Updated)
	if err != nil {
		return Continuity{}, false
	}
	c.updatedAt = t
	return c, true
}

// oneLine flattens text to its first non-empty line, bounded.
func oneLine(text string, max int) string {
	for _, line := range strings.Split(text, "\n") {
		if line = strings.Join(strings.Fields(line), " "); line != "" {
			if utf8.RuneCountInString(line) > max {
				r := []rune(line)
				line = string(r[:max-1]) + "…"
			}
			return line
		}
	}
	return ""
}

// keepContinuity updates the snapshot from a prompt or a command result.
func keepContinuity(ev contract.Event, env Env) error {
	if ev.AgentID != "" || ev.Checkout == "" {
		return nil
	}
	var ask string
	var failure *Failure
	var success []NamedCommand
	switch ev.Kind {
	case contract.Prompt:
		if ev.Prompt == nil || Scripted(ev.Agent, env.getenv) {
			return nil
		}
		if ask = oneLine(Redact(ev.Prompt.Text), maxAsk); ask == "" {
			return nil
		}
	case contract.PostTool, contract.PostToolFailure:
		t := ev.Tool
		if t == nil || t.Name != contract.ToolShell {
			return nil
		}
		code := ExitCode(ev, t)
		if code == nil {
			return nil
		}
		// Exploration, and a chain whose failing part cannot be named, are
		// not a failure to hand on. A success clears a stored failure only
		// when it is the same kind of command.
		full := strings.TrimSpace(Redact(t.Input.Command))
		if *code != 0 {
			if failure = namedFailure(ev.Checkout, full, *code); failure == nil {
				return nil
			}
		} else {
			success = partsOf(ev.Checkout, full, 0)
		}
	default:
		return nil
	}
	branch := Branch(ev.Checkout)
	if branch == "" {
		return nil
	}
	c, ok := ReadContinuity(env.RecordDirectory, ev.Checkout, branch)
	if !ok || c.Session != ev.SessionID {
		// A pass by itself says nothing about where work left off. An ask or
		// a standing failure is what starts the snapshot.
		if ask == "" && failure == nil {
			return nil
		}
		c = Continuity{Version: 1, ProjectID: ev.ProjectID, Checkout: ev.Checkout, Branch: branch, Session: ev.SessionID, Agent: ev.Agent}
	}
	at := now(env).UTC()
	switch {
	case ask != "":
		c.LastAsk = ask
		c.TypedAskAt = ""
		if Marks(ev, env.getenv) == "" {
			c.TypedAskAt = at.Format(time.RFC3339Nano)
		}
	case failure != nil:
		c.LastFailure = failure
		c.FailureAt = at.Format(time.RFC3339Nano)
	case c.LastFailure != nil && failureCleared(ev.Checkout, c.LastFailure.Command, success):
		c.LastFailure = nil
		c.FailureAt = ""
	default:
		return nil
	}
	c.Head = Head(ev.Checkout, branch)
	c.Updated = at.Format(time.RFC3339)
	return writeJSON(ContinuityPath(env.RecordDirectory, ev.Checkout, branch), c)
}

// Carry is a block for the person's next session on the branch.
type Carry struct {
	EntryID  string // the delivery marker: outside the mx_ namespace
	NoticeID string // shown once per machine
	Text     string
	Tokens   int
}

// ContinuityCarry builds 'where we left off' for a new session (not a
// resume) on the same branch, or reports why there is none. A snapshot that
// has expired, whose branch merged, or whose work a later commit cleaned up
// is deleted.
func ContinuityCarry(ev contract.Event, env Env) (Carry, bool) {
	if ev.AgentID != "" || ev.Checkout == "" || ev.SessionID == "" {
		return Carry{}, false
	}
	branch := Branch(ev.Checkout)
	if branch == "" {
		return Carry{}, false
	}
	c, ok := ReadContinuity(env.RecordDirectory, ev.Checkout, branch)
	if !ok || c.Session == ev.SessionID {
		return Carry{}, false
	}
	path := ContinuityPath(env.RecordDirectory, ev.Checkout, branch)
	if now(env).Sub(c.updatedAt) > ContinuityTTL {
		_ = removeFile(path)
		return Carry{}, false
	}
	head := Head(ev.Checkout, branch)
	merged, known := Merged(ev.Checkout, branch, head)
	if !known {
		return Carry{}, false
	}
	if merged {
		_ = removeFile(path)
		return Carry{}, false
	}
	names, total, gitOK := Uncommitted(ev.Checkout, 4)
	if gitOK && total == 0 && head != "" && head != c.Head {
		_ = removeFile(path) // a later commit left the tree clean
		return Carry{}, false
	}
	// The snapshot keeps the last standing failure. Which later command was
	// the same kind, and in which order, is what the journal stored.
	commandText, settled := "", false
	if rows, err := sessionCommands(env, c.Session); err == nil {
		commandText, settled = commandStory(ev.Checkout, rows)
		if commandText == "" && !settled && c.LastFailure != nil {
			commandText = failingLine(c.LastFailure)
		}
	} else if c.LastFailure != nil {
		commandText, settled = failingLine(c.LastFailure), false
	}
	// A clean tree whose last recorded command succeeded is finished. The
	// command history is noise there, and so is the ask. A dirty tree, a
	// tree git could not read, or a last failure still names a standing
	// test, check, build, or package script. The ask stays in the past tense.
	finished := gitOK && total == 0 && settled
	if finished {
		commandText = ""
	}
	keepAsk := c.LastAsk != "" && !finished && (total > 0 || !gitOK || !settled)
	if !keepAsk && commandText == "" && total == 0 && len(c.NextSession) == 0 {
		return Carry{}, false
	}
	var b strings.Builder
	b.WriteString("Where the person left off on " + branch + " (last active " + c.updatedAt.Local().Format("2 Jan") + "; personal, from their own session, not verified):")
	if keepAsk {
		b.WriteString("\n- Last session asked: \"" + c.LastAsk + "\"")
	}
	if commandText != "" {
		b.WriteString("\n- " + commandText)
	}
	if total > 0 {
		b.WriteString("\n- Uncommitted: " + strings.Join(names, ", "))
		if total > len(names) {
			b.WriteString(" and " + strconv.Itoa(total-len(names)) + " more")
		}
	}
	for i, item := range c.NextSession {
		if i == 3 {
			break
		}
		b.WriteString("\n- Next session: " + oneLine(item, maxAsk))
	}
	text := b.String()
	return Carry{EntryID: "mex:continuity", NoticeID: "continuity:" + place.ShortHash(c.Session+"\x00"+c.Checkout+"\x00"+branch+"\x00"+c.Updated), Text: text, Tokens: Tokens(text)}, true
}

// Tokens prices the authored continuity prose.
func Tokens(text string) int { return tokens.Prose(text) }

// continuityCommands is how many of the session's newest command rows the
// next session reads. Older ones cannot hide a later pass or a standing failure.
const continuityCommands = 64

// sessionCommands reads the exit codes capture stored for this session.
// A missing database is not a guess: the caller keeps the snapshot's failure.
func sessionCommands(env Env, sessionID string) ([]record.JournalEntry, error) {
	if env.RecordDirectory == "" || sessionID == "" {
		return nil, errRedirected
	}
	info, err := os.Stat(filepath.Join(env.RecordDirectory, "hooks.db"))
	if err != nil || !info.Mode().IsRegular() || info.Size() < 512 {
		return nil, errRedirected
	}
	h, err := openHooks(env.RecordDirectory)
	if err != nil {
		return nil, err
	}
	defer h.Close()
	return h.JournalCommands(sessionID, continuityCommands)
}

func failingLine(f *Failure) string {
	return "Last failing command: `" + f.Command + "` (exit " + strconv.Itoa(f.Exit) + ")"
}

// commandStory is the session's commands in order. A row with no exit code
// is skipped: the outcome was not recorded, so it is neither a pass nor a fail.
// settled means the last recorded outcome is a success. The text, when there
// is one, is a standing failure only: a test, check, build, or package script
// that no later command of the same kind passed. A different command's success
// is not paired with it. Exploration, and a chain whose failing part cannot
// be named, are left out.
func commandStory(checkout string, rows []record.JournalEntry) (text string, settled bool) {
	standing := map[string]standingFail{}
	order := 0
	saw := false
	lastOK := false
	for _, row := range rows {
		if row.Kind != "command" || row.ExitCode == nil {
			continue
		}
		saw = true
		exit := *row.ExitCode
		lastOK = exit == 0
		for _, part := range partsOf(checkout, row.Text, exit) {
			if !part.Worth || part.Key == "" {
				continue
			}
			if exit != 0 {
				line := oneLine(part.Text, maxFailCmd)
				if line == "" {
					continue
				}
				order++
				standing[part.Key] = standingFail{text: line, exit: exit, order: order}
				continue
			}
			delete(standing, part.Key)
		}
	}
	if !saw {
		return "", false
	}
	var best *standingFail
	for _, item := range standing {
		if best == nil || item.order > best.order {
			kept := item
			best = &kept
		}
	}
	if best == nil {
		return "", lastOK
	}
	return failingLine(&Failure{Command: best.text, Exit: best.exit}), lastOK
}

type standingFail struct {
	text  string
	exit  int
	order int
}

func partsOf(checkout, command string, exit int) []NamedCommand {
	if CommandParts == nil || strings.TrimSpace(command) == "" {
		return nil
	}
	return CommandParts(checkout, command, exit)
}

// namedFailure is the command to store when this failure is worth repeating.
func namedFailure(checkout, command string, exit int) *Failure {
	var found *Failure
	for _, part := range partsOf(checkout, command, exit) {
		if !part.Worth || part.Key == "" {
			continue
		}
		line := oneLine(part.Text, maxFailCmd)
		if line == "" {
			continue
		}
		found = &Failure{Command: line, Exit: exit}
	}
	return found
}

// failureCleared reports a later success of the same kind as the stored failure.
func failureCleared(checkout, stored string, parts []NamedCommand) bool {
	got := partsOf(checkout, stored, 1)
	if len(got) != 1 || !got[0].Worth || got[0].Key == "" {
		return false
	}
	for _, part := range parts {
		if part.Worth && part.Key == got[0].Key {
			return true
		}
	}
	return false
}
