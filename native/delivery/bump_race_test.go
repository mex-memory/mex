package delivery

import (
	"bufio"
	"bytes"
	"context"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

func TestBumpSaveKeepsBothNotes(t *testing.T) {
	file := filepath.Join(t.TempDir(), "bump.json")
	first := &bumpState{Epoch: 1, Stopped: map[string]bool{}, Passed: map[string]bool{}}
	second := &bumpState{Epoch: 1, Stopped: map[string]bool{}, Passed: map[string]bool{}}
	first.Stopped["mx_a"] = true
	first.Passed["mx_a"] = true
	first.Crossed = []crossedNote{{ID: "mx_a", Line: "Dates stay on date-fns.", Rel: "a.ts"}}
	second.Stopped["mx_b"] = true
	second.Passed["mx_b"] = true
	second.Crossed = []crossedNote{{ID: "mx_b", Line: "Imports stay local.", Rel: "b.ts"}}
	if err := first.save(file); err != nil {
		t.Fatal(err)
	}
	if err := second.save(file); err != nil {
		t.Fatal(err)
	}
	got := loadBumpState(file, 1)
	if !got.Stopped["mx_a"] || !got.Passed["mx_a"] || !got.Stopped["mx_b"] || !got.Passed["mx_b"] {
		t.Fatalf("a speed-bump note was dropped: %+v", got)
	}
	var lines []string
	for _, note := range got.Crossed {
		lines = append(lines, note.ID)
	}
	if strings.Join(lines, ",") != "mx_a,mx_b" {
		t.Fatalf("crossed notes: %v", got.Crossed)
	}
}

func TestOlderEpochDoesNotReplaceTheNewerOne(t *testing.T) {
	file := filepath.Join(t.TempDir(), "bump.json")
	current := &bumpState{Epoch: 2, Stopped: map[string]bool{"mx_new": true}, Passed: map[string]bool{}}
	if err := current.save(file); err != nil {
		t.Fatal(err)
	}
	stale := &bumpState{Epoch: 1, Stopped: map[string]bool{"mx_old": true}, Passed: map[string]bool{}}
	if err := stale.save(file); err == nil {
		t.Fatal("an older epoch must not overwrite the current speed-bump file")
	}
	got := loadBumpState(file, 2)
	if !got.Stopped["mx_new"] || got.Stopped["mx_old"] {
		t.Fatalf("epoch file: %+v", got)
	}
}

func TestConcurrentBumpNotesBothSurvive(t *testing.T) {
	file := filepath.Join(t.TempDir(), "bump.json")
	barrier := t.TempDir()
	ids := []string{"mx_a", "mx_b", "mx_c", "mx_d"}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	children := make([]*exec.Cmd, len(ids))
	inputs := make([]io.WriteCloser, len(ids))
	outputs := make([]*bufio.Reader, len(ids))
	stderr := make([]bytes.Buffer, len(ids))
	for i, id := range ids {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestBumpNoteProcess$")
		cmd.Env = append(os.Environ(),
			"MEX_TEST_BUMP_FILE="+file,
			"MEX_TEST_BUMP_ID="+id,
			"MEX_TEST_BUMP_BARRIER="+barrier,
		)
		cmd.Stderr = &stderr[i]
		stdout, err := cmd.StdoutPipe()
		if err != nil {
			t.Fatal(err)
		}
		outputs[i] = bufio.NewReader(stdout)
		stdin, err := cmd.StdinPipe()
		if err != nil {
			t.Fatal(err)
		}
		inputs[i] = stdin
		if err := cmd.Start(); err != nil {
			t.Fatal(err)
		}
		children[i] = cmd
	}
	for i := range outputs {
		line, err := outputs[i].ReadString('\n')
		if err != nil || strings.TrimSpace(line) != "ready" {
			t.Fatalf("bump process did not start: %q %v\n%s", line, err, &stderr[i])
		}
	}
	for _, input := range inputs {
		if _, err := input.Write([]byte{1}); err != nil {
			t.Fatal(err)
		}
		_ = input.Close()
	}
	deadline := time.Now().Add(15 * time.Second)
	for _, id := range ids {
		for {
			if _, err := os.Stat(filepath.Join(barrier, id)); err == nil {
				break
			}
			if time.Now().After(deadline) {
				t.Fatal("a bump process did not load the file")
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	if err := os.WriteFile(filepath.Join(barrier, "go"), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	for i, cmd := range children {
		out, err := io.ReadAll(outputs[i])
		if err != nil {
			t.Error(err)
		}
		if err := cmd.Wait(); err != nil {
			t.Fatalf("bump process: %v\n%s\n%s", err, out, &stderr[i])
		}
	}
	got := loadBumpState(file, 1)
	for _, id := range ids {
		if !got.Stopped[id] || !got.Passed[id] {
			t.Fatalf("a concurrent speed-bump note was lost: %s in %+v", id, got)
		}
		found := false
		for _, note := range got.Crossed {
			if note.ID == id && note.Rel == id+".ts" {
				found = true
			}
		}
		if !found {
			t.Fatalf("crossed note %s missing: %+v", id, got.Crossed)
		}
	}
}

func TestBumpNoteProcess(t *testing.T) {
	file := os.Getenv("MEX_TEST_BUMP_FILE")
	if file == "" {
		return
	}
	id := os.Getenv("MEX_TEST_BUMP_ID")
	barrier := os.Getenv("MEX_TEST_BUMP_BARRIER")
	fmt.Println("ready")
	if _, err := io.ReadFull(os.Stdin, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	state := loadBumpState(file, 1)
	if err := os.WriteFile(filepath.Join(barrier, id), []byte("x"), 0o600); err != nil {
		t.Fatal(err)
	}
	deadline := time.Now().Add(20 * time.Second)
	for {
		if _, err := os.Stat(filepath.Join(barrier, "go")); err == nil {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("the other notes never arrived")
		}
		time.Sleep(5 * time.Millisecond)
	}
	state.Stopped[id] = true
	state.Passed[id] = true
	state.Crossed = append(state.Crossed, crossedNote{ID: id, Line: "Keep the note.", Rel: id + ".ts"})
	if err := state.save(file); err != nil {
		t.Fatal(err)
	}
	fmt.Println("wrote", id)
}
