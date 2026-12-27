package hook

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/gitpath"
	"github.com/mex-memory/mex/native/internal/startup"
	"github.com/mex-memory/mex/native/record/place"
)

// pathBlocksNotice is true when git cannot use this checkout because the
// path is past the Windows limit. Tests replace it. A short path does not
// start git.
var pathBlocksNotice = gitpath.Refused

// MEX is on in a checkout once `mex` has registered it and it isn't switched
// off. Checkout lookup does not open SQLite, so Node mirrors each `checkouts`
// row into a small file:
// <record directory>/hook-checkouts/<ShortHash(root)>.json
// (src/record/hook-checkouts.ts writes it).

type hookCheckout = startup.Checkout
type where = startup.Where

const (
	hookCheckoutVersion = startup.CheckoutVersion
	unregistered        = startup.Unregistered
	switchedOn          = startup.SwitchedOn
	switchedOff         = startup.SwitchedOff
)

func findCheckout(d, path string, file bool, now time.Time) (hookCheckout, where) {
	return startup.FindCheckout(d, path, file, now)
}

func existingFolder(path string) string          { return startup.ExistingFolder(path) }
func exists(path string) bool                    { _, err := os.Stat(path); return err == nil }
func eventPath(ev contract.Event) (string, bool) { return startup.EventPath(ev) }

const offNotice = "MEX is off here. Run `mex` to turn it on."

// repoRoot is the folder the notice is keyed on: the nearest folder holding
// .git, else the folder itself.
func repoRoot(folder string) string {
	for current := folder; ; {
		if exists(filepath.Join(current, ".git")) {
			return current
		}
		parent := filepath.Dir(current)
		if parent == current {
			return folder
		}
		current = parent
	}
}

// legacyNotice replaces it in a repo that still has MEX 0.8 files: there,
// bare `mex` only explains the upgrade, so the upgrade is the step to name.
const legacyNotice = "This repo has MEX 0.8 files. Run `mex upgrade` to bring them to 0.9."

// legacyRepo mirrors src/upgrade/marker.ts: 0.8 left a router or context
// folder, and the repo's own config doesn't record a finished upgrade.
func legacyRepo(root string) bool {
	if !exists(filepath.Join(root, ".mex", "ROUTER.md")) && !exists(filepath.Join(root, ".mex", "context")) {
		return false
	}
	path := filepath.Join(root, ".mex", "config.json")
	if info, err := os.Lstat(path); err != nil || !info.Mode().IsRegular() || info.Size() > 1<<20 {
		return true
	}
	data, err := os.ReadFile(path)
	if err != nil {
		return true
	}
	var config struct {
		Upgrade struct {
			From string `json:"from"`
		} `json:"upgrade"`
	}
	return json.Unmarshal([]byte(strings.TrimPrefix(string(data), "\uFEFF")), &config) != nil || config.Upgrade.From != "0.8"
}

// firstOffNotice returns the notice when this is the first time one would
// show for the repo holding cwd, and records that it was shown. Errors mean
// "don't show": a missing notice is better than a repeated one.
func firstOffNotice(recordDirectory, cwd string) string {
	folder := existingFolder(cwd)
	if recordDirectory == "" || folder == "" {
		return ""
	}
	real, err := place.RealPath(folder)
	if err != nil {
		return ""
	}
	dir := filepath.Join(recordDirectory, "hook-notices")
	if os.MkdirAll(dir, 0o700) != nil {
		return ""
	}
	root := repoRoot(real)
	f, err := os.OpenFile(filepath.Join(dir, "off-"+place.ShortHash(root)), os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return ""
	}
	_, _ = f.WriteString(root + "\n")
	_ = f.Close()
	if legacyRepo(root) {
		return legacyNotice
	}
	return offNotice
}
