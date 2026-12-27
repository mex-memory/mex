package record

import (
	"os"
	"path/filepath"
	"testing"
)

func TestPendingAppendChecksTheOpenFile(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "target")
	path := filepath.Join(dir, PendingCountersName)
	if err := os.WriteFile(target, []byte("preserved"), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Link(target, path); err != nil {
		t.Fatal(err)
	}
	if _, ok := appendPending(path, []byte("unexpected")); ok {
		t.Fatal("accepted a linked pending file")
	}
	data, err := os.ReadFile(target)
	if err != nil || string(data) != "preserved" {
		t.Fatalf("changed target %s: %v", data, err)
	}
}
