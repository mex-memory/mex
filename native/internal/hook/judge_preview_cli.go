package hook

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	localrecord "github.com/mex-memory/mex/native/record"
)

// The terminal `mex review` asks the hook binary for the rule updates that
// wait for the person to see their exact diff, and records that they saw one.
// Claude Code and Codex sessions show only a short line about a preview, and
// a line can't authorize publishing a diff nobody saw.

type judgePreviewRequest struct {
	Cwd    string `json:"cwd"`
	Record *struct {
		ID   string `json:"id"`
		Hash string `json:"hash"`
	} `json:"record"`
}

type judgePreview struct {
	ID      string `json:"id"`
	Agent   string `json:"agent"`
	Session string `json:"session"`
	Text    string `json:"text"`
	Hash    string `json:"hash"`
	session contract.Event
}

type judgePreviewResponse struct {
	OK       bool           `json:"ok"`
	Previews []judgePreview `json:"previews"`
	Recorded bool           `json:"recorded"`
	Message  string         `json:"message,omitempty"`
}

// Shells that Claude Code and Codex start set these. The command line checks
// for a person at a terminal first; this keeps an agent that calls the binary
// directly from recording a receipt too.
var agentShellVariables = []string{"CLAUDECODE", "CLAUDE_CODE_CHILD_SESSION", "CODEX_THREAD_ID", "CODEX_SANDBOX", "CODEX_CI", "AI_AGENT"}

func agentShell(getenv Env) bool {
	for _, name := range agentShellVariables {
		switch strings.ToLower(strings.TrimSpace(getenv(name))) {
		case "", "0", "false", "no", "off":
		default:
			return true
		}
	}
	return false
}

func previewHash(text string) string {
	sum := sha256.Sum256([]byte(text))
	return hex.EncodeToString(sum[:])
}

// pendingPreviews lists, for every session in this checkout, the previews it
// hasn't seen that still match the checkout's branch.
func pendingPreviews(h home, directory, cwd string, now time.Time) ([]judgePreview, error) {
	c, where := findCheckout(directory, cwd, false, now)
	if where == unregistered || !hooksRecordSafe(directory) {
		return nil, nil
	}
	sessions, err := checkoutSessions(h, directory, c, now)
	if err != nil {
		return nil, err
	}
	var out []judgePreview
	for _, s := range sessions {
		ev := contract.Event{Agent: s.Agent, SessionID: s.SessionID, ProjectID: c.ProjectID, Checkout: c.Root}
		eachJudgeNotice(ev, h, directory, func(failure error) { err = failure }, func(id, text string) bool {
			if strings.HasSuffix(id, ".preview") {
				out = append(out, judgePreview{ID: id, Agent: s.Agent, Session: s.SessionID, Text: text, Hash: previewHash(text), session: ev})
			}
			return true
		})
		if err != nil {
			return nil, err
		}
	}
	return out, nil
}

// previewWaiting tells the typed `mex what` whether this session has a rule
// update waiting for the person to see its diff.
func previewWaiting(ev contract.Event, h home, directory string) bool {
	waiting := false
	eachJudgeNotice(ev, h, directory, func(error) {}, func(id, _ string) bool {
		waiting = strings.HasSuffix(id, ".preview")
		return !waiting
	})
	return waiting
}

func judgePreviewCommand(stdin io.Reader, stdout io.Writer, getenv Env) int {
	var req judgePreviewRequest
	if json.NewDecoder(io.LimitReader(stdin, 16384)).Decode(&req) != nil || req.Cwd == "" || strings.ContainsRune(req.Cwd, 0) {
		return 2
	}
	h, now := homeFrom(getenv), time.Now()
	directory := h.recordDirectory()
	out := judgePreviewResponse{OK: true, Previews: []judgePreview{}}
	previews, err := pendingPreviews(h, directory, req.Cwd, now)
	if err != nil {
		out.OK, out.Message = false, "MEX couldn't read its session record: "+err.Error()
		writeJSON(stdout, out)
		return 1
	}
	if previews != nil {
		out.Previews = previews
	}
	if req.Record == nil {
		writeJSON(stdout, out)
		return 0
	}
	if agentShell(getenv) {
		out.Message = "Only you can let a rule update go ahead. Run mex review in your own terminal."
		writeJSON(stdout, out)
		return 0
	}
	for _, p := range previews {
		if p.ID != req.Record.ID {
			continue
		}
		// The receipt is for the exact text shown; a changed diff needs a new look.
		if p.Hash != req.Record.Hash {
			break
		}
		if markJudgeNotice(p.session, h, directory, p.ID, now) {
			if hooks, err := localrecord.OpenHooks(hooksLocation(h, directory)); err == nil {
				out.Recorded, _ = hooks.NoticeShown(p.ID)
				hooks.Close()
			}
		}
		if !out.Recorded {
			out.Message = "MEX couldn't record that you saw this update. If its session is paused, resume it; then try again."
		}
		writeJSON(stdout, out)
		return 0
	}
	out.Message = "This update changed or is gone since it was shown. Nothing was recorded; run mex review again."
	writeJSON(stdout, out)
	return 0
}
