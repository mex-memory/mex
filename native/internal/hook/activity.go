package hook

import (
	"strings"
	"time"
	"unicode"

	"github.com/mex-memory/mex/native/internal/contract"
)

type activityLocation struct {
	Session  string    `json:"session"`
	Project  string    `json:"project"`
	StepAt   time.Time `json:"step_at"`
	Subagent bool      `json:"subagent,omitempty"`
}

func activityFor(ev contract.Event, at time.Time) *activityLocation {
	if ev.SessionID == "" || len(ev.SessionID) > 512 || strings.ContainsFunc(ev.SessionID, unicode.IsControl) ||
		ev.ProjectID == "" || len(ev.ProjectID) > 80 {
		return nil
	}
	return &activityLocation{ev.SessionID, ev.ProjectID, at.UTC(), ev.AgentID != ""}
}

func fileActivityTool(tool *contract.Tool) bool {
	if tool == nil {
		return false
	}
	switch tool.Name {
	case contract.ToolRead, contract.ToolEdit, contract.ToolWrite, contract.ToolPatch:
		return true
	default:
		return false
	}
}

func timesFileActivity(ev contract.Event) bool {
	if fileActivityTool(ev.Tool) {
		return true
	}
	for i := range ev.Batch {
		if fileActivityTool(&ev.Batch[i]) {
			return true
		}
	}
	return false
}
