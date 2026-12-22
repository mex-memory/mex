//go:build linux || darwin

package record

import (
	"os"
	"os/exec"
	"testing"
)

// SQLite coordinates open descriptors within a process. A second process
// is needed to observe the actual kernel lock after the header probe.
func TestHeaderProbePreservesSQLiteLock(t *testing.T) {
	const key = "MEX_TEST_LOCKED_HEADER"
	if path := os.Getenv(key); path != "" {
		db, err := openDatabaseWithBusyTimeout(path, true, 0)
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		var version int
		err = db.QueryRow("PRAGMA user_version").Scan(&version)
		if os.Getenv("MEX_TEST_AFTER_RELEASE") == "1" {
			if err != nil || version != SchemaVersion {
				t.Fatalf("unlocked version=%d err=%v", version, err)
			}
		} else if !lockedDatabase(err) {
			t.Fatalf("expected exclusive lock to block header read, version=%d err=%v", version, err)
		}
		return
	}

	location := testLocation(t)
	if err := PrepareHooks(location); err != nil {
		t.Fatal(err)
	}
	deleteJournal(t, location)
	release := lockExclusive(t, location)
	probe := func(stage string, afterRelease bool) {
		t.Helper()
		cmd := exec.CommandContext(t.Context(), os.Args[0], "-test.run=^TestHeaderProbePreservesSQLiteLock$")
		cmd.Env = append(os.Environ(), key+"="+location.Hooks)
		if afterRelease {
			cmd.Env = append(cmd.Env, "MEX_TEST_AFTER_RELEASE=1")
		}
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("%s: %v: %s", stage, err, out)
		}
	}
	probe("before probe", false)
	if h, err := openCurrentHooks(t.Context(), location, testBudget, false, 0); !lockedDatabase(err) {
		if h != nil {
			_ = h.Close()
		}
		t.Fatalf("expected busy during locked open: %v", err)
	}
	probe("after probe", false)
	release()
	probe("after release", true)
}
