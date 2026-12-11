package hook

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/record/place"
)

// Claude Code in VS Code gives the hook a lowercase drive letter (c:\…); the
// terminal gives C:\…. Both name one checkout: a session from either, in
// either order, finds MEX on, and its edits are checked at Stop.
func TestDriveLetterCaseNamesOneCheckout(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("drive letters are Windows only")
	}
	for _, order := range [][2]string{{"vscode", "terminal"}, {"terminal", "vscode"}} {
		t.Run(order[0]+"-then-"+order[1], func(t *testing.T) {
			h, env := fakeHome(t, true)
			// The folder as the file system spells it; the record keys it lowercased.
			disk := repo(t, t.TempDir())
			root, err := place.RealPath(disk)
			if err != nil {
				t.Fatal(err)
			}
			register(t, h, root, projectID, "on", "")
			seedStopProof(t, h, root, "claude-code", "seed")
			forms := map[string]string{"vscode": strings.ToLower(disk[:1]) + disk[1:], "terminal": strings.ToUpper(disk[:1]) + disk[1:]}
			for _, host := range order {
				cwd, session := forms[host], "s-"+host
				run := env
				if host == "vscode" {
					run = vscodeEnv(env)
				}
				if line, _ := personHook(t, run, "claude-code", "SessionStart", session, cwd, nil); strings.Contains(line, "Off") {
					t.Fatalf("%s: MEX is off: %q", host, line)
				}
				subagentEdit(t, run, "claude-code", session, cwd, "")
				if _, out := personHook(t, run, "claude-code", "Stop", session, cwd, nil); !strings.Contains(out, "sending you back once") {
					t.Fatalf("%s: the edit was not checked: %s", host, out)
				}
			}
			notices, _ := os.ReadDir(filepath.Join(h.mex, "hook-notices"))
			for _, n := range notices {
				if strings.HasPrefix(n.Name(), "off-") {
					t.Fatalf("an off notice was kept for a spelling of the checkout: %s", n.Name())
				}
			}
		})
	}
}

// Node keys the mirror by the native real path with ASCII letters lowercased
// (checkoutKey in src/record/project.ts). The hook finds that mirror from the
// VS Code spelling and the terminal spelling alike.
func TestFindCheckoutMatchesNodesKeyFromEitherDriveSpelling(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("drive letters are Windows only")
	}
	h, _ := fakeHome(t, true)
	disk := repo(t, t.TempDir())
	real, err := place.RealPath(disk)
	if err != nil {
		t.Fatal(err)
	}
	nodeKey := strings.Map(func(r rune) rune {
		if r >= 'A' && r <= 'Z' {
			return r + ('a' - 'A')
		}
		return r
	}, real)
	body, _ := json.Marshal(hookCheckout{Version: 1, ProjectID: projectID, Root: nodeKey, State: "on"})
	write(t, filepath.Join(h.mex, "hook-checkouts", place.ShortHash(nodeKey)+".json"), string(body))
	for _, cwd := range []string{strings.ToLower(disk[:1]) + disk[1:], strings.ToUpper(disk[:1]) + disk[1:], filepath.Join(disk, "src")} {
		if c, w := findCheckout(h.mex, cwd, false, time.Now()); w != switchedOn || c.Root != nodeKey {
			t.Errorf("%s: %+v %v", cwd, c, w)
		}
	}
}
