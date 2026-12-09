package crossing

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

func TestConcurrentNotesBothSurvive(t *testing.T) {
	root := t.TempDir()
	record := t.TempDir()
	barrier := t.TempDir()
	ids := []string{"mx_a", "mx_b", "mx_c", "mx_d"}
	for _, id := range ids {
		write(t, root, id+".ts", "export {}\n")
	}
	ctx, cancel := context.WithTimeout(t.Context(), 30*time.Second)
	defer cancel()
	children := make([]*exec.Cmd, len(ids))
	inputs := make([]io.WriteCloser, len(ids))
	outputs := make([]*bufio.Reader, len(ids))
	stderr := make([]bytes.Buffer, len(ids))
	for i, id := range ids {
		cmd := exec.CommandContext(ctx, os.Args[0], "-test.run=^TestCrossingNoteProcess$")
		cmd.Env = append(os.Environ(),
			"MEX_TEST_CROSS_RECORD="+record,
			"MEX_TEST_CROSS_CHECKOUT="+root,
			"MEX_TEST_CROSS_ID="+id,
			"MEX_TEST_CROSS_REL="+id+".ts",
			"MEX_TEST_CROSS_BARRIER="+barrier,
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
			t.Fatalf("note process did not start: %q %v\n%s", line, err, &stderr[i])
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
				t.Fatal("a note process did not reach the crossing file")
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
			t.Fatalf("note process: %v\n%s\n%s", err, out, &stderr[i])
		}
	}
	for _, id := range ids {
		write(t, root, id+".ts", "import m from 'moment'\nexport {}\n")
	}
	set := Open(record, root)
	for _, id := range ids {
		if !set.Keeps(id) {
			t.Fatalf("a concurrent note was lost: %s", id)
		}
	}
	data, err := os.ReadFile(pathFor(record, canonical(root)))
	if err != nil {
		t.Fatal(err)
	}
	for _, id := range ids {
		if !strings.Contains(string(data), id) {
			t.Fatalf("crossing file lost %s: %s", id, data)
		}
	}
}

func TestCrossingNoteProcess(t *testing.T) {
	recordDir := os.Getenv("MEX_TEST_CROSS_RECORD")
	if recordDir == "" {
		return
	}
	checkout := os.Getenv("MEX_TEST_CROSS_CHECKOUT")
	id := os.Getenv("MEX_TEST_CROSS_ID")
	rel := os.Getenv("MEX_TEST_CROSS_REL")
	barrier := os.Getenv("MEX_TEST_CROSS_BARRIER")
	fmt.Println("ready")
	if _, err := io.ReadFull(os.Stdin, make([]byte, 1)); err != nil {
		t.Fatal(err)
	}
	noteOverlap = func() {
		if err := os.WriteFile(filepath.Join(barrier, id), []byte("x"), 0o600); err != nil {
			t.Error(err)
		}
		deadline := time.Now().Add(20 * time.Second)
		for {
			if _, err := os.Stat(filepath.Join(barrier, "go")); err == nil {
				return
			}
			if time.Now().After(deadline) {
				t.Fatal("the other notes never arrived")
			}
			time.Sleep(5 * time.Millisecond)
		}
	}
	if err := Note(recordDir, checkout, id, rel); err != nil {
		t.Fatal(err)
	}
	fmt.Println("wrote", id)
}
