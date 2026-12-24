package delivery

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
)

// structuredEdit reads an edit tool the contract leaves as "other" when the
// payload still carries the same old and new text Edit and Write do. Claude
// Code sends MultiEdit and NotebookEdit that way. A call with no bytes is not
// an edit the ledger can judge: the journal keeps the path and the outcome
// stays unknown.
func structuredEdit(ev contract.Event, t contract.Tool, base toolView, at time.Time) (toolView, bool) {
	if t.RawName != "MultiEdit" && t.RawName != "NotebookEdit" || len(t.RawInput) == 0 {
		return toolView{}, false
	}
	var in struct {
		Path     string     `json:"file_path"`
		Notebook string     `json:"notebook_path"`
		Mode     string     `json:"edit_mode"`
		Source   *string    `json:"new_source"`
		Old      *string    `json:"old_string"`
		New      *string    `json:"new_string"`
		Edits    []editHunk `json:"edits"`
	}
	if json.Unmarshal(t.RawInput, &in) != nil {
		return toolView{}, false
	}
	mode := strings.TrimSpace(in.Mode)
	v := base
	raw := in.Path
	if t.RawName == "NotebookEdit" {
		raw = in.Notebook
	}
	if strings.TrimSpace(raw) == "" {
		return toolView{}, false
	}
	v.path = slash(shellparse.Resolve(ev.Cwd, raw))
	switch {
	case t.RawName == "MultiEdit":
		if !multiHunks(&v, in.Edits) {
			return toolView{}, false
		}
	case in.Old != nil && in.New != nil:
		v.name = contract.ToolEdit
		v.removed = boundedText(*in.Old, 32768)
		v.removedTruncated = len(v.removed) < len(*in.Old)
		v.added = *in.New
		v.knownEdit = true
	case strings.EqualFold(mode, "delete"):
		v.name = contract.ToolEdit
		v.knownEdit = true
	case in.Source != nil:
		v.name = contract.ToolWrite
		v.added = *in.Source
		v.knownEdit = true
		v.created = strings.EqualFold(mode, "insert")
	default:
		return toolView{}, false
	}
	if len(v.added) > 32768 {
		// Oversized text is unknown. Keep the length, not the bytes.
		v.added = strings.Repeat("x", 32769)
	}
	// The per-call event and the batch share one key. The subagent id is part
	// of that key, so the edit is scored only for the agent who was shown the rule.
	if !at.IsZero() {
		v.editKey = capture.RuleEditKey(ev, t, at)
	}
	return v, true
}

type editHunk struct {
	Old *string `json:"old_string"`
	New *string `json:"new_string"`
}

func multiHunks(v *toolView, edits []editHunk) bool {
	if len(edits) == 0 {
		return false
	}
	var removed, added strings.Builder
	for _, h := range edits {
		// One hunk without both sides hides whether the pattern was added.
		if h.Old == nil || h.New == nil {
			return false
		}
		removed.WriteString(*h.Old)
		removed.WriteByte('\n')
		added.WriteString(*h.New)
		added.WriteByte('\n')
	}
	v.name = contract.ToolEdit
	v.removed = boundedText(removed.String(), 32768)
	v.removedTruncated = len(v.removed) < removed.Len()
	v.added = added.String()
	v.knownEdit = true
	return true
}
