package hook

import (
	"strings"
	"time"
	"unicode"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/rapid"
)

type activityLocation = rapid.Activity

func activityFor(ev contract.Event, at time.Time) *activityLocation {
	if ev.SessionID == "" || len(ev.SessionID) > 512 || strings.ContainsFunc(ev.SessionID, unicode.IsControl) ||
		ev.ProjectID == "" || len(ev.ProjectID) > 80 {
		return nil
	}
	return &activityLocation{Session: ev.SessionID, Project: ev.ProjectID, StepAt: at.UTC(), Subagent: ev.AgentID != ""}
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
