package startup

import (
	"encoding/json"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"strings"
	"testing"

	_ "github.com/mex-memory/mex/native/internal/adapter/claude"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record/place"
)

func TestPublishedLocationPreflight(t *testing.T) {
	const agent = "claude-code"
	const id = "g-0123456789abcdef01234567"
	stages := []string{"local", "paused", "capture-off", "session-record", "config-off", "invalid-config", "env-off", "marker", "global-off", "missing", "directory", "oversize", "malformed", "alternate", "atomic", "pointer-link", "config-link", "control-link", "ancestor-link"}
	for _, stage := range stages {
		t.Run(stage, func(t *testing.T) {
			base := t.TempDir()
			home := filepath.Join(base, "Home")
			cacheRoot := filepath.Join(base, "Cache")
			t.Setenv("HOME", home)
			t.Setenv("USERPROFILE", home)
			t.Setenv("LOCALAPPDATA", cacheRoot)
			t.Setenv("XDG_CACHE_HOME", cacheRoot)
			if runtime.GOOS == "darwin" {
				cacheRoot = filepath.Join(home, "Library", "Caches")
			}
			dir := func(path string) {
				t.Helper()
				if err := os.MkdirAll(path, 0700); err != nil {
					t.Fatal(err)
				}
			}
			write := func(path, body string) {
				t.Helper()
				dir(filepath.Dir(path))
				if err := os.WriteFile(path, []byte(body), 0600); err != nil {
					t.Fatal(err)
				}
			}
			real := func(path string) string {
				t.Helper()
				v, err := place.RealPath(path)
				if err != nil {
					t.Fatal(err)
				}
				return v
			}
			link := func(target, name string) {
				t.Helper()
				if err := os.Symlink(target, name); err != nil {
					t.Skipf("test links unavailable on host: %v", err)
				}
			}
			dir(filepath.Join(base, "repo", ".git"))
			root := real(filepath.Join(base, "repo"))
			mex := filepath.Join(home, ".mex")
			dir(mex)
			actual := real(mex)
			location := filepath.Join(mex, "location")
			config := filepath.Join(mex, "config.json")
			controls := filepath.Join(mex, "controls.json")
			env := map[string]string{"MEX_HOME": home}
			if stage == "ancestor-link" {
				alias := filepath.Join(base, "link")
				link(home, alias)
				env["MEX_HOME"] = alias
			}
			local, err := place.AbsolutePath(filepath.Join(env["MEX_HOME"], ".mex"))
			if err != nil {
				t.Fatal(err)
			}
			cache := filepath.Join(cacheRoot, "mex", place.ShortHash(actual))
			dir(cache)
			alternate := real(cache)
			register := func(folder, state string) {
				b, err := json.Marshal(Checkout{Version: CheckoutVersion, ProjectID: id, Root: root, State: state})
				if err != nil {
					t.Fatal(err)
				}
				write(filepath.Join(folder, "hook-checkouts", place.ShortHash(root)+".json"), string(b))
			}
			register(mex, "on")
			register(cache, "off")
			write(controls, `{"version":1,"off":false,"capture":true}`)
			write(location, local+"\n")
			asLink := func(path string) {
				if err := os.Rename(path, path+".real"); err != nil {
					t.Fatal(err)
				}
				link(path+".real", path)
			}
			switch stage {
			case "paused":
				write(PausePath(mex, agent, "session"), "")
			case "capture-off":
				write(filepath.Join(mex, "hook-capture", id+".json"), `{"version":1,"enabled":false}`)
			case "session-record":
				env["MEX_HOOK_RECORD"] = base
			case "config-off":
				write(config, `{"telemetry":"off"}`)
			case "invalid-config":
				write(config, "{")
			case "env-off":
				env["DO_NOT_TRACK"] = "1"
			case "marker":
				write(filepath.Join(mex, "telemetry-disabled"), "")
			case "global-off":
				write(controls, `{"version":1,"off":true,"capture":true}`)
			case "missing", "directory":
				if err := os.Remove(location); err != nil {
					t.Fatal(err)
				}
				if stage == "directory" {
					dir(location)
				}
			case "oversize":
				write(location, strings.Repeat(" ", 4097)+local)
			case "malformed":
				write(location, "not absolute")
			case "alternate":
				write(location, alternate)
			case "pointer-link":
				asLink(location)
			case "config-link":
				write(config, `{"telemetry":"on"}`)
				asLink(config)
			case "control-link":
				asLink(controls)
			}
			get := func(k string) string { return env[k] }
			body, err := json.Marshal(map[string]any{"hook_event_name": "PreToolUse", "session_id": "session", "cwd": root, "tool_name": "Read", "tool_input": map[string]any{"file_path": filepath.Join(root, "file.go")}})
			if err != nil {
				t.Fatal(err)
			}
			read := func() Snapshot {
				t.Helper()
				before := Prepare(body, true, agent, "PreToolUse", get)
				after := PrepareFor(body, true, agent, "PreToolUse", get, func(contract.Event) {})
				if !reflect.DeepEqual(before, after) {
					t.Fatalf("different checkout, consent or location\nordinary=%+v\nprepared=%+v", before, after)
				}
				for _, folder := range []string{mex, cache} {
					for _, name := range []string{"hooks.db", "record.db", "heartbeats", "counters-pending"} {
						if _, err := os.Lstat(filepath.Join(folder, name)); !os.IsNotExist(err) {
							t.Fatal("preflight had a side effect", name, err)
						}
					}
				}
				return after
			}
			p := read()
			switch stage {
			case "local", "atomic":
				if !p.Ready || !p.Track || p.Directory != actual || !p.Capture || !p.Consent || p.Paused || p.Checkout.State != "on" {
					t.Fatal("valid home not admitted")
				}
				if stage == "atomic" {
					write(location+".new", alternate)
					if err := os.Rename(location+".new", location); err != nil {
						t.Fatal(err)
					}
					p = read()
					if p.Directory != alternate || p.Checkout.State != "off" || p.Consent || p.Capture {
						t.Fatal("stale project on pointer replacement")
					}
				}
			case "config-off", "invalid-config", "marker", "env-off", "missing", "directory", "oversize", "pointer-link", "config-link":
				if p.Track {
					t.Fatal("refused tracker enabled")
				}
			case "control-link", "global-off":
				if p.Ready || p.Track || p.Consent {
					t.Fatal("off controls admitted")
				}
			case "ancestor-link":
				if !p.Track || p.Directory != actual {
					t.Fatal("canonical disagreement accepted")
				}
			case "paused":
				if !p.Paused || p.Capture {
					t.Fatal("pause ignored")
				}
			case "capture-off", "session-record":
				if p.Capture {
					t.Fatal("capture changed")
				}
			}
		})
	}
}
