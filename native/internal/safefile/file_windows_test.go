package safefile

import (
	"os"
	"path/filepath"
	"testing"
)

func TestSQLiteSidecarInspection(t *testing.T) {
	d := t.TempDir()
	for _, name := range []string{"hooks.db-wal", "hooks.db-shm"} {
		path := filepath.Join(d, name)
		// Simulate the short delete-pending window on the first open. Every
		// subsequent check uses the actual file at the same path.
		afterDelete := func() bool {
			first := true
			return regularFile(path, func(p *uint16) (bool, bool) {
				if first {
					first = false
					return false, true
				}
				return inspectFile(p)
			})
		}
		if !afterDelete() {
			t.Fatal("clean removal rejected", name)
		}
		target := path + ".other"
		if err := os.WriteFile(target, []byte("x"), 0600); err != nil {
			t.Fatal(err)
		}
		if err := os.Link(target, path); err != nil {
			t.Fatal(err)
		}
		if afterDelete() || Regular(path) {
			t.Fatal("replacement hard link accepted", name)
		}
		if err := os.Remove(path); err != nil {
			t.Fatal(err)
		}
		if err := os.Mkdir(path, 0700); err != nil {
			t.Fatal(err)
		}
		if afterDelete() {
			t.Fatal("replacement directory accepted", name)
		}
	}
	for _, name := range []string{"hooks.db", "settings", "hooks.db-wal"} {
		calls := 0
		ok := regularFile(filepath.Join(d, name), func(*uint16) (bool, bool) { calls++; return false, true })
		if ok || calls > 3 || (name != "hooks.db-wal" && calls != 1) {
			t.Fatalf("%s: accepted %v after %d checks", name, ok, calls)
		}
	}
}
