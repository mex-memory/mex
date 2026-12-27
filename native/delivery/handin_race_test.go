package delivery

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
)

// Two hook processes can handle the same commit at once. Each decides before
// either writes the state file, so the command must be claimed under the lock.
func TestTwoProcessesStopTheSameCommitOnce(t *testing.T) {
	f := newFixture(t)
	f.heldLearned(processSpec(spec{fix: "  fragment()\n"}))
	f.heldLearned(processSpec(spec{id: "mx_review2", oneLine: "Target the next branch before you push."}))
	barrier := t.TempDir()
	const workers = 2
	ctx, cancel := context.WithTimeout(t.Context(), 60*time.Second)
	defer cancel()
	children := make([]*exec.Cmd, workers)
	outputs := make([]*bufio.Reader, workers)
	stderr := make([]bytes.Buffer, workers)
	for i := range children {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestHandInRaceProcess$")
		cmd.Env = append(os.Environ(),
			"MEX_TEST_HANDIN_ROOT="+f.root, "MEX_TEST_HANDIN_HOME="+f.home, "MEX_TEST_HANDIN_DIR="+f.dir,
			"MEX_TEST_HANDIN_NOW="+strconv.FormatInt(f.now.UnixNano(), 10),
			"MEX_TEST_HANDIN_BARRIER="+barrier, "MEX_TEST_HANDIN_ID="+strconv.Itoa(i),
		)
		cmd.Stderr = &stderr[i]
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		outputs[i] = bufio.NewReader(stdout)
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		children[i] = cmd
	}
	// Both have decided and are waiting to claim; only then do they go on.
	deadline := time.Now().Add(45 * time.Second)
	for i := range children {
		for {
			if _, err := os.Stat(filepath.Join(barrier, "decided"+strconv.Itoa(i))); err == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatalf("hand-in process %d never decided\n%s", i, &stderr[i])
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	if err := os.WriteFile(filepath.Join(barrier, "go"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	stops, shown := 0, 0
	for i, cmd := range children {
		out, err := io.ReadAll(outputs[i])
		if err != nil {
			t.Fatal(err)
		}
		if err := cmd.Wait(); err != nil {
			t.Fatalf("hand-in process %d: %v\n%s\n%s", i, err, out, &stderr[i])
		}
		var reply contract.Reply
		if err := json.Unmarshal(bytes.SplitN(out, []byte("\n"), 2)[0], &reply); err != nil {
			t.Fatalf("process %d printed %q: %v", i, out, err)
		}
		if reply.Decision == contract.Deny {
			stops++
		}
		// Whoever stopped it carried both rules; the other must not repeat them.
		if reply.Decision != "" || reply.Context != "" {
			shown++
		}
	}
	if stops != 1 {
		t.Fatalf("the same commit was stopped %d times, want once", stops)
	}
	if shown != 1 {
		t.Fatalf("%d processes showed the rules, want one", shown)
	}
	// The next hand-in in the session is quiet: nothing is due again.
	env := denying(f)
	if again := handInOn(f, env, "git commit -m save", "src/a.ts"); again.Decision != "" || again.Context != "" {
		t.Fatalf("a later hand-in was not quiet: %+v", again)
	}
}

// One of the child processes. It decides, waits for the other, then claims.
func TestHandInRaceProcess(t *testing.T) {
	root := os.Getenv("MEX_TEST_HANDIN_ROOT")
	if root == "" {
		return
	}
	nanos, err := strconv.ParseInt(os.Getenv("MEX_TEST_HANDIN_NOW"), 10, 64)
	if err != nil {
		t.Fatal(err)
	}
	f := &fixture{t: t, root: root, home: os.Getenv("MEX_TEST_HANDIN_HOME"), dir: os.Getenv("MEX_TEST_HANDIN_DIR"),
		project: "project", session: "s1", agent: "claude-code", now: time.Unix(0, nanos), verdicts: map[string]string{}}
	barrier, id := os.Getenv("MEX_TEST_HANDIN_BARRIER"), os.Getenv("MEX_TEST_HANDIN_ID")
	handInDecided = func() {
		if err := os.WriteFile(filepath.Join(barrier, "decided"+id), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		deadline := time.Now().Add(40 * time.Second)
		for {
			if _, err := os.Stat(filepath.Join(barrier, "go")); err == nil {
				return
			}
			if time.Now().After(deadline) {
				t.Fatal("the other hand-in never decided")
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	reply := handInOn(f, denying(f), "git commit -m save", "src/a.ts")
	out, err := json.Marshal(reply)
	if err != nil {
		t.Fatal(err)
	}
	os.Stdout.Write(append(out, '\n'))
}

func TestClaimHandInGivesTheStopToOneProcess(t *testing.T) {
	file := filepath.Join(t.TempDir(), "bump.json")
	other := &bumpState{Epoch: 3, Stopped: map[string]bool{}, Passed: map[string]bool{}, HandIn: map[string]bool{"mx_a": true}, HandInDenied: true}
	if err := other.save(file); err != nil {
		t.Fatal(err)
	}
	// This process decided on a stop for rules a and b, and a context line for c.
	ours := &bumpState{Epoch: 3, Stopped: map[string]bool{}, Passed: map[string]bool{},
		HandIn: map[string]bool{"mx_a": true, "mx_b": true, "mx_c": true}}
	got, err := ours.claimHandIn(file, []string{"mx_c"}, []string{"mx_a", "mx_b"})
	if err != nil {
		t.Fatal(err)
	}
	if len(got.denied) != 0 {
		t.Fatalf("a second stop was claimed: %+v", got)
	}
	if strings.Join(got.context, ",") != "mx_c" {
		t.Fatalf("context claim: %+v", got)
	}
	disk := loadBumpState(file, 3)
	// a was shown by the other process; b lost its stop and stays due; c was delivered.
	if !disk.HandIn["mx_a"] || disk.HandIn["mx_b"] || !disk.HandIn["mx_c"] {
		t.Fatalf("marks after the claim: %+v", disk.HandIn)
	}
	if !disk.HandInDenied {
		t.Fatal("the stop the other process made was forgotten")
	}
}

func TestClaimHandInDoesNotShowARuleTwiceAndKeepsAnUnclaimedStop(t *testing.T) {
	file := filepath.Join(t.TempDir(), "bump.json")
	shownElsewhere := &bumpState{Epoch: 1, Stopped: map[string]bool{}, Passed: map[string]bool{}, HandIn: map[string]bool{"mx_c": true}}
	if err := shownElsewhere.save(file); err != nil {
		t.Fatal(err)
	}
	ours := &bumpState{Epoch: 1, Stopped: map[string]bool{}, Passed: map[string]bool{}, HandIn: map[string]bool{"mx_a": true, "mx_c": true}}
	got, err := ours.claimHandIn(file, []string{"mx_c"}, []string{"mx_a"})
	if err != nil {
		t.Fatal(err)
	}
	if len(got.context) != 0 {
		t.Fatalf("a rule shown by another process was shown again: %+v", got)
	}
	if strings.Join(got.denied, ",") != "mx_a" {
		t.Fatalf("the unclaimed stop was lost: %+v", got)
	}
	disk := loadBumpState(file, 1)
	if !disk.HandInDenied || !disk.HandIn["mx_a"] {
		t.Fatalf("state after a won stop: %+v", disk)
	}
}

func TestClaimHandInRefusesAnOlderEpoch(t *testing.T) {
	file := filepath.Join(t.TempDir(), "bump.json")
	current := &bumpState{Epoch: 5, Stopped: map[string]bool{}, Passed: map[string]bool{}, HandIn: map[string]bool{}}
	if err := current.save(file); err != nil {
		t.Fatal(err)
	}
	stale := &bumpState{Epoch: 4, Stopped: map[string]bool{}, Passed: map[string]bool{}, HandIn: map[string]bool{"mx_a": true}}
	if _, err := stale.claimHandIn(file, nil, []string{"mx_a"}); err == nil {
		t.Fatal("an older epoch claimed a stop")
	}
	if loadBumpState(file, 5).HandIn["mx_a"] {
		t.Fatal("an older epoch wrote into the current file")
	}
}
