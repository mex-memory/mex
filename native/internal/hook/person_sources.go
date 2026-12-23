package hook

import (
	"path/filepath"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

func (a *sessionOutbox) prompted(what, next string) string {
	return a.promptedText(personLine(what, next))
}

// promptedText records an answer the person asked for, already in its rows.
func (a *sessionOutbox) promptedText(line string) string {
	if a.h.afterOutput != nil && a.directory != "" && a.ev.SessionID != "" && len(a.ev.SessionID) <= 512 {
		a.h.afterOutput(func() {
			// An explicit read on a fresh installation need not create a localrecord.
			if !exists(filepath.Join(a.directory, "hooks.db")) {
				return
			}
			hooks, err := a.open()
			if err == nil {
				defer hooks.Close()
				_ = hooks.RecordPromptedLine(hookSession(a.ev), line, string(a.ev.Kind), a.now)
			}
		})
	}
	return line
}

// pauseLine confirms a typed control. A broader off still holds after a
// resume, so its line names that and the command that clears it.
func (a *sessionOutbox) pauseLine(paused, globalOff, repoOff bool) string {
	switch {
	case paused && globalOff:
		return a.prompted("Paused for this session; MEX is also off everywhere", "mex resume")
	case paused && repoOff:
		return a.prompted("Paused for this session; MEX is also off for this repo", "mex resume")
	case paused:
		return a.prompted("Paused for this session", "mex resume")
	case globalOff:
		return a.prompted("Resumed for this session, but MEX is off everywhere", "mex on --all")
	case repoOff:
		return a.prompted("Resumed for this session, but MEX is off for this repo", "mex on")
	}
	return a.prompted("Resumed for this session", "mex what")
}

func (a *sessionOutbox) offNotice(blocked func(string) bool) {
	if a.ev.AgentID != "" || a.ev.Cwd == "" || a.directory == "" ||
		!(a.ev.Kind == contract.SessionStart || a.ev.Kind == contract.Prompt || a.ev.Kind == contract.Stop) {
		return
	}
	folder := existingFolder(a.ev.Cwd)
	if folder == "" {
		return
	}
	real, err := place.RealPath(folder)
	if err != nil {
		return
	}
	a.ev.Checkout = repoRoot(real)
	key := "off-" + place.ShortHash(a.ev.Checkout)
	if a.ev.Kind != contract.SessionStart || blocked(a.ev.Cwd) || exists(filepath.Join(a.directory, "hook-notices", key)) {
		return
	}
	if legacyRepo(a.ev.Checkout) {
		a.info(key, "off", "This repo has MEX 0.8 files", "mex upgrade", offLinePriority, true, "")
	} else {
		a.info(key, "off", "Off in this repo", "mex", offLinePriority, true, "")
	}
}

func (a *sessionOutbox) surfaceNotice(id string) {
	if id != "" {
		a.info("surface:"+a.ev.ProjectID+":"+id, "surface", id+" turned off after two failed efficacy checks",
			"mex report", deliveryLinePriority, true, id)
	}
}

func (a *sessionOutbox) notices(lever string, captureOn bool) {
	ev := a.ev
	if ev.AgentID != "" || ev.SessionID == "" || ev.Kind == contract.PreTool && lever == "" {
		return
	}
	if faultFeature(a.directory, ev.Agent, string(ev.Kind), codeNotice, a.now, activityFor(ev, a.now)) {
		return
	}
	// Sources that check the worktree stay off the pre-tool path.
	if ev.Kind == contract.SessionStart || ev.Kind == contract.Prompt || ev.Kind == contract.Stop {
		if id, raw := judgeNotice(ev, a.h, a.directory); id != "" {
			a.judgeID = id
			if strings.HasSuffix(id, ".preview") {
				// A summary cannot authorize publication of an unseen diff.
				a.info(id, "judge", "A rule update was proposed", "mex review", judgeLinePriority, false, "")
			} else {
				first, _, _ := strings.Cut(raw, "\n")
				a.info(id, "judge", first, "mex review", judgeLinePriority, false, noticeIDs(id))
			}
		}
	}
	if ev.Kind == contract.SessionStart {
		if line, mark := errorsNotice(a.directory, a.now); line != "" {
			a.info("errors:"+mark, "errors", line, "", errorLinePriority, true, mark)
		}
		if line, mark := busyNotice(a.directory, a.now); line != "" {
			a.info("busy:"+mark, "busy", line, "", busyLinePriority, true, mark)
		}
	}
	if ids, line := adviceNotice(ev, a.h, a.directory); len(ids) != 0 {
		a.info("advice:"+place.ShortHash(strings.Join(ids, "\x00")), "advice", line, "", adviceLinePriority, true, noticeIDs(ids...))
	}
	if captureOn {
		compactOfferNotice(ev, a.h, a.directory, a.now, func(id, command string) {
			a.info(id, "compact", "Measured enough long sessions to suggest a compaction window", command,
				offerLinePriority, true, noticeIDs(id))
		})
	}
	ledgerNotice(ev, a.h, a.directory, a.now, func(n ledgerPersonNotice) {
		what, step, _ := strings.Cut(n.text, ". Run ")
		next := "mex report"
		if _, cmd, ok := strings.Cut(step, "`"); ok {
			next, _, _ = strings.Cut(cmd, "`")
		}
		if name, ok := strings.CutPrefix(what, "MEX turned off "); ok {
			name, _, _ = strings.Cut(name, " after ")
			what = "Turned off " + name + ": no savings in 10 sessions"
		} else if setting, ok := strings.CutPrefix(what, "MEX restored "); ok {
			setting, _, _ = strings.Cut(setting, " after ")
			what = "Restored " + setting + ": no savings"
		} else if name, ok := strings.CutPrefix(what, "MEX's priced ledger estimated zero or negative savings for "); ok {
			// Report-only: the whole sentence would be cut off before it says
			// that nothing was changed.
			name, _, _ = strings.Cut(name, " over the last ")
			name, _, _ = strings.Cut(name, ". ")
			what = "No savings from " + name + " yet; MEX changed nothing"
		}
		a.info(n.id, "ledger", what, next, ledgerLinePriority, true, noticeIDs(n.id))
	})
	if lever != "" {
		what, step, _ := strings.Cut(lever, ". Run ")
		next := "mex what"
		if _, cmd, ok := strings.Cut(step, "`"); ok {
			next, _, _ = strings.Cut(cmd, "`")
		} else if strings.Contains(lever, "/compact") {
			what, _, _ = strings.Cut(lever, ". Starting")
			next = "/clear or /compact"
			if ev.Agent == "codex" {
				next = "/new or /compact"
			}
		}
		// The same sentence can be true again after compaction. The nudge state
		// decides whether it is new; the key includes the time so the old row
		// does not swallow it.
		a.info("lever:"+a.identity()+":"+a.now.UTC().Format(time.RFC3339Nano)+":"+place.ShortHash(lever), "lever", what, next, ledgerLinePriority, false, "")
	}
}

func (a *sessionOutbox) personalNotices(notes []personalNote) {
	for _, note := range notes {
		body, _, _ := strings.Cut(note.Note, "\n")
		next := "mex doctor"
		if what, cmd, ok := strings.Cut(body, "Unstage it with: "); ok {
			body, next = strings.TrimRight(strings.TrimSpace(what), "."), cmd
			if len(next) > 45 {
				next = "mex doctor"
			}
			// The command is the step; the sentence gives way to it.
			if len(body)+len(localrecord.NextStep(next)) > personLineRoom {
				body = strings.Replace(body, " is a personal rule and it is staged", " is personal and staged", 1)
			}
		}
		a.info("personal:"+a.ev.ProjectID+":"+place.ShortHash(note.Key+"\x00"+body), "personal", body, next,
			personalLinePriority, true, note.Key)
	}
}

func (a *sessionOutbox) commitPersonalReceipt(l localrecord.SessionLine) {
	rememberPersonalExclude(a.h.mex, a.ev.ProjectID, []personalNote{{Key: l.Receipt}})
}

func countNoun(count int, one, many string) string {
	if count == 1 {
		return one
	}
	return many
}
