// Package startup reads hook inputs without importing the database or delivery engine.
// Its Windows caller can start that work while the engine initializes.
package startup

import (
	"encoding/json"
	"errors"
	"io"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"syscall"
	"time"
	"unicode/utf8"

	"github.com/mex-memory/mex/native/internal/adapter"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record/place"
)

var errNoDetection = errors.New("network detection is skipped on the hook path")

// Snapshot belongs to one hook invocation. Ready means the original host,
// event and checkout were resolved. Consent additionally includes the pause
// and project capture checks. Neither flag permits skipping delivery.
type Snapshot struct {
	Body                     []byte
	OK                       bool
	HasControls              bool
	Ready                    bool
	Parsed                   contract.Event
	Global                   Controls
	Directory                string
	Checkout                 Checkout
	Usage                    place.Location
	Track                    bool
	Consent, Paused, Capture bool
}

// Home maps the same host environment as the installed launcher.
func Home(get func(string) string) string {
	if base := strings.TrimSpace(get("MEX_HOME")); base != "" {
		return filepath.Join(base, ".mex")
	}
	user := get("HOME")
	if p := get("USERPROFILE"); p != "" && (runtime.GOOS == "windows" || user == "") {
		user = p
	}
	if user != "" {
		return filepath.Join(user, ".mex")
	}
	return ""
}

// Prepare consumes a completed request. It never creates a file, appends a count,
// records a heartbeat, invokes delivery, or sends a reply.
// Refuse to cache any event for a different host or without valid controls.
func Prepare(body []byte, valid bool, agent, event string, get func(string) string) (p Snapshot) {
	return PrepareFor(body, valid, agent, event, get, nil)
}

// PrepareFor applies the same read-only preflight as Prepare. A callback
// can release engine initialization once the adapter has parsed the event,
// while control loading completes. Only a ready snapshot can be reused.
func PrepareFor(body []byte, valid bool, agent, event string, get func(string) string, parsed func(contract.Event)) (p Snapshot) {
	defer func() {
		if recover() != nil {
			p.Ready = false
			p.Consent = false
		}
	}()
	p.Body, p.OK = body, valid
	if !p.OK {
		return
	}
	if real := adapter.Detect(p.Body); real != "" && real != agent {
		return
	}
	profile, ok := adapter.Lookup(agent)
	if !ok {
		return
	}
	mex := Home(get)
	if mex == "" {
		return
	}
	var ev contract.Event
	var err error
	if parsed == nil {
		p.Global = LoadControls(mex)
	} else {
		// Host and profile were checked. Overlap the stateless tool parse with
		// the control read. Complex events can continue initializing the engine.
		controls := make(chan Controls, 1)
		go func() {
			var v Controls
			defer func() {
				if recover() != nil {
					v = Controls{Version: 1, Off: true}
				}
				controls <- v
			}()
			v = LoadControls(mex)
		}()
		ev, err = profile.Parse(event, p.Body)
		parsed(ev)
		p.Global = <-controls
	}

	p.HasControls = true
	if p.Global.Off {
		return
	}
	if parsed == nil {
		ev, err = profile.Parse(event, p.Body)
	}
	if err != nil || ev.Kind != contract.PreTool {
		return
	}
	st, statErr := os.Lstat(mex)
	ordinary := statErr == nil && st.IsDir() && st.Mode()&os.ModeSymlink == 0
	if !ordinary {
		if st, err = os.Stat(mex); err != nil || !st.IsDir() {
			return
		}
	}
	// Directory and usage normally consult the same location publication.
	// Read it once. Its exact local spelling suffices for the read-only
	// checkout search. Counting additionally requires policy approval and a real
	// path check. No database or pending file is touched by either check.
	recording := get("MEX_HOOK_RECORD") != ""
	if parsed == nil || !ordinary || recording || ev.Tool == nil || ev.Tool.Name != contract.ToolRead || !p.localCheckout(mex, agent, ev, get) {
		p.Usage, p.Track = usageLocation(mex, get, ordinary)
		p.Directory = Directory(mex, func() (place.Location, bool) { return p.Usage, p.Track })
		p.inspectCheckout(p.Directory, agent, ev, recording)
	}
	p.Parsed, p.Ready = ev, true
	return
}

// localCheckout overlaps two independent, read-only operations on a
// published local directory. An alias, an invalid publication or a failed
// canonical lookup must take the shared full resolver instead.
func (p *Snapshot) localCheckout(mex, agent string, ev contract.Event, get func(string) string) bool {
	local, err := localPointer(mex)
	if os.IsNotExist(err) {
		p.Directory = mex
		p.inspectCheckout(mex, agent, ev, false)
		return true
	}
	if local == "" {
		return false
	}
	type decision struct {
		usage          place.Location
		enabled, valid bool
	}
	resolved := make(chan decision, 1)
	go func() {
		var d decision
		defer func() {
			if recover() != nil {
				d = decision{}
			}
			resolved <- d
		}()
		d.enabled = usagePermitted(mex, get, true, true)
		if d.enabled {
			d.usage = place.CheckLocalPublication(local)
		}
		d.valid = !d.enabled || d.usage.Directory == local
	}()

	p.inspectCheckout(local, agent, ev, false)
	d := <-resolved
	if !d.valid {
		return false
	}
	p.Usage, p.Track, p.Directory = d.usage, d.enabled, local
	if !d.enabled && local != mex {
		// Match Directory when counting is disabled, even on a
		// case-sensitive Windows volume.
		p.Directory = mex
		p.inspectCheckout(mex, agent, ev, false)
	}
	return true
}

func (p *Snapshot) inspectCheckout(directory, agent string, ev contract.Event, recording bool) {
	p.Consent, p.Capture, p.Paused = false, false, false
	path, file := EventPath(ev)
	p.Checkout, _ = FindCheckout(directory, path, file, time.Now())
	if p.Checkout.State == "on" && !recording {
		p.Paused = SessionPaused(directory, agent, ev.SessionID)
		if !p.Paused {
			p.Capture = CaptureEnabled(directory, p.Checkout.ProjectID, p.Global)
		}
		p.Consent = true
	}
}

type Controls struct {
	Version       int    `json:"version"`
	Off           bool   `json:"off"`
	Capture       bool   `json:"capture"`
	LedgerHoldout string `json:"ledger_holdout,omitempty"`
	Levers        string `json:"levers,omitempty"`
}

// Control files are bounded and never followed through a replaced/link leaf.
// Missing files retain the pre-controls defaults; unreadable files turn MEX off.
func ReadControl(file string, value any) error {
	data, err := readControlBytes(file)
	if err != nil {
		return err
	}
	return json.Unmarshal(data, value)
}

func readControlBytes(file string) ([]byte, error) {
	f, err := openControl(file)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	data, err := io.ReadAll(io.LimitReader(f, 4097))
	if err != nil {
		return nil, err
	}
	if len(data) > 4096 {
		return nil, errors.New("control file too large")
	}
	return data, nil
}

func LoadControls(mex string) Controls {
	defaults := Controls{Version: 1, Capture: true}
	if mex == "" {
		return defaults
	}
	var value struct {
		Version       int    `json:"version"`
		Off           *bool  `json:"off"`
		Capture       *bool  `json:"capture"`
		LedgerHoldout string `json:"ledger_holdout"`
		Levers        string `json:"levers"`
	}
	err := ReadControl(filepath.Join(mex, "controls.json"), &value)
	if errors.Is(err, os.ErrNotExist) {
		return defaults
	}
	if err != nil || value.Version != 1 || value.Off == nil || value.Capture == nil {
		return Controls{Version: 1, Off: true}
	}
	return Controls{Version: 1, Off: *value.Off, Capture: *value.Capture, LedgerHoldout: value.LedgerHoldout, Levers: value.Levers}
}

func CaptureEnabled(recordDirectory, projectID string, global Controls) bool {
	if global.Off || !global.Capture {
		return false
	}
	if projectID == "" {
		return true
	}
	if len(projectID) != 26 || (projectID[:2] != "g-" && projectID[:2] != "f-") {
		return false
	}
	for _, c := range projectID[2:] {
		if !(c >= '0' && c <= '9' || c >= 'a' && c <= 'f') {
			return false
		}
	}
	var value struct {
		Version int   `json:"version"`
		Enabled *bool `json:"enabled"`
	}
	err := ReadControl(filepath.Join(recordDirectory, "hook-capture", projectID+".json"), &value)
	if errors.Is(err, os.ErrNotExist) {
		return true
	}
	return err == nil && value.Version == 1 && value.Enabled != nil && *value.Enabled
}

const CheckoutVersion = 1

type Checkout struct {
	Version     int    `json:"version"`
	ProjectID   string `json:"project_id"`
	Root        string `json:"root"`
	State       string `json:"state"` // on, off, off until
	OffUntil    string `json:"off_until"`
	Provisional bool   `json:"provisional"`
}

// Where says whether MEX is on for a path.
type Where int

const (
	// Unregistered: `mex` never ran here, or MEX can't tell.
	Unregistered Where = iota
	// SwitchedOff: registered, and `mex off` is in force.
	SwitchedOff
	SwitchedOn
)

// on reports whether the checkout is on at time now.
func (c Checkout) on(now time.Time) bool {
	switch c.State {
	case "on":
		return true
	case "off until":
		until, err := time.Parse(time.RFC3339Nano, c.OffUntil)
		return err == nil && !now.Before(until)
	}
	return false
}

// FindCheckout finds the registered checkout holding path (a file when isFile,
// else a folder), the same way Node's RecordWriter.checkout does: walk up from
// the real folder, accept a registration found there, and stop at an
// unregistered nested Git repository. A folder (non-Git) project only covers
// its own folder unless it holds .git.
//
// Resolving links costs a file handle per call on Windows, so the walk first
// tries the path as given, which is usually already the real one, and resolves
// links only when that finds nothing.
func FindCheckout(recordDirectory, path string, isFile bool, now time.Time) (Checkout, Where) {
	if recordDirectory == "" || path == "" {
		return Checkout{}, Unregistered
	}
	mirror := filepath.Join(recordDirectory, "hook-checkouts")
	start := path
	if isFile {
		start = filepath.Dir(path)
	}
	given, err := place.AbsolutePath(start)
	if err == nil {
		if c, found := walkCheckouts(mirror, given); found {
			return c, c.Where(now)
		}
	}
	folder := ExistingFolder(start)
	if folder == "" {
		return Checkout{}, Unregistered
	}
	real, err := place.RealPath(folder)
	if err != nil || real == given {
		return Checkout{}, Unregistered
	}
	if c, found := walkCheckouts(mirror, real); found {
		return c, c.Where(now)
	}
	return Checkout{}, Unregistered
}

// walkCheckouts walks up from requested to the first registration that covers
// it. It stops at an Unregistered folder holding .git, and at the root.
func walkCheckouts(mirror, requested string) (Checkout, bool) {
	for current := requested; ; {
		if c, ok := readHookCheckout(mirror, current); ok {
			if current == requested || strings.HasPrefix(c.ProjectID, "g-") || c.Provisional || exists(filepath.Join(current, ".git")) {
				return c, true
			}
		}
		if exists(filepath.Join(current, ".git")) {
			return Checkout{}, false
		}
		parent := filepath.Dir(current)
		if parent == current {
			return Checkout{}, false
		}
		current = parent
	}
}

func (c Checkout) Where(now time.Time) Where {
	if c.ProjectID == "" {
		return Unregistered
	}
	if c.on(now) {
		return SwitchedOn
	}
	return SwitchedOff
}

func readHookCheckout(mirror, root string) (Checkout, bool) {
	data, err := os.ReadFile(filepath.Join(mirror, place.ShortHash(root)+".json"))
	if err != nil {
		return Checkout{}, false
	}
	var c Checkout
	if json.Unmarshal(data, &c) != nil || c.Version != CheckoutVersion || c.Root != root || c.ProjectID == "" {
		return Checkout{}, false
	}
	return c, true
}

// ExistingFolder is the folder to look up for path: the path itself when it is
// a folder, else the nearest existing parent (a file being written may not
// exist yet).
func ExistingFolder(path string) string {
	for p := filepath.Clean(path); ; {
		if st, err := os.Stat(p); err == nil {
			if st.IsDir() {
				return p
			}
			return filepath.Dir(p)
		}
		parent := filepath.Dir(p)
		if parent == p {
			return ""
		}
		p = parent
	}
}

func exists(path string) bool {
	_, err := os.Stat(path)
	return err == nil
}

// EventPath is the path that picks the project: the touched file, else the
// shell's folder (contract: "resolved from the touched file, else from cwd").
// isFile is true when the path names a file; a search path may be either, and
// a walk that starts at a file only costs one extra step.
func EventPath(ev contract.Event) (path string, isFile bool) {
	tools := ev.Batch
	if ev.Tool != nil {
		tools = append([]contract.Tool{*ev.Tool}, tools...)
	}
	for _, t := range tools {
		if t.Input.Path != "" {
			return t.Input.Path, t.Name == contract.ToolRead || t.Name == contract.ToolEdit || t.Name == contract.ToolWrite
		}
		for _, f := range t.Input.Files {
			if f.Path != "" {
				return f.Path, true
			}
		}
	}
	return ev.Cwd, false
}

// ---------------------------------------------------------------------------
// The one notice per repo: "MEX is off here. Run `mex` to turn it on."
// ---------------------------------------------------------------------------

func UsageLocation(mex string, getenv func(string) string) (place.Location, bool) {
	return usageLocation(mex, getenv, false)
}

func usageLocation(mex string, getenv func(string) string, ordinary bool) (place.Location, bool) {
	if !usagePermitted(mex, getenv, ordinary, false) {
		return place.Location{}, false
	}
	location, err := place.ResolveLocation(place.LocationOptions{Home: mex, ReadOnly: true})
	if err != nil {
		return place.Location{}, false
	}
	return location, true
}

// localPointer recognizes only the ordinary spelling published by setup.
// openControl checks the same non-following handle from which we read.
func localPointer(mex string) (string, error) {
	b, err := readControlBytes(filepath.Join(mex, "location"))
	if err != nil {
		return "", err
	}
	own, err := place.AbsolutePath(mex)
	if err != nil || strings.TrimSpace(string(b)) != own {
		return "", nil
	}
	return own, nil
}

func usagePermitted(mex string, getenv func(string) string, ordinary, published bool) bool {
	if getenv("DO_NOT_TRACK") == "1" || getenv("MEX_TELEMETRY") == "0" || getenv("MEX_OFFLINE") == "1" || getenv("MEX_DEV") != "" {
		return false
	}
	for _, key := range []string{"CI", "CONTINUOUS_INTEGRATION", "GITHUB_ACTIONS", "GITLAB_CI", "TF_BUILD", "BUILDKITE", "CIRCLECI", "JENKINS_URL"} {
		value := strings.ToLower(strings.TrimSpace(getenv(key)))
		if value != "" && value != "0" && value != "false" && value != "no" {
			return false
		}
	}
	if !ordinary {
		if info, err := os.Lstat(mex); err != nil || !info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
			return false
		}
	}
	if _, err := os.Lstat(filepath.Join(mex, "telemetry-disabled")); err == nil || !os.IsNotExist(err) {
		return false
	}
	// Node setup publishes the shared location. Without it, skip rather than
	// probing a network home or creating MEX storage from an otherwise empty hook.
	if !published {
		if info, err := os.Lstat(filepath.Join(mex, "location")); err != nil || !info.Mode().IsRegular() || info.Size() > 4096 {
			return false
		}
	}
	config := filepath.Join(mex, "config.json")
	if info, err := os.Lstat(config); err == nil {
		if !info.Mode().IsRegular() || info.Size() > 65536 {
			return false
		}
		file, err := os.Open(config)
		if err != nil {
			return false
		}
		bytes, err := io.ReadAll(io.LimitReader(file, 65537))
		file.Close()
		if err != nil || len(bytes) > 65536 || !utf8.Valid(bytes) {
			return false
		}
		var values map[string]json.RawMessage
		if json.Unmarshal(bytes, &values) != nil || values == nil {
			return false
		}
		if value, ok := values["telemetry"]; ok && string(value) != `"on"` {
			return false
		}
	} else if !os.IsNotExist(err) {
		return false
	}
	return true
}

func Directory(mex string, usage func() (place.Location, bool)) string {
	if usage != nil {
		if location, enabled := usage(); enabled {
			return location.Directory
		}
	}
	// The usual case costs one small read: no pointer yet (no writer has run,
	// so nothing is elsewhere), or a pointer naming MEX's own folder.
	data, err := os.ReadFile(filepath.Join(mex, "location"))
	if err != nil {
		return mex
	}
	if own, err := place.AbsolutePath(mex); err == nil && strings.TrimSpace(string(data)) == own {
		return mex
	}
	location, err := place.ResolveLocation(place.LocationOptions{Home: mex, ReadOnly: true, IsNetwork: func(string) (bool, error) { return false, errNoDetection }})
	if err != nil {
		return ""
	}
	return location.Directory
}

func PausePath(directory, agent, session string) string {
	return filepath.Join(directory, "hook-paused", place.ShortHash(agent+"\x00"+session))
}

func SessionPaused(directory, agent, session string) bool {
	if session == "" {
		return false
	}
	_, err := os.Lstat(PausePath(directory, agent, session))
	// An unreadable marker counts as paused, but a pause folder that is a plain
	// file can hold no marker. Unix says ENOTDIR there where Windows says the
	// path is missing; both mean the session is not paused.
	return !errors.Is(err, os.ErrNotExist) && !errors.Is(err, syscall.ENOTDIR)
}
