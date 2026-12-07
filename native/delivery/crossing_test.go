package delivery

import (
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/check"
	"github.com/mex-memory/mex/native/delivery/entries"
	claude "github.com/mex-memory/mex/native/internal/adapter/claude"
	codex "github.com/mex-memory/mex/native/internal/adapter/codex"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/gitstate"
	"github.com/mex-memory/mex/native/record"
)

func gitCmd(t *testing.T, dir string, args ...string) {
	t.Helper()
	cmd := exec.Command("git", append([]string{
		"-c", "core.autocrlf=false",
		"-c", "user.name=Dev",
		"-c", "user.email=dev@example.com",
	}, args...)...)
	cmd.Dir = dir
	out, err := cmd.CombinedOutput()
	if err != nil {
		t.Fatalf("git %v: %v\n%s", args, err, out)
	}
}

func layerSpec(id, oneLine, evidence, source, producer, role string) spec {
	return spec{
		id: id, kind: "rule", scope: "apps/api/**", evidence: evidence, source: source, producer: producer,
		oneLine: oneLine, when: []string{"anti:from 'moment'"},
		checks: []string{`    - kind: pattern
      role: ` + role + `
      target: {scope: "apps/api/dates.ts", pattern: "from 'moment'", match: literal, expect: at-most}
      saw: {count: 0}
      files: {}
`},
	}
}

func stageVerdict(t *testing.T, f *fixture, id string) string {
	t.Helper()
	h, err := record.OpenHooks(record.Location{Directory: f.dir, Hooks: filepath.Join(f.dir, "hooks.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	if _, err := check.RunStage(check.StageOptions{
		Checkout: f.root, ProjectID: f.project, MexHome: f.home, RecordDirectory: f.dir, Store: h,
	}); err != nil {
		t.Fatal(err)
	}
	v, ok, err := h.VerdictOf(f.project, f.root, id)
	if err != nil {
		t.Fatal(err)
	}
	if !ok {
		return ""
	}
	return v.Verdict
}

func violatingEdit(path string) contract.Tool {
	oldText, newText := "export {}", "import m from 'moment'\nexport {}"
	return contract.Tool{Name: contract.ToolEdit, RawName: "Edit", Input: contract.ToolInput{Path: path, Old: &oldText, New: &newText}}
}

func assertShownToPerson(t *testing.T, r contract.Reply, line string, sentBack bool) {
	t.Helper()
	renders := []struct {
		name string
		fn   func(contract.Event, contract.Reply) ([]byte, []string)
	}{
		{"claude", claude.Profile{}.Render},
		{"codex", codex.Profile{}.Render},
	}
	ev := contract.Event{Kind: contract.Stop}
	for _, render := range renders {
		raw, dropped := render.fn(ev, r)
		for _, drop := range dropped {
			if drop == "person_line" {
				t.Fatalf("%s dropped the person line", render.name)
			}
		}
		var out struct {
			Decision      string `json:"decision"`
			Reason        string `json:"reason"`
			SystemMessage string `json:"systemMessage"`
			Hook          struct {
				Additional string `json:"additionalContext"`
			} `json:"hookSpecificOutput"`
		}
		if err := json.Unmarshal(raw, &out); err != nil {
			t.Fatalf("%s: %v\n%s", render.name, err, raw)
		}
		if !strings.Contains(out.SystemMessage, line) {
			t.Fatalf("%s systemMessage %q lacks %q", render.name, out.SystemMessage, line)
		}
		if strings.Contains(out.Hook.Additional, line) {
			t.Fatalf("%s gave the person line to the model: %s", render.name, out.Hook.Additional)
		}
		if sentBack {
			if render.name == "claude" {
				// Claude Code shows decision "block" as a stop-hook problem.
				// The send-back is additionalContext, and the person line stays
				// on systemMessage.
				if out.Decision != "" || out.Reason != "" || out.Hook.Additional == "" || !strings.Contains(out.Hook.Additional, r.Reason) {
					t.Fatalf("%s send-back used an error block: %s", render.name, raw)
				}
			} else if out.Decision != "block" || out.Reason == "" || out.Reason == out.SystemMessage {
				t.Fatalf("%s send-back mixed the person line and the model text: %+v", render.name, out)
			}
			if strings.Contains(out.SystemMessage, "sending you back") {
				t.Fatalf("%s showed the model prompt to the person: %s", render.name, out.SystemMessage)
			}
		} else if out.Decision != "" {
			t.Fatalf("%s sent the agent back: %s", render.name, raw)
		}
	}
}

func TestCrossedRuleStaysUntilTheEditIsCommitted(t *testing.T) {
	cases := []struct {
		name, evidence, source, producer, role string
	}{
		{"mined", "mined", "mined", "code-facts", "complete"},
		{"person", "person", "person", "", "complete"},
		{"learned", "review", "review", "learn-deeper", "complete"},
		{"supporting", "person", "person", "", "supporting"},
	}
	for _, c := range cases {
		t.Run(c.name, func(t *testing.T) {
			f := newFixture(t)
			root := filepath.FromSlash(f.root)
			id := "mx_layer1"
			oneLine := "`core` never imports `api`; keep the dependency one-way."
			path := f.file("apps/api/dates.ts", "export {}\n")
			gitCmd(t, root, "init")
			gitCmd(t, root, "add", "apps/api/dates.ts")
			gitCmd(t, root, "commit", "-m", "base")
			if _, ok := gitstate.Read(f.root); !ok {
				t.Fatal("HEAD is not readable")
			}
			f.entry(layerSpec(id, oneLine, c.evidence, c.source, c.producer, c.role))
			f.verdict(id, held)
			f.start("startup")

			add := edited(f, "apps/api/dates.ts", "export {}", "import m from 'moment'\nexport {}")
			if r := preEdit(f, add); r.Decision != contract.Deny {
				t.Fatalf("first edit not stopped: %+v", r)
			}
			if r := preEdit(f, add); r.Decision != "" {
				t.Fatalf("the repeat must pass: %+v", r)
			}
			if err := os.WriteFile(filepath.FromSlash(path), []byte("import m from 'moment'\nexport {}\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			if got := stageVerdict(t, f, id); got != held {
				t.Fatalf("verdict after the uncommitted edit: %q, want held", got)
			}
			bad := "import m from 'moment'\nexport {}\n"
			f.setIntent("working")
			if c.producer != "learn-deeper" {
				ctx := f.send(f.event(contract.PostToolBatch, read(path, bad)))
				if !strings.Contains(ctx, oneLine) || strings.Contains(ctx, "Correction:") {
					t.Fatalf("the rule should still be given, with no correction:\n%s", ctx)
				}
				if rows := f.rows("moment='correction'"); len(rows) != 0 {
					t.Fatalf("correction rows: %v", rows)
				}
			} else if got := ruleAction(t, f, id); got != "given" {
				t.Fatalf("learned rule action %q, want given", got)
			}

			f.journal(editRow("apps/api/dates.ts"))
			line := stopNow(f)
			if line.Decision != "" {
				t.Fatalf("naming the cross sent the agent back: %+v", line)
			}
			if !strings.Contains(line.PersonLine, oneLine) || !strings.Contains(line.PersonLine, "apps/api/dates.ts") {
				t.Fatalf("person line: %q", line.PersonLine)
			}
			if strings.Contains(line.PersonLine, "\n") {
				t.Fatalf("the person line is more than one line: %q", line.PersonLine)
			}
			assertShownToPerson(t, line, oneLine, false)
			f.journal(editRow("apps/api/other.ts"))
			if again := stopNow(f); strings.Contains(again.PersonLine, "crossed a rule") || again.Decision != "" {
				t.Fatalf("second stop repeated the line: %+v", again)
			}

			f.session = "s2"
			f.start("startup")
			f.setIntent("working")
			if c.producer != "learn-deeper" {
				ctx := f.send(f.event(contract.PostToolBatch, read(path, bad)))
				if !strings.Contains(ctx, oneLine) {
					t.Fatalf("new session did not give the rule:\n%s", ctx)
				}
			}
			again := violatingEdit(path)
			if r := preEdit(f, again); r.Decision != contract.Deny || !strings.Contains(r.Reason, oneLine) {
				t.Fatalf("new session did not stop the next cross: %+v", r)
			}
			if r := preEdit(f, again); r.Decision != "" {
				t.Fatalf("new session stopped twice: %+v", r)
			}

			if err := os.WriteFile(filepath.Join(root, "README"), []byte("note\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			gitCmd(t, root, "add", "README")
			gitCmd(t, root, "commit", "-m", "unrelated")
			if got := stageVerdict(t, f, id); got != held {
				t.Fatalf("verdict after an unrelated commit: %q, want held", got)
			}
			f.session = "s3"
			f.start("startup")
			if r := preEdit(f, violatingEdit(path)); r.Decision != contract.Deny {
				t.Fatalf("unrelated commit retired the rule: %+v", r)
			}

			gitCmd(t, root, "add", "apps/api/dates.ts")
			gitCmd(t, root, "commit", "-m", "cross")
			want := broken
			if c.role == "supporting" {
				want = changed
			}
			if got := stageVerdict(t, f, id); got != want {
				t.Fatalf("verdict after the edit was committed: %q, want %s", got, want)
			}
			// A new session, so a still-held rule would stop this edit once.
			f.session = "s4"
			f.start("startup")
			if r := preEdit(f, violatingEdit(path)); r.Decision != "" {
				t.Fatalf("committed edit was still stopped: %+v", r)
			}
			if c.role == "complete" && c.producer != "learn-deeper" {
				ctx := f.send(f.event(contract.PostToolBatch, read(path, bad)))
				if strings.Contains(ctx, oneLine) {
					t.Fatalf("the committed change was still given as a rule to follow:\n%s", ctx)
				}
			}
			if c.producer == "learn-deeper" {
				if got := ruleAction(t, f, id); got == "given" {
					t.Fatal("learned rule still given after the commit")
				}
			}
		})
	}
}

func TestRenamedFileDoesNotKeepTheRule(t *testing.T) {
	f := newFixture(t)
	root := filepath.FromSlash(f.root)
	id := "mx_layer1"
	path := f.file("apps/api/dates.ts", "export {}\n")
	f.file("apps/api/keep.ts", "export {}\n")
	gitCmd(t, root, "init")
	gitCmd(t, root, "add", "apps/api/dates.ts", "apps/api/keep.ts")
	gitCmd(t, root, "commit", "-m", "base")
	f.entry(layerSpec(id, "Dates stay on date-fns.", "person", "person", "", "complete"))
	f.verdict(id, held)
	f.start("startup")
	add := edited(f, "apps/api/dates.ts", "export {}", "import m from 'moment'\nexport {}")
	if r := preEdit(f, add); r.Decision != contract.Deny {
		t.Fatal(r)
	}
	if r := preEdit(f, add); r.Decision != "" {
		t.Fatal(r)
	}
	if err := os.WriteFile(filepath.FromSlash(path), []byte("import m from 'moment'\nexport {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := stageVerdict(t, f, id); got != held {
		t.Fatalf("before the rename: %q", got)
	}
	if err := os.Rename(filepath.FromSlash(path), filepath.Join(root, "apps", "api", "calendar.ts")); err != nil {
		t.Fatal(err)
	}
	if got := stageVerdict(t, f, id); got != broken {
		t.Fatalf("renamed file verdict %q, want broken", got)
	}
	f.session = "s2"
	f.start("startup")
	if r := preEdit(f, violatingEdit(slash(filepath.Join(root, "apps", "api", "calendar.ts")))); r.Decision != "" {
		t.Fatalf("a renamed file was still stopped: %+v", r)
	}
}

func TestNoLineWhenTheEditWasNotStopped(t *testing.T) {
	f := newFixture(t)
	f.entry(layerSpec("mx_layer1", "Dates stay on date-fns.", "person", "person", "", "complete"))
	f.verdict("mx_layer1", held)
	f.start("startup")
	// The pattern was already in the file: this edit does not cross it.
	if r := preEdit(f, edited(f, "apps/api/dates.ts", "import m from 'moment'\nexport {}", "import m from 'moment'\nexport const x = 1")); r.Decision != "" {
		t.Fatalf("stopped an edit that did not add the pattern: %+v", r)
	}
	f.journal(editRow("apps/api/dates.ts"))
	if r := stopNow(f); r.PersonLine != "" || r.Decision != "" {
		t.Fatalf("a crossing that was never stopped still produced a line: %+v", r)
	}
}

func TestOneLineNamesEveryCrossedRule(t *testing.T) {
	f := newFixture(t)
	f.entry(layerSpec("mx_layer1", "Dates stay on date-fns.", "person", "person", "", "complete"))
	second := layerSpec("mx_layer2", "No legacy clock in the API.", "person", "person", "", "complete")
	second.when = []string{"anti:legacyClock"}
	second.checks = nil
	f.entry(second)
	f.verdict("mx_layer1", held)
	f.verdict("mx_layer2", held)
	f.start("startup")
	add := edited(f, "apps/api/dates.ts", "export {}", "import m from 'moment'\nlegacyClock()\nexport {}")
	if r := preEdit(f, add); r.Decision != contract.Deny {
		t.Fatalf("not stopped: %+v", r)
	}
	if r := preEdit(f, add); r.Decision != "" {
		t.Fatalf("repeat did not pass: %+v", r)
	}
	f.journal(editRow("apps/api/dates.ts"))
	r := stopNow(f)
	if r.Decision != "" || strings.Contains(r.PersonLine, "\n") {
		t.Fatalf("line: %+v", r)
	}
	for _, want := range []string{"2 rules", "apps/api/dates.ts", "Dates stay on date-fns.", "No legacy clock in the API."} {
		if !strings.Contains(r.PersonLine, want) {
			t.Fatalf("line lacks %q: %q", want, r.PersonLine)
		}
	}
}

func TestCrossingHooksStayInsideTheStopBudget(t *testing.T) {
	f := newFixture(t)
	root := filepath.FromSlash(f.root)
	path := f.file("apps/api/dates.ts", "export {}\n")
	gitCmd(t, root, "init")
	gitCmd(t, root, "add", "apps/api/dates.ts")
	gitCmd(t, root, "commit", "-m", "base")
	f.entry(layerSpec("mx_layer1", "Dates stay on date-fns.", "mined", "mined", "code-facts", "complete"))
	f.verdict("mx_layer1", held)
	f.start("startup")
	add := edited(f, "apps/api/dates.ts", "export {}", "import m from 'moment'\nexport {}")
	if r := preEdit(f, add); r.Decision != contract.Deny {
		t.Fatal(r)
	}
	if r := preEdit(f, add); r.Decision != "" {
		t.Fatal(r)
	}
	if err := os.WriteFile(filepath.FromSlash(path), []byte("import m from 'moment'\nexport {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.journal(editRow("apps/api/dates.ts"))
	ev := f.event(contract.Stop)
	stateFile := bumpStatePath(f.dir, ev)
	cursor := stopCursorPath(f.dir, ev)
	const runs = 20
	var timings []time.Duration
	for range runs {
		if err := os.Remove(cursor); err != nil && !os.IsNotExist(err) {
			t.Fatal(err)
		}
		data, err := os.ReadFile(stateFile)
		if err != nil {
			t.Fatal(err)
		}
		data = []byte(strings.ReplaceAll(string(data), `"told":true`, `"told":false`))
		if err := os.WriteFile(stateFile, data, 0o600); err != nil {
			t.Fatal(err)
		}
		start := time.Now()
		r := StopChecks(ev, f.env())
		timings = append(timings, time.Since(start))
		if !strings.Contains(r.PersonLine, "Dates stay on date-fns.") {
			t.Fatalf("timed stop lost the line: %+v", r)
		}
	}
	for range runs {
		start := time.Now()
		if got := stageVerdict(t, f, "mx_layer1"); got != held {
			t.Fatalf("stage during timing: %q", got)
		}
		timings = append(timings, time.Since(start))
	}
	quiet := edited(f, "apps/api/other.ts", "export {}", "export const x = 1")
	for range runs {
		start := time.Now()
		if r := preEdit(f, quiet); r.Decision != "" || r.PersonLine != "" {
			t.Fatalf("unrelated edit: %+v", r)
		}
		timings = append(timings, time.Since(start))
	}
	median, slowest := timings[len(timings)/2], timings[0]
	for _, d := range timings {
		if d > slowest {
			slowest = d
		}
	}
	// Median of the unsorted slice is not the statistical median. Sort first.
	sorted := append([]time.Duration(nil), timings...)
	for i := 1; i < len(sorted); i++ {
		for j := i; j > 0 && sorted[j] < sorted[j-1]; j-- {
			sorted[j], sorted[j-1] = sorted[j-1], sorted[j]
		}
	}
	median = sorted[len(sorted)/2]
	p95 := sorted[len(sorted)*95/100]
	t.Logf("crossing hooks p50 %v, p95 %v, slowest %v (%d samples)", median, p95, slowest, len(timings))
	if median >= 250*time.Millisecond {
		t.Errorf("median %v, want under 250ms", median)
	}
	if slowest >= time.Second {
		t.Errorf("slowest %v, want under 1s", slowest)
	}
}

func ruleAction(t *testing.T, f *fixture, id string) string {
	t.Helper()
	snap, err := entries.Load(f.dir, f.home, f.project, f.root)
	if err != nil {
		t.Fatal(err)
	}
	h, err := record.OpenHooks(record.Location{Directory: f.dir, Hooks: filepath.Join(f.dir, "hooks.db")})
	if err != nil {
		t.Fatal(err)
	}
	defer h.Close()
	verdict := unknown
	if v, ok, err := h.VerdictOf(f.project, f.root, id); err != nil {
		t.Fatal(err)
	} else if ok {
		verdict = v.Verdict
	}
	senv := &shapeEnv{recordDirectory: f.dir, project: f.project, checkout: f.root, hooks: h}
	defer senv.close()
	for i := range snap.Items {
		if snap.Items[i].Entry.ID == id {
			return shape(candidate{item: &snap.Items[i], rel: "apps/api/dates.ts"}, verdict, senv).action
		}
	}
	t.Fatalf("missing %s", id)
	return ""
}
