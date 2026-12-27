package entries

import (
	"encoding/json"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/record"
)

const recentLabel = "Recent decision. "

func (e *Entry) RecentDecision() bool {
	return recentDecision(e.Kind, e.Source.Producer, e.Source.Label)
}

func recentDecision(kind, producer, label string) bool {
	return kind == "decision" && producer == "learn-deeper" &&
		strings.HasPrefix(strings.TrimPrefix(label, "Learned, trial. "), recentLabel)
}

func RecentDecisionLine(e *Entry) string {
	label := strings.TrimPrefix(e.Source.Label, "Learned, trial. ")
	trial := ""
	if label != e.Source.Label {
		trial = "[learned, trial] "
	}
	return trial + strings.TrimPrefix(label, recentLabel) + " — " + e.OneLine + " (" + e.Source.Ref + ")"
}

type RecentTarget struct{ ID, Hash, Confirmed string }

func (t RecentTarget) Matches(itemID, hash string) bool {
	return itemID == t.ID && hash != "" && (hash == t.Hash || hash == t.Confirmed)
}

// ReadRecentTargets binds each decision to the exact revision checked this
// week. If learning cannot run, the last verified sample has a short lease.
func ReadRecentTargets(state *record.Reader, project string) []RecentTarget {
	if state == nil {
		return nil
	}
	raw, found, err := state.BoundedSetting(project, "learning.deep.recent.v1", 4096)
	if err != nil || !found {
		return nil
	}
	var plan struct {
		Targets []RecentTarget
		Expires time.Time
	}
	if json.Unmarshal([]byte(raw), &plan) != nil || len(plan.Targets) > 8 || !time.Now().Before(plan.Expires) {
		return nil
	}
	return plan.Targets
}
