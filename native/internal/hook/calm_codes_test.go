package hook

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/delivery"
	"github.com/mex-memory/mex/native/internal/adapter"
	localrecord "github.com/mex-memory/mex/native/record"
	"github.com/mex-memory/mex/native/record/place"
)

func TestErrorLineCountsTotalsPastTheKeptList(t *testing.T) {
	dir := t.TempDir()
	now := time.Now()
	for range hookErrorsKept + 5 {
		noteHookError(dir, "claude-code", "Stop", errDelivery, "could not save", now)
	}
	line, mark := errorsNotice(dir, now)
	if !strings.Contains(line, "25 hook errors") || strings.Contains(line, "20 hook") {
		t.Fatalf("line counted the kept list: %q", line)
	}
	if len(line) >= 120 || strings.Count(line, " · ") != 2 {
		t.Fatalf("line shape: %q", line)
	}
	e := loadHookErrors(hookErrorsPath(dir))
	if e.Codes[codeDelivery] != 25 || e.Recent[len(e.Recent)-1].Code != codeDelivery || len(e.Recent) != hookErrorsKept {
		t.Fatalf("codes %+v kept %d", e.Codes, len(e.Recent))
	}
	markErrorsShown(dir, mark)
	if again, _ := errorsNotice(dir, now); again != "" {
		t.Fatalf("shown line repeated: %q", again)
	}
	noteHookError(dir, "codex", "Stop", errParse, "invalid input", now)
	line, _ = errorsNotice(dir, now)
	if !strings.Contains(line, "1 hook error") {
		t.Fatalf("new error: %q", line)
	}
}

func TestOldErrorFileWithoutCodesStillCounts(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 11, 20, 12, 0, 0, 0, time.Local)
	recent := make([]hookError, hookErrorsKept)
	for i := range recent {
		recent[i] = hookError{At: now.Format(time.RFC3339Nano), Agent: "claude-code", Event: "Stop", Kind: errDelivery, Detail: "old"}
	}
	body, _ := json.Marshal(hookErrors{Version: 1, Counts: map[string]int{errDelivery: 50}, First: now.Format(time.RFC3339Nano), Recent: recent})
	if err := os.WriteFile(hookErrorsPath(dir), body, 0o600); err != nil {
		t.Fatal(err)
	}
	line, _ := errorsNotice(dir, now.Add(48*time.Hour))
	if !strings.Contains(line, "50 hook errors") {
		t.Fatalf("old file: %q", line)
	}
	if strings.Contains(string(body), `"code"`) {
		t.Fatal("fixture grew a code")
	}
}

func TestBusyLineNamesAPatternAndStaysQuietForABlip(t *testing.T) {
	dir := t.TempDir()
	now := time.Date(2026, 12, 9, 15, 0, 0, 0, time.Local)
	for range 2 {
		noteHookError(dir, "claude-code", "Stop", errBusy, "context deadline exceeded", now)
	}
	if line, _ := busyNotice(dir, now); line != "" {
		t.Fatalf("a blip was announced: %q", line)
	}
	noteHookError(dir, "codex", "Stop", errBusy, "context deadline exceeded", now)
	line, mark := busyNotice(dir, now)
	const want = "MEX · 3 hook calls ran out of time today; your agent kept working · run mex doctor in a terminal"
	if line != want {
		t.Fatalf("line %q", line)
	}
	markErrorsShown(dir, mark)
	if again, _ := busyNotice(dir, now); again != "" {
		t.Fatalf("busy line repeated: %q", again)
	}
	noteHookError(dir, "claude-code", "Stop", errBusy, "database is locked", now)
	if line, _ := busyNotice(dir, now); line != "" {
		t.Fatalf("one more is still a blip: %q", line)
	}
}

func TestBusyLineStaysShortForALargeCount(t *testing.T) {
	dir := t.TempDir()
	first := time.Date(2026, 11, 20, 12, 0, 0, 0, time.Local)
	now := time.Date(2026, 12, 9, 12, 0, 0, 0, time.Local)
	for range 100 {
		noteHookErrorCode(dir, "claude-code", "Stop", errBusy, codeLocked, "database is locked", first)
	}
	line, _ := busyNotice(dir, now)
	if len(line) >= 120 || !strings.Contains(line, "100 hook calls") || !strings.Contains(line, "since 20 Nov") || strings.Count(line, " · ") != 2 {
		t.Fatalf("locked line %d %q", len(line), line)
	}
	for range 100 {
		noteHookErrorCode(dir, "codex", "PreToolUse", errBusy, codeKilled, "stopped", first)
	}
	// The locked batch is still unshown, so the codes are mixed.
	line, mark := busyNotice(dir, now)
	if len(line) >= 120 || !strings.Contains(line, "were skipped") {
		t.Fatalf("mixed line %d %q", len(line), line)
	}
	markErrorsShown(dir, mark)
	for range 100 {
		noteHookErrorCode(dir, "claude-code", "Stop", errBusy, codeKilled, "stopped", first)
	}
	line, _ = busyNotice(dir, now)
	if len(line) >= 120 || !strings.Contains(line, "were stopped early") || !strings.Contains(line, "since 20 Nov") {
		t.Fatalf("killed line %d %q", len(line), line)
	}
}

func TestTwoProcessesRecordBothHookErrors(t *testing.T) {
	if os.Getenv("MEX_HOOK_ERROR_CHILD") == "1" {
		dir := os.Getenv("MEX_HOOK_ERROR_DIR")
		if err := os.WriteFile(filepath.Join(dir, "ready"), []byte("1"), 0o600); err != nil {
			os.Exit(2)
		}
		deadline := time.Now().Add(5 * time.Second)
		for {
			if _, err := os.Stat(filepath.Join(dir, "go")); err == nil {
				break
			}
			if time.Now().After(deadline) {
				os.Exit(2)
			}
			time.Sleep(5 * time.Millisecond)
		}
		noteHookError(dir, "codex", "Stop", errDelivery, "child", time.Now())
		if err := os.WriteFile(filepath.Join(dir, "child-done"), []byte("ok"), 0o600); err != nil {
			os.Exit(3)
		}
		os.Exit(0)
	}
	dir := t.TempDir()
	cmd := exec.Command(os.Args[0], "-test.run=^TestTwoProcessesRecordBothHookErrors$", "-test.count=1")
	cmd.Env = append(os.Environ(), "MEX_HOOK_ERROR_CHILD=1", "MEX_HOOK_ERROR_DIR="+dir)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	readyDeadline := time.Now().Add(5 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(dir, "ready")); err == nil {
			break
		}
		if time.Now().After(readyDeadline) {
			_ = cmd.Process.Kill()
			t.Fatal("child never started")
		}
		time.Sleep(5 * time.Millisecond)
	}
	waited := false
	defer func() {
		if !waited {
			_ = cmd.Wait()
		}
	}()
	release := make(chan struct{})
	hookErrorLoaded = func() {
		_ = os.WriteFile(filepath.Join(dir, "held"), []byte("1"), 0o600)
		<-release
	}
	t.Cleanup(func() { hookErrorLoaded = nil })
	var wg sync.WaitGroup
	wg.Add(1)
	go func() {
		defer wg.Done()
		noteHookError(dir, "claude-code", "Stop", errDelivery, "parent", time.Now())
	}()
	deadline := time.Now().Add(2 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(dir, "held")); err == nil {
			break
		}
		if time.Now().After(deadline) {
			close(release)
			wg.Wait()
			t.Fatal("the parent never held the lock")
		}
		time.Sleep(5 * time.Millisecond)
	}
	if err := os.WriteFile(filepath.Join(dir, "go"), []byte("1"), 0o600); err != nil {
		t.Fatal(err)
	}
	time.Sleep(80 * time.Millisecond)
	if _, err := os.Stat(filepath.Join(dir, "child-done")); err == nil {
		close(release)
		t.Fatal("the other process wrote while this one held the lock")
	}
	close(release)
	wg.Wait()
	waited = true
	if err := cmd.Wait(); err != nil {
		t.Fatal(err)
	}
	e := loadHookErrors(hookErrorsPath(dir))
	if e.Counts[errDelivery] != 2 || e.Codes[codeDelivery] != 2 {
		t.Fatalf("lost an error: %+v", e.Counts)
	}
}

func TestBusyLineWaitsForTheFirstShownMoment(t *testing.T) {
	cases := []struct {
		agent, entrypoint string
		atStart           bool
	}{
		{"claude-code", "cli", true},
		{"claude-code", "claude-desktop", false},
		{"claude-code", "claude-vscode", false},
		{"codex", "", false},
	}
	const want = "MEX · 3 hook calls ran out of time today; your agent kept working · run mex doctor in a terminal"
	for _, c := range cases {
		t.Run(c.agent+"-"+c.entrypoint, func(t *testing.T) {
			h, env := fakeHome(t, true)
			env = withEnv(env, map[string]string{"CLAUDE_CODE_ENTRYPOINT": c.entrypoint})
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			now := time.Now()
			for range 3 {
				noteHookError(h.mex, c.agent, "Stop", errBusy, "context deadline exceeded", now)
			}
			busyShown := func() int {
				e := loadHookErrors(hookErrorsPath(h.mex))
				if e.BusyShown == nil {
					return 0
				}
				return e.BusyShown[codeDeadline]
			}
			line, out := personHook(t, env, c.agent, "SessionStart", "s", root, nil)
			if c.atStart != (line == want) || strings.Contains(out, "context deadline exceeded") {
				t.Fatalf("session start: %s", out)
			}
			if c.atStart != (busyShown() == 3) {
				t.Fatalf("marked at session start: shown=%d want shown=%v", busyShown(), c.atStart)
			}
			line, out = personHook(t, env, c.agent, "UserPromptSubmit", "s", root, map[string]any{"prompt": "private prompt"})
			if c.atStart == (line == want) || busyShown() != 3 || strings.Contains(out, "private prompt") || strings.Contains(out, "context deadline exceeded") {
				t.Fatalf("first prompt: %s shown=%d", out, busyShown())
			}
			if strings.Contains(out, "ran out of time") && !strings.Contains(out, `"systemMessage":"`+want) {
				t.Fatalf("line outside the person channel: %s", out)
			}
			_, lines, err := localrecord.ReadSessionActivity(filepath.Join(h.mex, "hooks.db"), c.agent, "s", root)
			moment := "prompt"
			if c.atStart {
				moment = "session_start"
			}
			if err != nil || len(lines) != 1 || lines[0].Kind != "busy" || lines[0].Moment != moment {
				t.Fatalf("lines=%+v err=%v", lines, err)
			}
			if line, _ := personHook(t, env, c.agent, "Stop", "s", root, nil); line != "" {
				t.Fatalf("repeated at stop: %q", line)
			}
		})
	}
}

func TestFeatureFailuresAreRecordedAndTheAgentContinues(t *testing.T) {
	cases := []struct {
		agent, event, feature string
		extra                 map[string]any
	}{
		{"claude-code", "PreToolUse", "speed-bump", map[string]any{"tool_name": "Edit", "tool_input": map[string]any{"file_path": "a.ts"}}},
		{"codex", "PreToolUse", "speed-bump", map[string]any{"tool_name": "Bash", "tool_input": map[string]any{"command": "npm test"}}},
		{"claude-code", "Stop", "stop-check", nil},
		{"codex", "Stop", "stop-check", nil},
		{"claude-code", "UserPromptSubmit", "lever", map[string]any{"prompt": "hello"}},
		{"codex", "UserPromptSubmit", "lever", map[string]any{"prompt": "hello"}},
		{"claude-code", "SessionStart", "notice", nil},
		{"codex", "SessionStart", "notice", nil},
	}
	for _, c := range cases {
		t.Run(c.agent+"/"+c.feature, func(t *testing.T) {
			h, env := fakeHome(t, true)
			env = withEnv(env, map[string]string{"CLAUDE_CODE_ENTRYPOINT": "cli", "MEX_LEVERS": "on"})
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			broken := errors.New("feature broke")
			delivery.FeatureFault = func(feature string) error {
				if feature == c.feature {
					return broken
				}
				return nil
			}
			featureFault = func(feature string) error {
				if feature == c.feature {
					return broken
				}
				return nil
			}
			t.Cleanup(func() {
				delivery.FeatureFault = nil
				featureFault = nil
			})
			code, out := run(t, []string{c.agent, c.event}, bytes.NewReader(personPayload(t, c.event, "s", root, c.extra)), env)
			if code != 0 || json.Valid([]byte(out)) != true || strings.Contains(out, "feature broke") {
				t.Fatalf("reply %d %s", code, out)
			}
			e := loadHookErrors(hookErrorsPath(h.mex))
			if e.Codes[c.feature] != 1 || e.Counts[errDelivery] != 1 {
				t.Fatalf("recorded %+v %+v", e.Codes, e.Counts)
			}
			if !strings.Contains(e.Recent[0].Detail, "feature broke") {
				t.Fatalf("detail %+v", e.Recent[0])
			}
		})
	}
}

func TestHookGivesUpBeforeTheInstalledTimeout(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		profile, ok := adapter.Lookup(agent)
		if !ok {
			t.Fatal(agent)
		}
		for _, kind := range profile.Capabilities().Kinds {
			got := hostTimeout(agent, kind.NativeEvent)
			want := time.Duration(kind.TimeoutSeconds) * time.Second
			if got != want {
				t.Errorf("%s %s installed %s, hook expects %s", agent, kind.NativeEvent, want, got)
			}
			if hookGiveUp(agent, kind.NativeEvent)+giveUpMarginFor(agent) != got {
				t.Errorf("%s %s give-up %s is not %s before the host", agent, kind.NativeEvent, hookGiveUp(agent, kind.NativeEvent), giveUpMarginFor(agent))
			}
			if hookGiveUp(agent, kind.NativeEvent)+localrecord.WriterOperationTimeout >= got {
				t.Errorf("%s %s leaves no room to finish one record write", agent, kind.NativeEvent)
			}
		}
	}
}

func TestHookGivesUpAndRecordsBusyBeforeTheHostKillsIt(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			env = withEnv(env, map[string]string{"CLAUDE_CODE_ENTRYPOINT": "cli"})
			root, err := place.RealPath(repo(t, t.TempDir()))
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			testHookGiveUp = func(string, string) time.Duration { return -time.Millisecond }
			t.Cleanup(func() { testHookGiveUp = nil })
			code, out := run(t, []string{agent, "SessionStart"}, bytes.NewReader(personPayload(t, "SessionStart", "s", root, nil)), env)
			if code != 0 || !json.Valid([]byte(out)) || strings.Contains(out, "gave up") {
				t.Fatalf("reply %d %s", code, out)
			}
			e := loadHookErrors(hookErrorsPath(h.mex))
			if e.Codes[codeDeadline] != 1 || e.Counts[errBusy] != 1 || e.Counts[errDelivery] != 0 {
				t.Fatalf("recorded %+v %+v", e.Codes, e.Counts)
			}
		})
	}
}

func TestFastHookLeavesNoRunMark(t *testing.T) {
	dir := t.TempDir()
	slowMarkAfter = time.Hour
	t.Cleanup(func() { slowMarkAfter = slowHookMarkAfter })
	directory := func() string { return dir }
	g := armRunGuard("claude-code", "SessionStart", time.Now(), io.Discard, nil, directory, nil)
	time.Sleep(30 * time.Millisecond)
	if entries, _ := os.ReadDir(filepath.Join(dir, "hook-runs")); len(entries) != 0 {
		t.Fatalf("a fast hook wrote %+v", entries)
	}
	g.finish()
	if other := armRunGuard("cursor", "SessionStart", time.Now(), io.Discard, nil, directory, nil); other != nil {
		t.Fatal("a non Claude or Codex hook got a guard")
	}
	if _, err := os.Stat(filepath.Join(dir, "hook-runs")); !os.IsNotExist(err) {
		t.Fatal("a non Claude or Codex hook left a mark")
	}
}

func TestKilledHookIsNoticedAtTheNextSessionStart(t *testing.T) {
	h, env := fakeHome(t, true)
	env = withEnv(env, map[string]string{"CLAUDE_CODE_ENTRYPOINT": "cli"})
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	runs := filepath.Join(h.mex, "hook-runs")
	if err := os.MkdirAll(runs, 0o700); err != nil {
		t.Fatal(err)
	}
	stale := time.Now().Add(-11 * time.Second).UTC().Format(time.RFC3339Nano)
	fresh := time.Now().Add(-2 * time.Second).UTC().Format(time.RFC3339Nano)
	if err := os.WriteFile(filepath.Join(runs, "111"), []byte("claude-code\tSessionStart\t"+stale+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(runs, "222"), []byte("codex\tUserPromptSubmit\t"+fresh+"\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	code, out := run(t, []string{"claude-code", "SessionStart"}, bytes.NewReader(personPayload(t, "SessionStart", "s", root, nil)), env)
	if code != 0 || !json.Valid([]byte(out)) || strings.Contains(out, "stopped the hook") {
		t.Fatalf("reply %d %s", code, out)
	}
	e := loadHookErrors(hookErrorsPath(h.mex))
	if e.Codes[codeKilled] != 1 {
		t.Fatalf("killed %+v", e.Codes)
	}
	if _, err := os.Stat(filepath.Join(runs, "111")); !os.IsNotExist(err) {
		t.Fatal("stale mark left in place")
	}
	if _, err := os.Stat(filepath.Join(runs, "222")); err != nil {
		t.Fatal("fresh mark was treated as a kill")
	}
}

func TestFinishedHookRemovesItsRunMark(t *testing.T) {
	h, env := fakeHome(t, true)
	env = withEnv(env, map[string]string{"CLAUDE_CODE_ENTRYPOINT": "cli"})
	root, err := place.RealPath(repo(t, t.TempDir()))
	if err != nil {
		t.Fatal(err)
	}
	register(t, h, root, projectID, "on", "")
	slowMarkAfter = 0
	t.Cleanup(func() { slowMarkAfter = slowHookMarkAfter })
	code, out := run(t, []string{"claude-code", "SessionStart"}, bytes.NewReader(personPayload(t, "SessionStart", "s", root, nil)), env)
	if code != 0 || !json.Valid([]byte(out)) {
		t.Fatalf("reply %d %s", code, out)
	}
	pid := filepath.Join(h.mex, "hook-runs", strconv.Itoa(os.Getpid()))
	if _, err := os.Stat(pid); !os.IsNotExist(err) {
		t.Fatalf("finished hook left %s", pid)
	}
}
