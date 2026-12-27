package record

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"testing"
)

const recoveryCallers = 8

func TestRecoveryStress(t *testing.T) {
	rounds := 1
	// The race between an opener and the replacement journal surfaced
	// intermittently on macOS runners. Exercise multiple interleavings.
	if runtime.GOOS == "darwin" {
		rounds = 12
	}
	if value := os.Getenv("MEX_RECOVERY_STRESS_ROUNDS"); value != "" {
		var err error
		rounds, err = strconv.Atoi(value)
		if err != nil || rounds < 1 {
			t.Fatalf("invalid MEX_RECOVERY_STRESS_ROUNDS: %q", value)
		}
	}
	healthy := testLocation(t)
	if err := PrepareHooks(healthy); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(healthy.Hooks)
	if err != nil || len(data) < 512 {
		t.Fatalf("read healthy fixture: %d bytes, %v", len(data), err)
	}
	cases := []struct {
		name string
		data []byte
	}{
		{"short-junk", []byte("junk junk junk junk junk junk junk junk junk junk junk junk junk junk junk")},
		{"long-junk", bytes.Repeat([]byte("junk "), 2000)},
		{"wrong-header", append([]byte("SQLite format 3\x00"), bytes.Repeat([]byte{0xA5}, 4096-16)...)},
		{"truncated", data[:60]},
		{"zero-byte", nil},
	}
	for _, fixture := range cases {
		t.Run(fixture.name, func(t *testing.T) {
			failed := 0
			sidecars := map[string][]byte{}
			if len(fixture.data) < 512 {
				sidecars["-wal"] = []byte("old WAL")
				sidecars["-shm"] = []byte("old shared memory")
				sidecars["-journal"] = []byte("old rollback journal")
			}
			for i := 0; i < rounds; i++ {
				location := testLocation(t)
				if err := os.WriteFile(location.Hooks, fixture.data, 0o600); err != nil {
					t.Fatal(err)
				}
				for suffix, data := range sidecars {
					if err := os.WriteFile(location.Hooks+suffix, data, 0o600); err != nil {
						t.Fatal(err)
					}
				}
				written := raceRecovery(t, location)
				if !checkRecovery(t, location, fixture.data, sidecars, written) {
					failed++
				}
			}
			t.Logf("%d of %d recovery rounds failed (%d racing opens)", failed, rounds, rounds*3*recoveryCallers)
		})
	}
}

func raceRecovery(t *testing.T, location Location) []string {
	t.Helper()
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	children := make([]*exec.Cmd, 2)
	inputs := make([]io.WriteCloser, len(children))
	outputs := make([]*bufio.Reader, len(children))
	stderr := make([]bytes.Buffer, len(children))
	for i := range children {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestRecoveryProcess$")
		cmd.Env = append(os.Environ(), "MEX_TEST_RECOVERY_DB="+location.Hooks, fmt.Sprintf("MEX_TEST_RECOVERY_ID=child%d", i))
		cmd.Stderr = &stderr[i]
		output, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		outputs[i] = bufio.NewReader(output)
		input, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		if err = cmd.Start(); err != nil {
			t.Fatal(err)
		}
		children[i], inputs[i] = cmd, input
	}
	for i := range inputs {
		if ready, err := outputs[i].ReadString('\n'); err != nil || strings.TrimSpace(ready) != "ready" {
			t.Fatalf("recovery process failed to start: %q, %v", ready, err)
		}
	}
	for _, input := range inputs {
		if _, err := input.Write([]byte{1}); err != nil {
			t.Error(err)
		}
		_ = input.Close()
	}
	written := raceRecoveryOpens(t, location, "parent")
	for i, cmd := range children {
		output, err := io.ReadAll(outputs[i])
		if err != nil {
			t.Error(err)
		}
		if err := cmd.Wait(); err != nil {
			t.Errorf("recovery process: %v\n%s\n%s", err, output, &stderr[i])
		}
		for _, line := range strings.Split(string(output), "\n") {
			if id, ok := strings.CutPrefix(strings.TrimSpace(line), "wrote "); ok {
				written = append(written, id)
			}
		}
	}
	return written
}

func TestRecoveryProcess(t *testing.T) {
	path := os.Getenv("MEX_TEST_RECOVERY_DB")
	if path == "" {
		return
	}
	fmt.Println("ready")
	if _, err := io.ReadFull(os.Stdin, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	for _, id := range raceRecoveryOpens(t, Location{Hooks: path}, os.Getenv("MEX_TEST_RECOVERY_ID")) {
		fmt.Println("wrote", id)
	}
}

func raceRecoveryOpens(t *testing.T, location Location, prefix string) []string {
	t.Helper()
	var wg sync.WaitGroup
	start := make(chan struct{})
	results := make(chan string, recoveryCallers)
	for i := 0; i < recoveryCallers; i++ {
		wg.Go(func() {
			<-start
			id := fmt.Sprintf("%s-%d", prefix, i)
			// Include both writer paths: counters keep the WAL open differently.
			hooks, err := openHookDatabase(location, testBudget, i%2 == 0)
			if err == nil {
				err = hooks.PutSession(Session{SessionID: id, Agent: "codex", ProjectID: "p", Checkout: "/fixture", StartedAt: "now", LastSeenAt: "now"})
				if err == nil {
					results <- id
				}
				if err := hooks.Close(); err != nil {
					t.Error(err)
				}
			}
			if err != nil && !Unavailable(err) {
				t.Errorf("caller %s did not fail open: %v", id, err)
			}
		})
	}
	close(start)
	wg.Wait()
	close(results)
	var written []string
	for id := range results {
		written = append(written, id)
	}
	return written
}

func checkRecovery(t *testing.T, location Location, data []byte, sidecars map[string][]byte, written []string) bool {
	t.Helper()
	kept, err := filepath.Glob(location.Hooks + DamagedSuffix + "*")
	if err != nil {
		t.Fatal(err)
	}
	var main []string
	for _, path := range kept {
		if !strings.HasSuffix(path, "-wal") && !strings.HasSuffix(path, "-shm") && !strings.HasSuffix(path, "-journal") {
			main = append(main, path)
		}
	}
	ok := len(main) == 1 && len(kept) == 1+len(sidecars)
	if !ok {
		t.Errorf("want one damaged database and %d sidecars, got %v", len(sidecars), kept)
	} else {
		want := map[string][]byte{main[0]: data}
		for suffix, contents := range sidecars {
			want[main[0]+suffix] = contents
		}
		for path, contents := range want {
			got, err := os.ReadFile(path)
			if err != nil || !bytes.Equal(got, contents) {
				t.Errorf("archive changed before rename: %s: got %d bytes, want %d, error %v", filepath.Base(path), len(got), len(contents), err)
				ok = false
			}
		}
	}
	if len(written) == 0 {
		t.Error("no caller could write to the recovered database")
		ok = false
	}
	hooks, err := openHooks(location, testBudget)
	if err != nil {
		t.Errorf("recovered database is unusable: %v", err)
		return false
	}
	defer hooks.Close()
	for _, id := range written {
		if row, err := hooks.Session(id); err != nil || row == nil {
			t.Errorf("successful write was lost: %s, %v", id, err)
			ok = false
		}
	}
	return ok
}
