// Package hook is the entry point every agent hook calls.
//
// Whatever happens in here, the agent must keep working: Run always returns 0
// and always writes one valid JSON reply. Anything unexpected becomes the empty
// reply, which means "do nothing".
package hook

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"slices"
	"strings"
	"sync"
	"time"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/delivery"
	"github.com/mex-memory/mex/native/internal/adapter"
	_ "github.com/mex-memory/mex/native/internal/adapter/antigravity" // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/claude"      // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/codex"       // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/copilot"     // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/cursor"      // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/devin"       // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/gemini"      // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/kiro"        // registers the profile
	_ "github.com/mex-memory/mex/native/internal/adapter/opencode"    // registers the profile
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/hookinput"
	"github.com/mex-memory/mex/native/internal/rapid"
	"github.com/mex-memory/mex/native/internal/startup"
	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

// Version is set at build time with -ldflags "-X .../hook.Version=...".
var Version = "dev"

const (
	// maxPayload caps how much of a hook payload is read. Larger payloads are
	// drained and ignored rather than buffered.
	maxPayload = hookinput.MaxPayload
	// readTimeout stops a hook from hanging when an agent keeps stdin open.
	readTimeout = hookinput.ReadTimeout
)

// emptyReply is valid output for every supported agent and means "do nothing".
var emptyReply = []byte("{}\n")

// Env is the subset of the process environment the shim looks at.
type Env func(key string) string

// Run handles one hook call and returns the process exit code, which is always 0.
func Run(args []string, stdin io.Reader, stdout, stderr io.Writer, getenv Env) (code int) {
	return RunPrepared(args, stdin, stdout, stderr, getenv, time.Time{}, nil)
}

// RunPrepared takes a single request started during Windows initialization.
// A nil channel retains the synchronous path used by other commands and systems.
func RunPrepared(args []string, stdin io.Reader, stdout, stderr io.Writer, getenv Env, started time.Time, pending <-chan startup.Snapshot) (code int) {
	return RunCommand(nil, args, stdin, stdout, stderr, getenv, started, pending)
}

// RunCommand takes ownership of the optional prepared request. When a guard
// is already active it remains responsible for the sole reply and deadline.
func RunCommand(active *rapid.Context, args []string, stdin io.Reader, stdout, stderr io.Writer, getenv Env, started time.Time, pending <-chan startup.Snapshot) (code int) {
	if started.IsZero() {
		started = time.Now()
	}
	var guard *runGuard
	defer func() {
		if r := recover(); r != nil {
			code = 0
			guard.reply(stdout, emptyReply)
			if len(args) >= 2 {
				notePanic(getenv, args[0], args[1], r, guard.activityLocation())
			}
		}
	}()

	if len(args) > 0 {
		switch args[0] {
		case "--self-test":
			return selfTest(stdout)
		case "--version":
			_, _ = io.WriteString(stdout, Version+"\n")
			return 0
		case "--status":
			return status(stdout, homeFrom(getenv), runtime.GOOS)
		case "--cleanup-orphan":
			if getenv("MEX_BACKGROUND") != "1" {
				cleanupOrphan(homeFrom(getenv), orphanCleanupTimeout)
			}
			return 0
		case "--check-stage":
			return checkStage(args[1:], getenv)
		case "--check-run":
			return checkRun(stdin, stdout)
		case "--graph-read":
			return graphRead(stdin, stdout)
		case "--delivery-probe":
			return deliveryProbe(stdin, stdout)
		case "--brief-run":
			return briefRun(stdin, stdout)
		case "--delivery-replay":
			return deliveryReplay(stdin, stdout, getenv)
		case "--ledger-settle":
			return settleLedger(stdin, stdout, getenv)
		case "--what":
			return whatReport(stdin, stdout, getenv)
		case "--session-pause":
			return sessionPauseCommand(stdin, stdout, getenv)
		case "--session-pause-exact":
			return sessionPauseCommand(stdin, stdout, getenv, true)
		case "--judge-preview":
			return judgePreviewCommand(stdin, stdout, getenv)
		case "--surfaces":
			return surfaceReport(stdin, stdout, getenv)
		case "--span-study":
			return spanStudy(stdin, stdout)
		case "--anchor-study":
			return anchorStudy(stdin, stdout)
		case "--pair-study":
			return pairStudy(stdin, stdout)
		case "--probe":
			return explicitProbe(stdin, stdout, getenv)
		case "--recall":
			return recallRank(stdin, stdout)
		case "--pattern-check":
			return patternCheck(stdin, stdout)
		case "--would-fire":
			return wouldFire(stdin, stdout)
		case "run":
			// The Codex wrapper: the command always runs, whatever MEX's state.
			return runWrapped(args, stdin, stdout, stderr, getenv)
		}
	}

	// Terminal-wide off and MEX's own runs do nothing before reading input,
	// resolving storage, capturing payloads or starting background work.
	if getenv("MEX_OFF") == "1" || getenv("MEX_BACKGROUND") == "1" {
		out := emptyReply
		if len(args) >= 2 {
			if profile, found := adapter.Lookup(args[0]); found {
				out = profile.EmptyReply(args[1])
			}
		}
		_, _ = stdout.Write(out)
		return 0
	}
	for _, arg := range args {
		if arg == "--mex-managed" {
			// Prototype project registrations are inert after machine install.
			return 0
		}
	}

	// Registered command lines are `mex-hook <agent> <event>`.
	if len(args) < 2 {
		_, _ = readPayload(stdin, readTimeout)
		_, _ = stdout.Write(emptyReply)
		return 0
	}
	agent, nativeEvent := args[0], args[1]
	h := homeFrom(getenv)
	if len(args) > 2 && args[2] == "--delivery-trace" {
		h.deliveryError = func(err error) { _, _ = fmt.Fprintln(stderr, "delivery failed:", err) }
		h.deliveryTrace = func(name string, elapsed time.Duration) {
			_, _ = fmt.Fprintf(stderr, "delivery phase %s %d\n", name, elapsed.Nanoseconds())
		}
	}
	baseHome := h
	resolveUsage := sync.OnceValues(func() (place.Location, bool) { return hookUsageLocation(baseHome, getenv) })
	h.usageLocation = resolveUsage
	// The clock starts before the payload is read: a stall anywhere after
	// this leaves a trace.
	empty := emptyReply
	if profile, found := adapter.Lookup(agent); found {
		empty = profile.EmptyReply(nativeEvent)
	}
	located := h
	if active != nil {
		active.Reporter <- noteForced
		guard = &runGuard{active.Guard}
	} else {
		guard = armRunGuard(agent, nativeEvent, started, stdout, empty, func() string {
			if !located.mexInstalled() {
				return ""
			}
			return located.recordDirectory()
		}, h.deliveryTrace)
	}
	defer guard.finish()
	h.guard = guard
	h.armGiveUp(agent, nativeEvent, started)
	// Preparation has already marked read. On a slow handoff its worker
	// may still be blocked at a later step that the deadline must report.
	if active == nil {
		h.at("read")
	}
	var payload []byte
	var ok bool
	if pending != nil {
		p := <-pending
		if active != nil {
			if active.Failure != nil {
				panic(active.Failure)
			}
			if active.Handled {
				if active.Late {
					h.ranOut(p.Directory, agent, nativeEvent, hookNow())
				}
				if active.Flush != nil || active.Late {
					_ = localrecord.ResumeUsage(p.Usage, active.Flush)
					guard.at("reply")
					guard.reply(stdout, active.Reply)
				}
				return 0
			}
		}

		payload, ok = p.Body, p.OK
		h.prepared = &p
		if p.Ready {
			h.usageLocation = func() (place.Location, bool) { return p.Usage, p.Track }
		}
	} else {
		payload, ok = readPayload(stdin, readTimeout)
	}
	if dir := getenv("MEX_HOOK_RECORD"); dir != "" && ok {
		h.capture = func(ev contract.Event, directory string, global controls) {
			if captureEnabled(directory, ev.ProjectID, global) {
				record(dir, ev.Agent, nativeEvent, payload)
			}
		}
	}
	var afterOutput []func()
	h.afterOutput = func(done func()) { afterOutput = append(afterOutput, done) }
	var afterRun []func()
	h.afterRun = func(done func()) { afterRun = append(afterRun, done) }
	defer func() {
		for _, done := range afterRun {
			done()
		}
	}()
	out := handle(agent, nativeEvent, payload, ok, h, hookNow(), func(actual string, sessionStart, failed bool) {
		usageLocation, usageEnabled := h.usageLocation()
		if usageEnabled {
			recordHookUsage(usageLocation, actual, sessionStart, failed, time.Since(started))
		}
	})
	h.at("reply")
	if guard.reply(stdout, out) {
		h.at("after-reply")
		for _, done := range afterOutput {
			done()
		}
	}
	return 0
}

// silent is the reply when the hook ran in an agent MEX has no profile for.
// Empty output with exit 0 means "do nothing" to every agent.
var silent = []byte{}

// handle turns one payload into the agent's reply after consent and checkout
// resolution. Delivery errors are ignored so every agent call can continue.
func handle(agent, nativeEvent string, payload []byte, ok bool, h home, now time.Time, observe ...func(string, bool, bool)) []byte {
	if !ok {
		if p, found := adapter.Lookup(agent); found {
			if len(observe) > 0 && !h.controls().Off {
				observe[0](agent, false, true)
			}
			return p.EmptyReply(nativeEvent)
		}
		return emptyReply
	}

	// A hook registered for one agent may be running inside another.
	if real := adapter.Detect(payload); real != "" && real != agent {
		if _, known := adapter.Lookup(real); !known || h.hasOwnHooks(real) {
			// Its own MEX hooks answer it, or MEX can't speak its format.
			return silent
		}
		agent = real
	}

	profile, found := adapter.Lookup(agent)
	if !found {
		return emptyReply
	}
	h.at("controls")
	global := h.controls()
	h.cacheOutputLevers(global)
	observeAllowed := !global.Off
	sessionStart, failed := false, false
	defer func() {
		if observeAllowed && len(observe) > 0 {
			observe[0](agent, sessionStart, failed)
		}
	}()
	var instruction *adapter.InstructionLoad
	h.at("parse")
	var ev contract.Event
	var err error
	if h.prepared != nil && h.prepared.Ready {
		ev = h.prepared.Parsed
	} else {
		ev, err = profile.Parse(nativeEvent, payload)
	}
	if observer, ok := profile.(adapter.InstructionObserver); ok && err != nil {
		load, handled, loadErr := observer.ParseInstructionLoad(nativeEvent, payload)
		if handled {
			ev, err, instruction = load.Event, loadErr, &load
		}
	}
	if errors.Is(err, adapter.ErrSkip) {
		return profile.EmptyReply(nativeEvent)
	}
	if err != nil {
		failed = true
		if !errors.Is(err, adapter.ErrUnknownEvent) {
			noteHookError(h.recordDirectory(), agent, nativeEvent, errParse, err.Error(), now)
		}
		return profile.EmptyReply(nativeEvent)
	}
	sessionStart = ev.Kind == contract.SessionStart
	if _, control := sessionControl(ev); global.Off && !control && !whatPrompt(ev) {
		return profile.EmptyReply(nativeEvent)
	}
	if h.orphaned(sessionStart) {
		return profile.EmptyReply(nativeEvent)
	}
	if !h.mexInstalled() {
		if !global.Off && h.capture != nil {
			h.capture(ev, "", global)
		}
		out, _ := profile.Render(ev, contract.Reply{})
		return out
	}

	// Where MEX isn't on, exit at once: nothing behind this line runs. A repo
	// MEX was never turned on in gets one notice, at the first session there.
	h.at("checkout")
	recordDirectory := h.recordDirectory()
	path, isFile := eventPath(ev)
	var checkout hookCheckout
	var state where
	if h.prepared != nil && h.prepared.Ready {
		checkout, state = h.prepared.Checkout, h.prepared.Checkout.Where(now)
	} else {
		checkout, state = findCheckout(recordDirectory, path, isFile, now)
	}
	ev.ProjectID, ev.Checkout = checkout.ProjectID, checkout.Root
	h.guard.setDirectory(recordDirectory, activityFor(ev, now))
	managedLines := managesPersonLines(ev)
	outbox := sessionOutbox{ev: ev, h: h, directory: recordDirectory, surface: displaySurface(ev, h), now: now}
	if whatPrompt(ev) && state != unregistered {
		observeAllowed = false
		support, _ := profile.Capabilities().Support(contract.Prompt)
		if !support.ConsumePrompt {
			return profile.EmptyReply(nativeEvent)
		}
		for _, name := range []string{"hooks.db", "hooks.db-wal", "hooks.db-shm"} {
			if !safeTelemetryFile(filepath.Join(recordDirectory, name)) {
				return profile.EmptyReply(nativeEvent)
			}
		}
		summary, err := localrecord.ReadWhat(filepath.Join(recordDirectory, "hooks.db"), ev.SessionID, ev.ProjectID, ev.Checkout)
		if err != nil {
			return profile.EmptyReply(nativeEvent)
		}
		summary.Paused = summary.Paused || sessionPaused(recordDirectory, agent, ev.SessionID)
		line := strings.Join(summary.Answer(localrecord.WhatState{RepoOff: state == switchedOff, GlobalOff: global.Off,
			RuleUpdate: previewWaiting(ev, h, recordDirectory)}), "\n")
		if managedLines {
			line = outbox.promptedText(line)
		}
		out, _ := profile.Render(ev, contract.Reply{ConsumePrompt: true, PersonLine: line})
		return out
	}
	if paused, recognized := sessionControl(ev); recognized && state != unregistered {
		observeAllowed = false
		support, _ := profile.Capabilities().Support(contract.Prompt)
		if !support.ConsumePrompt || !changeSessionPause(ev, recordDirectory, paused, localrecord.OpenHooks) {
			return profile.EmptyReply(nativeEvent)
		}
		line := "MEX is resumed for this session."
		if paused {
			line = "MEX is paused for this session. Type `mex resume` to resume."
		}
		if global.Off {
			line += " MEX is still off everywhere."
		} else if state == switchedOff {
			line += " MEX is still off for this repo."
		}
		if managedLines {
			line = outbox.pauseLine(paused, global.Off, state == switchedOff)
		}
		out, _ := profile.Render(ev, contract.Reply{ConsumePrompt: true, PersonLine: line})
		return out
	}
	if global.Off || state == switchedOff || h.isPaused(recordDirectory, agent, ev.SessionID) {
		observeAllowed = false
		if ev.Kind == contract.SessionEnd && ev.SessionID != "" {
			h.endBeat(agent, ev.SessionID, now)
		}
		return profile.EmptyReply(nativeEvent)
	}
	// An end alone would only invent a session that started as it ended.
	if ev.Kind == contract.SessionEnd && !h.sawSession(agent, ev.SessionID, recordDirectory) {
		return profile.EmptyReply(nativeEvent)
	}
	h.beat(agent, ev.SessionID, ev.Cwd, ev.Kind == contract.SessionStart, now)
	if ev.Kind == contract.SessionEnd {
		h.endBeat(agent, ev.SessionID, now)
	}
	if h.capture != nil {
		h.capture(ev, recordDirectory, global)
	}
	if state != switchedOn {
		h.at("off-notice")
		reply := contract.Reply{}
		if managedLines && state == unregistered {
			outbox.offNotice(pathBlocksNotice)
			out, _ := outbox.render(profile, reply)
			return out
		}
		if state == unregistered && ev.Kind == contract.SessionStart && ev.AgentID == "" && !pathBlocksNotice(ev.Cwd) {
			reply.PersonLine = firstOffNotice(recordDirectory, ev.Cwd)
		}
		out, _ := profile.Render(ev, reply)
		return out
	}
	if instruction != nil {
		observeInstruction(ev, h, recordDirectory, instruction.Path)
		return profile.EmptyReply(nativeEvent)
	}

	// Explicit note commands apply in both study arms.
	if reply, handled := typedNote(ev, h); handled {
		if managedLines {
			reply.PersonLine = outbox.prompted(reply.PersonLine, "mex what")
		}
		out, _ := profile.Render(ev, reply)
		return out
	}
	if managedLines && ev.Kind == contract.Prompt && showsPersonLine(ev, outbox.surface) {
		startPersonTurn(recordDirectory, ev, now)
	}
	h.at("capture")
	captureOn := h.captureOn(recordDirectory, ev.ProjectID, global)
	holdout := ledgerHoldout(ev, h, recordDirectory, global.LedgerHoldout, captureOn, now)
	// Both study arms keep the local capture and filter inputs.
	captureEnv := capture.Env{RecordDirectory: recordDirectory, Now: now, Getenv: h.env, Attributed: attributedEdits(recordDirectory, ev)}
	share := prepareShellShare(ev, recordDirectory, h.mex)
	captureEnv.Share = share
	if ev.AgentID != "" && (ev.Agent == "claude-code" || ev.Agent == "codex") {
		captureEnv.Subagent = noteSubagentRows(ev, recordDirectory, now)
	}
	captureLifecycle := ev.Kind == contract.SessionStart || ev.Kind == contract.SessionEnd || ev.Kind == contract.PreCompact
	if captureOn {
		if err := capture.Hook(ev, captureEnv); err != nil {
			noteStopCaptureGap(ev, recordDirectory, now)
		}
		noteStopShellChanges(ev, recordDirectory, now, share)
	}
	// The session's ledger request is staged before delivery: a session end
	// often gives up in delivery on a busy machine, and nothing else would
	// ask for that session's ledger later.
	ledgerReady := captureOn && capture.StageLedgerFinish(ev, captureEnv, global.LedgerHoldout)
	if holdout {
		if captureOn && captureLifecycle {
			startBackground(h, recordDirectory)
		}
		if managedLines {
			out, _ := outbox.render(profile, contract.Reply{})
			return out
		}
		return profile.EmptyReply(nativeEvent)
	}
	h.at("changes")
	noteJudgeEdits(ev, recordDirectory)
	noteChanged(ev, recordDirectory, noteEdit(ev, recordDirectory), now)
	pruneChanged(ev, recordDirectory, now)
	freeStage(ev, h, recordDirectory)
	judgeReady := false
	if ev.Kind == contract.Stop {
		judgeReady = requestJudge(ev, recordDirectory, nil)
		judgeReady = requestStopCheck(ev, h, recordDirectory, now) || judgeReady
	}
	canNotice := false
	switch ev.Kind {
	case contract.SessionStart, contract.SubagentStart, contract.PostCompact, contract.PostToolBatch, contract.PostToolFailure, contract.SessionEnd:
		support, _ := profile.Capabilities().Support(ev.Kind)
		canNotice = support.PersonLine
	case contract.PostTool:
		if ev.Agent != "claude-code" {
			support, _ := profile.Capabilities().Support(ev.Kind)
			canNotice = support.PersonLine
		}
	}
	toModel, known := profile.Capabilities().Support(ev.Kind)
	changes := sessionChanged(ev, recordDirectory)
	if share != nil && !share.Ready() {
		share.SetDirs(shellHintDirs(ev, recordDirectory, hookShellCommands(ev), changes))
	}
	if ev.Kind == contract.SessionStart && ev.AgentID == "" && (ev.Agent == "claude-code" || ev.Agent == "codex") {
		h.at("killed-hooks")
		noteKilledHooks(recordDirectory, now)
	}
	if h.giveUp.IsZero() {
		// Run arms the clock at the start; a direct call arms it here.
		h.armGiveUp(ev.Agent, nativeEvent, now)
	}
	if h.ranOut(recordDirectory, ev.Agent, nativeEvent, now) {
		out, _ := profile.Render(ev, contract.Reply{})
		return out
	}
	denv := delivery.Environment{StartBudget: testStartBudget, Notices: canNotice, NoContext: !known || toModel.Context == adapter.ChannelNone, CaptureDisabled: !captureOn, Trace: h.deliveryTrace, Scorer: h.scorer, Aids: h.aids, Surfaces: h.surfaces, Home: h.mex, RecordDirectory: recordDirectory, Now: now, Changed: changes.Lines, ShellMtimes: changes.ShellMtimes, Worktree: share, Fail: func(feature string, err error) {
		noteFeatureError(recordDirectory, ev.Agent, nativeEvent, feature, err, now, activityFor(ev, now))
	}, RecordShellChanges: func(changed delivery.ChangedLines, mtimes map[string]int64) {
		noteShellChanged(changedPath(recordDirectory, ev), changed, mtimes)
	}, KeepSession: func(agent, id string) bool {
		info, err := os.Stat(filepath.Join(h.heartbeatDir(agent), safeName(id)))
		if err != nil {
			return !os.IsNotExist(err)
		}
		return now.Sub(info.ModTime()) <= 30*24*time.Hour
	}, Resolve: func(path string, isFile bool) (string, string) {
		// Each touched path picks its own repo; one that is off or not
		// registered gets nothing.
		c, st := findCheckout(recordDirectory, path, isFile, now)
		if st != switchedOn {
			return "", ""
		}
		return c.ProjectID, c.Root
	}}
	if ev.Kind == contract.SessionStart {
		switch ev.Agent {
		case "claude-code":
			denv.AgentHome = h.claudeDirectory()
		case "codex":
			denv.AgentHome = h.codex
		}
		if !filepath.IsAbs(denv.AgentHome) && denv.AgentHome != "" && filepath.IsAbs(ev.Cwd) {
			denv.AgentHome = filepath.Join(ev.Cwd, denv.AgentHome)
		}
		if filepath.IsAbs(denv.AgentHome) {
			denv.AgentHome, _ = place.AbsolutePath(denv.AgentHome)
		} else {
			denv.AgentHome = ""
		}
	}
	if h.guard != nil && timesFileActivity(ev) {
		sampled := false
		denv.MeasureActivity = func() time.Duration {
			if sampled {
				return 0
			}
			sampled = true
			return base(h.guard).Elapsed()
		}
	}
	if managedLines {
		denv.SessionActivity = outbox.activity
		denv.SurfaceNotice = outbox.surfaceNotice
	}
	h.at("delivery")
	reply, deliveryErr := delivery.Handle(originalBatchReads(ev, h, recordDirectory), denv)
	if deliveryErr != nil {
		if h.deliveryError != nil {
			h.deliveryError(deliveryErr)
		}
		noteHookError(recordDirectory, ev.Agent, nativeEvent, errorKind(deliveryErr), deliveryErr.Error(), now, activityFor(ev, now))
		failed = true
		// A start brief that couldn't be recorded still goes out.
		var partial *delivery.PartialError
		if !errors.As(deliveryErr, &partial) {
			reply = contract.Reply{}
		}
	}
	// The speed bump, on every agent whose pre-tool hook can deny a call.
	if !h.ranOut(recordDirectory, ev.Agent, nativeEvent, now) && ev.Kind == contract.PreTool && !h.levers.raw && !h.levers.noBump && !failed {
		if support, ok := profile.Capabilities().Support(ev.Kind); ok && support.Deny {
			h.at("speed-bump")
			reply = mergeReplies(reply, delivery.SpeedBump(ev, denv))
		}
	}
	// Proof checks at Stop, on every agent that can send the agent back.
	// They read the session's changed lines, which other stops don't load.
	if !h.ranOut(recordDirectory, ev.Agent, nativeEvent, now) && ev.Kind == contract.Stop && (ev.Agent == "claude-code" || ev.Agent == "codex" || h.getenv("MEX_EARLY_AGENTS") == "1") && !h.levers.raw && !h.levers.noStop && !failed && reply.Decision != contract.Deny {
		if support, ok := profile.Capabilities().Support(ev.Kind); ok && support.Deny {
			h.at("stop-check")
			senv := denv
			if managedLines && h.afterRun != nil {
				senv.KeepStopRecord = func(db *localrecord.Hooks) {
					outbox.stopRecord = db
					h.afterRun(func() {
						if outbox.stopRecord != nil {
							_ = outbox.stopRecord.Close()
						}
					})
				}
			}
			changed := stopChanges(recordDirectory, ev)
			senv.StopEdits = changed.StopEdits
			senv.SubagentRows = changed.Rows
			senv.HostExit = codexHostExit(h, ev)
			if changed.StopGap != nil {
				senv.StopCaptureGap = *changed.StopGap
			}
			stop := delivery.StopChecks(ev, senv)
			if managedLines {
				// Blocking checks already use the activity outbox. A missing
				// package manager is a notice only, never a send-back event.
				if stop.Decision == "" && stop.PersonLine != "" && ev.AgentID == "" {
					outbox.info("check:"+outbox.identity()+":"+place.ShortHash(stop.PersonLine), "info",
						stop.PersonLine, "", adviceLinePriority, false, "")
				}
				stop.PersonLine = ""
			}
			reply = mergeReplies(reply, stop)
		}
	}
	// Process rules, once, when work is handed in. A strong rule stops the
	// command once on a host whose pre-tool hook can deny, so the reminder
	// arrives before the commit. A trial stays context. Stop does not block.
	// A host that drops the text (NoContext) is left unchanged. A command
	// already stopped for another reason has not been seen, so the reminder
	// stays unused until a later attempt.
	if !h.ranOut(recordDirectory, ev.Agent, nativeEvent, now) && !failed && !h.levers.raw && !denv.NoContext && reply.Decision != contract.Deny && handInEvent(ev) {
		h.at("hand-in")
		henv := denv
		henv.Changed = sessionChangedLines(recordDirectory, ev)
		if ev.Kind == contract.PreTool && toModel.Deny {
			henv.CanDeny = true
		}
		reply = mergeReplies(reply, delivery.HandIn(ev, henv))
	}
	leverStart := time.Now()
	var leverReply contract.Reply
	var measured *localrecord.LeverObservation
	if !h.ranOut(recordDirectory, ev.Agent, nativeEvent, now) {
		leverReply, measured = levers(ev, h, recordDirectory, now, captureOn)
	}
	leverTime := time.Since(leverStart)
	leverDenied := reply.Decision != contract.Deny
	reply = mergeReplies(reply, leverReply)
	// One line, once per session, after a commit that reads like a decision.
	late := h.ranOut(recordDirectory, ev.Agent, nativeEvent, now)
	if !late {
		if line := delivery.DecisionPrompt(ev, recordDirectory); line != "" {
			reply.Context = appendMarked(reply.Context, "decision", line)
		}
	}
	// A rule stated in passing, quoted back so the agent can keep it.
	if !late {
		if line := delivery.RulePrompt(ev); line != "" && !failed {
			reply.Context = appendMarked(reply.Context, "note-offer", line)
		}
	}
	noticeID := ""
	var adviceNoticeIDs []string
	if !late && managedLines && !failed {
		outbox.notices(reply.PersonLine, captureOn)
	}
	if support, ok := profile.Capabilities().Support(ev.Kind); !late && !managedLines && ok && support.PersonLine && !failed {
		if id, text := judgeNotice(ev, h, recordDirectory); id != "" {
			noticeID = id
			if reply.PersonLine != "" {
				reply.PersonLine += "\n"
			}
			reply.PersonLine += text
		}
	}
	if support, ok := profile.Capabilities().Support(ev.Kind); !late && !managedLines && ok && support.PersonLine && !failed {
		if ids, text := adviceNotice(ev, h, recordDirectory); len(ids) > 0 {
			adviceNoticeIDs = ids
			if reply.PersonLine != "" {
				reply.PersonLine += "\n"
			}
			reply.PersonLine += text
		}
		if captureOn {
			if text := compactOfferNotice(ev, h, recordDirectory, now); text != "" {
				if reply.PersonLine != "" {
					reply.PersonLine += "\n"
				}
				reply.PersonLine += text
			}
		}
		if text := ledgerNotice(ev, h, recordDirectory, now); text != "" {
			if reply.PersonLine != "" {
				reply.PersonLine += "\n"
			}
			reply.PersonLine += text
		}
	}
	var completeStopPointer func(bool)
	if !late && ev.Kind == contract.Prompt && !failed && known && toModel.Context != adapter.ChannelNone && h.afterOutput != nil {
		if pointer, complete := stopCheckPrompt(ev, h, recordDirectory, now); pointer != "" {
			reply.Context = appendMarked(reply.Context, "stop-check", pointer)
			completeStopPointer = complete
		}
	}
	// Calm errors: one line at a session start names hook errors since the
	// line last ran, and points to mex doctor.
	errorsMark := ""
	if !managedLines && ev.Kind == contract.SessionStart && ev.AgentID == "" && !failed {
		if support, ok := profile.Capabilities().Support(ev.Kind); ok && support.PersonLine {
			if line, mark := errorsNotice(recordDirectory, now); line != "" {
				errorsMark = mark
				if reply.PersonLine != "" {
					reply.PersonLine += "\n"
				}
				reply.PersonLine += line
			}
		}
	}
	// A moved personal rule is hidden again by its new exact path. This stays
	// off the pre-tool hook: that path has to stay inside its small budget,
	// and the check itself only reads files until one of them is actually gone.
	personalNotes := personalExcludeNotice(ev, h)
	personalShown := false
	if managedLines {
		outbox.personalNotices(personalNotes)
	} else if len(personalNotes) > 0 {
		if support, ok := profile.Capabilities().Support(ev.Kind); ok && support.PersonLine {
			personalShown = true
			if reply.PersonLine != "" {
				reply.PersonLine += "\n"
			}
			reply.PersonLine += joinPersonalNotes(personalNotes)
		}
	}
	var out []byte
	var dropped []string
	if managedLines {
		out, dropped = outbox.render(profile, reply)
	} else {
		out, dropped = profile.Render(ev, reply)
	}
	if len(personalNotes) > 0 && personalShown && !slices.Contains(dropped, "person_line") && !slices.Contains(dropped, "all") {
		rememberPersonalExclude(h.mex, ev.ProjectID, personalNotes)
	}
	if completeStopPointer != nil {
		if slices.Contains(dropped, "all") || slices.Contains(dropped, "context") {
			completeStopPointer(false)
		} else {
			h.afterOutput(func() { completeStopPointer(true) })
		}
	}
	if errorsMark != "" && !slices.Contains(dropped, "person_line") && !slices.Contains(dropped, "all") {
		markErrorsShown(recordDirectory, errorsMark)
	}
	if captureOn && h.afterOutput != nil && !failed {
		first := ev.Kind == contract.SessionStart && ev.Source == "startup"
		context := reply.Context
		if slices.Contains(dropped, "context") || slices.Contains(dropped, "all") {
			context = ""
		}
		if first || context != "" {
			h.afterOutput(func() { recordLedgerContext(ev, h, recordDirectory, now, context, first) })
		}
	}
	if measured != nil && !failed && h.afterOutput != nil && !slices.Contains(dropped, "all") {
		if (measured.Kind != "saving" || (reply.ReplaceOutput == leverReply.ReplaceOutput && !slices.Contains(dropped, "replace_output"))) &&
			(measured.Kind != "denial" || (leverDenied && !slices.Contains(dropped, "decision"))) {
			h.afterOutput(func() { recordLeverObservation(ev, h, recordDirectory, now, leverTime, *measured) })
		}
	}
	if noticeID != "" || len(adviceNoticeIDs) > 0 {
		for _, part := range dropped {
			if part == "person_line" {
				noticeID = ""
				adviceNoticeIDs = nil
			}
		}
	}
	if (noticeID != "" || len(adviceNoticeIDs) > 0) && h.afterOutput != nil {
		h.afterOutput(func() {
			if noticeID != "" && markJudgeNotice(ev, h, recordDirectory, noticeID, now) {
				startBackground(h, recordDirectory)
			}
			for _, id := range adviceNoticeIDs {
				markJudgeNotice(ev, h, recordDirectory, id, now)
			}
		})
	}
	// Session setup and free checks precede discovery. Preview receipts wake it
	// separately, after the complete reply has reached stdout.
	// SessionEnd too: rule files waiting for this session can be rebuilt now.
	offerReady := captureOn && requestCompactOffer(ev, h, recordDirectory)
	if captureLifecycle || judgeReady ||
		offerReady || ledgerReady || (ev.Kind == contract.PostCompact && watchingCompaction(recordDirectory)) {
		startBackground(h, recordDirectory)
	}
	return out
}

// recordDirectory is where the local record lives: MEX's folder, or the cache
// folder the location pointer names for a network home. Callers check that MEX
// is installed. Reuse telemetry's validated location when available; otherwise
// the checkout-only lookup skips network detection and reads Node's pointer.
func (h home) recordDirectory() string {
	if h.prepared != nil && h.prepared.Ready {
		return h.prepared.Directory
	}
	return startup.Directory(h.mex, h.usageLocation)
}

// record saves a raw payload for building fixtures. Only runs when the person
// sets MEX_HOOK_RECORD; payloads can hold private session text.
func record(dir, agent, nativeEvent string, payload []byte) {
	folder := filepath.Join(dir, filepath.Base(agent))
	if os.MkdirAll(folder, 0o700) != nil {
		return
	}
	name := fmt.Sprintf("%s-%d.json", filepath.Base(nativeEvent), time.Now().UnixNano())
	_ = os.WriteFile(filepath.Join(folder, name), payload, 0o600)
}

// readPayload reads up to maxPayload bytes, then drains the rest so the agent
// never sees a broken pipe. It gives up after timeout and returns what it has.
func readPayload(r io.Reader, t time.Duration) ([]byte, bool) { return hookinput.ReadPayload(r, t) }

// appendMarked adds a block to the context. Alone it names itself, so it
// never falls back to "[mex unmarked]"; after MEX's own block it is part of it.
func appendMarked(context, id, block string) string {
	if context == "" {
		return contract.MarkAs(id, block)
	}
	return context + "\n\n" + block
}
