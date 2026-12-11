package hook

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
)

// openTranscript opens this session's own host transcript under directory,
// checked to be the regular file named and of the size it had when looked up.
func openTranscript(directory string, ev contract.Event) (*os.File, int64, bool) {
	path := ev.Transcript
	name := filepath.Base(path)
	if directory == "" || !filepath.IsAbs(path) || safeName(ev.SessionID) != ev.SessionID ||
		(ev.Agent == "claude-code" && name != ev.SessionID+".jsonl") ||
		(ev.Agent == "codex" && !strings.HasSuffix(name, "-"+ev.SessionID+".jsonl")) {
		return nil, 0, false
	}
	rel, err := filepath.Rel(directory, path)
	if err != nil {
		return nil, 0, false
	}
	root, err := os.OpenRoot(directory)
	if err != nil {
		return nil, 0, false
	}
	defer root.Close()
	expected, err := root.Lstat(rel)
	if err != nil || !expected.Mode().IsRegular() || expected.Size() == 0 {
		return nil, 0, false
	}
	f, err := root.Open(rel)
	if err != nil {
		return nil, 0, false
	}
	if info, err := f.Stat(); err != nil || !os.SameFile(expected, info) || info.Size() != expected.Size() {
		f.Close()
		return nil, 0, false
	}
	return f, expected.Size(), true
}

// transcriptPart reads at most limit bytes of this session's own host
// transcript under directory: its start (head) or its whole last lines.
// Anything unexpected reads nothing.
func transcriptPart(directory string, ev contract.Event, limit int64, head bool) ([]byte, bool) {
	f, size, ok := openTranscript(directory, ev)
	if !ok {
		return nil, false
	}
	defer f.Close()
	offset := max(int64(0), size-limit)
	if head {
		offset = 0
	}
	part := make([]byte, min(limit, size))
	n, err := f.ReadAt(part, offset)
	if err != nil && n != len(part) {
		return nil, false
	}
	if !head && offset > 0 {
		first := bytes.IndexByte(part, '\n')
		if first < 0 {
			return nil, false
		}
		part = part[first+1:]
	}
	return part, true
}

// The rollout is read backward in chunks at Stop, newest first: a turn's
// commands sit at its end. Past the cap a code stays unknown, as before.
const (
	codexExitChunk = 64 << 10
	codexExitCap   = 8 << 20
)

// codexHostExit reads a command's exit code from the Codex rollout. The hook
// payload has none; the rollout's item_completed event for the call has it,
// written just before the PostToolUse hook that journaled the command at.
// Nothing is read until a check asks, and each call is looked up once.
func codexHostExit(h home, ev contract.Event) func(callID, at string) (int, bool) {
	if ev.Agent != "codex" || ev.Transcript == "" || h.codex == "" {
		return nil
	}
	type found struct {
		code int
		ok   bool
	}
	seen := map[string]found{}
	return func(callID, at string) (int, bool) {
		if f, done := seen[callID]; done {
			return f.code, f.ok
		}
		journaled, _ := time.Parse(time.RFC3339Nano, at)
		code, ok, _ := rolloutExit(filepath.Join(h.codex, "sessions"), ev, callID, journaled)
		seen[callID] = found{code, ok}
		return code, ok
	}
}

// codexExitWindow is how far before its journal row a call's item may be.
// The item comes just before the PostToolUse hook (0.4 s in a live session).
const codexExitWindow = 60 * time.Second

var commandExecution = []byte(`"CommandExecution"`)

// rolloutExit finds the call's finished command, reading the rollout from
// its end. A line is parsed only when it names both the item type and the
// call; a line cut by a chunk edge is joined with the rest of it first. The
// read stops once a chunk starts more than codexExitWindow before journaled,
// or after codexExitCap. It also returns how many bytes it read.
func rolloutExit(directory string, ev contract.Event, callID string, journaled time.Time) (int, bool, int64) {
	if callID == "" {
		return 0, false, 0
	}
	f, size, ok := openTranscript(directory, ev)
	if !ok {
		return 0, false, 0
	}
	defer f.Close()
	id, _ := json.Marshal(callID)
	end := size
	var carry []byte // the start of the newest line not yet complete, from the later chunk
	for end > 0 && size-end < codexExitCap {
		start := max(0, end-codexExitChunk, size-codexExitCap)
		chunk := make([]byte, end-start, int(end-start)+len(carry))
		if n, err := f.ReadAt(chunk, start); err != nil && n != len(chunk) {
			return 0, false, size - start
		}
		chunk = append(chunk, carry...)
		end = start
		// The first line may begin in an earlier chunk, unless this is the file's start.
		first := 0
		if start > 0 {
			cut := bytes.IndexByte(chunk, '\n')
			if cut < 0 {
				carry = chunk
				continue
			}
			first = cut + 1
		}
		// Most chunks don't name the call at all; skip them whole.
		if bytes.Contains(chunk[first:], id) {
			if code, ok := exitInLines(chunk[first:], id, callID); ok {
				return code, true, size - end
			}
		}
		// Lines are in time order: once this chunk's oldest line is out of
		// the window, every earlier one is too.
		if at, ok := lineTime(chunk[first:]); ok && !journaled.IsZero() && at.Before(journaled.Add(-codexExitWindow)) {
			return 0, false, size - end
		}
		carry = chunk[:first]
	}
	return 0, false, size - end
}

var timestampKey = []byte(`{"timestamp":"`)

// lineTime reads a rollout line's leading timestamp without parsing the line.
func lineTime(line []byte) (time.Time, bool) {
	rest, found := bytes.CutPrefix(line, timestampKey)
	if !found {
		return time.Time{}, false
	}
	value, _, closed := bytes.Cut(rest[:min(len(rest), 40)], []byte{'"'})
	if !closed {
		return time.Time{}, false
	}
	at, err := time.Parse(time.RFC3339Nano, string(value))
	return at, err == nil
}

// exitInLines scans whole lines, newest first.
func exitInLines(lines, id []byte, callID string) (int, bool) {
	for len(lines) > 0 {
		cut := bytes.LastIndexByte(lines[:len(lines)-1], '\n') + 1
		line := lines[cut:]
		lines = lines[:cut]
		if !bytes.Contains(line, id) || !bytes.Contains(line, commandExecution) {
			continue
		}
		var row struct {
			Type    string `json:"type"`
			Payload struct {
				Type string `json:"type"`
				Item struct {
					Type     string `json:"type"`
					ID       string `json:"id"`
					Status   string `json:"status"`
					ExitCode *int   `json:"exit_code"`
				} `json:"item"`
			} `json:"payload"`
		}
		if json.Unmarshal(line, &row) != nil {
			continue
		}
		item := row.Payload.Item
		if row.Type != "event_msg" || row.Payload.Type != "item_completed" || item.Type != "CommandExecution" ||
			item.ID != callID || item.ExitCode == nil || (item.Status != "completed" && item.Status != "failed") {
			continue
		}
		return *item.ExitCode, true
	}
	return 0, false
}

// codexHead bounds the read of a rollout's first line. The originator sits a
// few hundred bytes in, ahead of the instructions text that makes the line
// about 19 KB.
const codexHead = 4 << 10

var (
	sessionMetaType = []byte(`"type":"session_meta"`)
	originatorKey   = []byte(`"originator":"`)
)

// codexSurface names the Codex surface this session runs in, from its
// rollout's first line, else the host's originator override. A value found
// in the rollout is kept with the session's heartbeat, so later hooks don't
// read it again. Anything unexpected names no surface.
func codexSurface(ev contract.Event, h home) string {
	if ev.SessionID == "" || safeName(ev.SessionID) != ev.SessionID {
		return ""
	}
	beatFile := filepath.Join(h.heartbeatDir(ev.Agent), ev.SessionID)
	var beat heartbeatFile
	if h.mex == "" {
		beatFile = ""
	} else if data, err := boundedJudgeRead(beatFile, 64<<10); err == nil && json.Unmarshal(data, &beat) == nil &&
		beat.SessionID == ev.SessionID && beat.Surface != "" {
		return beat.Surface
	}
	if h.codex != "" && ev.Transcript != "" {
		if head, ok := transcriptPart(filepath.Join(h.codex, "sessions"), ev, codexHead, true); ok {
			if line, _, _ := bytes.Cut(head, []byte{'\n'}); bytes.Contains(line, sessionMetaType) {
				if _, rest, found := bytes.Cut(line, originatorKey); found {
					if value, _, closed := bytes.Cut(rest, []byte{'"'}); closed && len(value) <= 64 && !bytes.ContainsRune(value, '\\') {
						if surface := string(value); knownCodexSurface(surface) {
							if beatFile != "" && beat.SessionID == ev.SessionID && beat.Agent == ev.Agent {
								beat.Surface = surface
								if body, err := json.Marshal(beat); err == nil {
									_ = os.WriteFile(beatFile, body, 0o600)
								}
							}
							return surface
						}
					}
				}
			}
		}
	}
	if surface := h.env("CODEX_INTERNAL_ORIGINATOR_OVERRIDE"); knownCodexSurface(surface) {
		return surface
	}
	return ""
}

func knownCodexSurface(surface string) bool {
	_, known := personDisplay["codex"][surface]
	return known && surface != ""
}
