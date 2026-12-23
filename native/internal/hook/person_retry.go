package hook

import (
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	localrecord "github.com/mex-memory/mex/native/record"
)

const outboxSpoolBytes = 128 << 10

type stagedActivity struct {
	At     time.Time
	Events []localrecord.SessionEvent
	Lines  []localrecord.SessionLine
}

// A decision is already saved in its epoch budget when SQLite becomes busy.
// Keep just its bounded activity metadata until the next hook can save it.
func (a *sessionOutbox) stage(marker, shared string) {
	if len(a.lines)+len(a.events) == 0 || !touchOutbox(marker) {
		return
	}
	payload, err := json.Marshal(stagedActivity{At: a.now, Events: a.events, Lines: a.lines})
	if err != nil || len(payload) > outboxSpoolBytes || !outboxDirectory(marker+".staged", true) {
		return
	}
	file, err := os.CreateTemp(marker+".staged", "pending-")
	if err != nil {
		return
	}
	path := file.Name()
	n, err := file.Write(payload)
	closeErr := file.Close()
	if err != nil || closeErr != nil || n != len(payload) || os.Rename(path, path+".json") != nil {
		_ = os.Remove(path)
		return
	}
	if slices.ContainsFunc(a.lines, func(line localrecord.SessionLine) bool { return line.Transferable }) {
		touchOutbox(shared)
	}
}

func (a *sessionOutbox) retryStaged(hooks *localrecord.Hooks, marker, shared string) {
	dir := marker + ".staged"
	if !outboxDirectory(dir, false) {
		return
	}
	f, err := os.Open(dir)
	if err != nil {
		return
	}
	defer f.Close()
	names, _ := f.Readdirnames(16)
	for _, name := range names {
		if !strings.HasSuffix(name, ".json") {
			continue
		}
		path := filepath.Join(dir, name)
		var batch stagedActivity
		data, err := boundedJudgeRead(path, outboxSpoolBytes)
		if err != nil || json.Unmarshal(data, &batch) != nil {
			continue
		}
		pending := *a
		pending.now, pending.events, pending.lines = batch.At, batch.Events, batch.Lines
		if pending.save(hooks, marker, shared) {
			_ = os.Remove(path)
		}
	}
}

type printedLine struct {
	Session      localrecord.Session
	Lines        []localrecord.SessionLine
	Text, Moment string
	Now          time.Time
}

func (p printedLine) complete(hooks *localrecord.Hooks, h home, directory string) bool {
	if hooks.CompleteSessionLines(p.Session, p.Lines, p.Text, p.Moment, p.Now) != nil {
		return false
	}
	a := sessionOutbox{h: h, directory: directory, now: p.Now, ev: contract.Event{
		SessionID: p.Session.SessionID, Agent: p.Session.Agent, ProjectID: p.Session.ProjectID, Checkout: p.Session.Checkout,
	}}
	a.receipts(hooks, p.Lines)
	return true
}
