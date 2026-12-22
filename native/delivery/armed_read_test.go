package delivery

import (
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

const (
	armedReadFile    = "src/ledger.ts"
	armedReadBody    = "export function readLedger() {\n  return ledger;\n}\n"
	armedReadClaim   = "Hold the writer lock across the flush."
	armedReadSibling = "src/cursor.ts"
	armedReadOther   = "src/format.ts"
	armedReadHidden  = "src/.shadow"
	armedReadListing = "cursor.ts\nformat.ts\nledger.ts\n"
	armedReadFull    = armedReadClaim + " Because the writer lock covers the flush."
)

func armExactObserved(t *testing.T) (*fixture, Environment) {
	t.Helper()
	f := rescueFixture(t)
	f.agent = "codex"
	f.entry(spec{id: "mx_armed1", kind: "rule", scope: armedReadFile, evidence: "observed", source: "observed",
		ref: "capture journal", oneLine: armedReadClaim})
	plantIndex(t, f, map[string][]plantedSymbol{
		armedReadFile: {{"readLedger", "function", 1, 1}}, armedReadSibling: {}, armedReadOther: {},
	})
	indexedSource(t, f, armedReadFile, armedReadBody)
	f.file(armedReadSibling, "export const cursor = 1;\n")
	f.file(armedReadOther, "export const format = 1;\n")
	f.file(armedReadHidden, "hidden\n")
	env := f.env()
	env.Surfaces = `{"prompt-anchor":"on"}`
	ev := f.event(contract.Prompt)
	ev.Prompt = &contract.PromptIn{Typed: true, Text: "Investigate " + armedReadFile}
	reply, err := Handle(ev, env)
	if err != nil || strings.Contains(reply.Context, armedReadClaim) {
		t.Fatal(reply, err)
	}
	return f, env
}

func bareCodex(command, out string) contract.Tool {
	return contract.Tool{Name: contract.ToolShell, RawName: "command_execution", Input: contract.ToolInput{Command: command},
		Output: &contract.ToolOutput{Text: out, OK: true}}
}

func assertBareUnknown(t *testing.T, f *fixture, tool contract.Tool) {
	t.Helper()
	ev := f.event(contract.PostTool, tool)
	var sawShell bool
	for _, v := range views(ev, f.resolve) {
		if v.name == contract.ToolShell {
			sawShell = true
			if shellResultKnown(ev.Agent, v, tool.Output) {
				t.Fatal("bare Codex read reported a known shell result")
			}
		}
		if completedTouch(v) {
			t.Fatal("bare Codex read counted as a completed touch")
		}
	}
	if !sawShell {
		t.Fatal("missing shell view")
	}
}

func postArmed(t *testing.T, f *fixture, env Environment, tool contract.Tool) string {
	t.Helper()
	reply, err := Handle(f.event(contract.PostTool, tool), env)
	if err != nil {
		t.Fatal(err)
	}
	return reply.Context
}

func armedReadCheckout(t *testing.T) *fixture {
	t.Helper()
	f := rescueFixture(t)
	f.agent = "codex"
	f.file(armedReadFile, armedReadBody)
	f.file(armedReadSibling, "export const cursor = 1;\n")
	f.file(armedReadOther, "export const format = 1;\n")
	f.file(armedReadHidden, "hidden\n")
	return f
}

func armedBareGroup(f *fixture, tool contract.Tool) (contract.Event, *group) {
	ev := f.event(contract.PostTool, tool)
	return ev, &group{project: f.project, checkout: f.root, views: views(ev, f.resolve)}
}

func TestArmedReadKnownSuccessStillDelivers(t *testing.T) {
	f, env := armExactObserved(t)
	got := postArmed(t, f, env, shell("cat "+armedReadFile, armedReadBody, true))
	if !strings.Contains(got, armedReadClaim) {
		t.Fatalf("known successful read stayed silent: %q", got)
	}
}

func TestArmedReadBareCodexStdoutDeliversExactBytes(t *testing.T) {
	for _, tc := range []struct {
		name, command string
		listed        bool
	}{
		{"cat relative", "cat " + armedReadFile, false},
		{"ls then cat", "ls src; cat " + armedReadFile, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f, env := armExactObserved(t)
			out := armedReadBody
			if tc.listed {
				out = armedReadListing + armedReadBody
			}
			tool := bareCodex(tc.command, out)
			assertBareUnknown(t, f, tool)
			got := postArmed(t, f, env, tool)
			if !strings.Contains(got, armedReadClaim) {
				t.Fatalf("bare exact read stayed silent: %q", got)
			}
		})
	}
}

func TestArmedReadBareCodexStdoutNegatives(t *testing.T) {
	fail := 1
	for _, tc := range []struct {
		name    string
		arm     bool
		command string
		out     string
		edit    func(*contract.Tool)
		agentID string
		mutate  func(*testing.T, *fixture)
	}{
		{name: "no arm", command: "cat " + armedReadFile, out: armedReadBody},
		{name: "failed", arm: true, command: "cat " + armedReadFile, out: armedReadBody, edit: func(tool *contract.Tool) { tool.Output.OK = false }},
		{name: "nonzero", arm: true, command: "cat " + armedReadFile, out: armedReadBody, edit: func(tool *contract.Tool) { tool.Output.ExitCode = &fail }},
		{name: "interrupted", arm: true, command: "cat " + armedReadFile, out: armedReadBody, edit: func(tool *contract.Tool) { tool.Output.Interrupted = true }},
		{name: "background", arm: true, command: "cat " + armedReadFile, out: armedReadBody, edit: func(tool *contract.Tool) { tool.Output.Background = true }},
		{name: "subagent", arm: true, command: "cat " + armedReadFile, out: armedReadBody, agentID: "child"},
		{name: "stale body", arm: true, command: "cat " + armedReadFile, out: armedReadBody, mutate: func(t *testing.T, f *fixture) {
			f.file(armedReadFile, "export function readLedger() {\n  return next;\n}\n")
		}},
		{name: "changed revision", arm: true, command: "cat " + armedReadFile, out: armedReadBody, mutate: func(t *testing.T, f *fixture) {
			f.entry(spec{id: "mx_armed1", kind: "rule", scope: armedReadFile, evidence: "observed", source: "observed",
				ref: "capture journal", oneLine: "Hold the writer lock across the flush and the sync."})
		}},
		{name: "punctuation", arm: true, command: "cat " + armedReadFile + ";", out: armedReadBody},
		{name: "chain", arm: true, command: "true; cat " + armedReadFile, out: armedReadBody},
		{name: "multiread", arm: true, command: "cat " + armedReadFile + " " + armedReadSibling, out: armedReadBody},
		{name: "brace expansion", arm: true, command: "cat src/{ledger,cursor}.ts", out: armedReadBody},
		{name: "redirect", arm: true, command: "cat " + armedReadFile + " > /dev/null", out: armedReadBody},
		{name: "partial body", arm: true, command: "cat " + armedReadFile, out: "export function readLedger() {\n"},
		{name: "altered prefix", arm: true, command: "cat " + armedReadFile, out: "stdout:\n" + armedReadBody},
		{name: "output suffix", arm: true, command: "cat " + armedReadFile, out: armedReadBody + "extra\n"},
		{name: "nonmatching path", arm: true, command: "cat " + armedReadSibling, out: "export const cursor = 1;\n"},
		{name: "listing path", arm: true, command: "ls lib; cat " + armedReadFile, out: "cursor.ts\nformat.ts\nledger.ts\n" + armedReadBody},
		{name: "bad list member", arm: true, command: "ls src; cat " + armedReadFile, out: "cursor.ts\nledger.ts\nmissing.ts\n" + armedReadBody},
		{name: "partial listing", arm: true, command: "ls src; cat " + armedReadFile, out: "ledger.ts\n" + armedReadBody},
		{name: "missing final LF", arm: true, command: "cat " + armedReadFile, out: strings.TrimSuffix(armedReadBody, "\n")},
		{name: "missing listing", arm: true, command: "ls src; cat " + armedReadFile, out: armedReadBody},
		{name: "injected listing prefix", arm: true, command: "ls src; cat " + armedReadFile, out: "extra\n" + armedReadListing + armedReadBody},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var f *fixture
			var env Environment
			if tc.arm {
				f, env = armExactObserved(t)
			} else {
				f = rescueFixture(t)
				f.agent = "codex"
				f.entry(spec{id: "mx_armed1", kind: "rule", scope: armedReadFile, evidence: "observed", source: "observed",
					ref: "capture journal", oneLine: armedReadClaim})
				plantIndex(t, f, map[string][]plantedSymbol{armedReadFile: {{"readLedger", "function", 1, 1}}})
				indexedSource(t, f, armedReadFile, armedReadBody)
				env = f.env()
				env.Surfaces = `{"prompt-anchor":"on"}`
			}
			if tc.mutate != nil {
				tc.mutate(t, f)
			}
			tool := bareCodex(tc.command, tc.out)
			if tc.edit != nil {
				tc.edit(&tool)
			}
			if tc.agentID != "" {
				f.agentID = tc.agentID
			}
			got := postArmed(t, f, env, tool)
			if strings.Contains(got, armedReadClaim) || strings.Contains(got, "flush and the sync") {
				t.Fatalf("%s delivered: %q", tc.name, got)
			}
		})
	}
}

func TestArmedReadBareCodexStdoutRejectsSymlink(t *testing.T) {
	f, env := armExactObserved(t)
	target := filepath.Join(t.TempDir(), "ledger.ts")
	if err := os.WriteFile(target, []byte(armedReadBody), 0o600); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(filepath.FromSlash(f.root), filepath.FromSlash(armedReadFile))
	if err := os.Remove(link); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, link); err != nil {
		t.Skip(err)
	}
	got := postArmed(t, f, env, bareCodex("cat "+armedReadFile, armedReadBody))
	if strings.Contains(got, armedReadClaim) {
		t.Fatalf("symlink read delivered: %q", got)
	}
}

func TestArmedReadCheckedObservedRuleReleasesOnce(t *testing.T) {
	f := rescueFixture(t)
	f.agent = "codex"
	hash := contentHash(strings.Join(strings.Fields(armedReadBody), " "))
	f.entry(spec{id: "mx_armed2", kind: "rule", level: "personal", scope: armedReadFile, evidence: "observed",
		source: "observed", ref: "capture journal", oneLine: armedReadClaim, text: armedReadFull,
		checks: []string{fmt.Sprintf("    - kind: source\n      role: supporting\n      target: {file: %s}\n      saw: {hash: %s}\n      files: {}\n", armedReadFile, hash)}})
	plantIndex(t, f, map[string][]plantedSymbol{
		armedReadFile: {{"readLedger", "function", 1, 1}}, armedReadSibling: {}, armedReadOther: {},
	})
	indexedSource(t, f, armedReadFile, armedReadBody)
	f.file(armedReadSibling, "export const cursor = 1;\n")
	f.file(armedReadOther, "export const format = 1;\n")
	f.file(armedReadHidden, "hidden\n")
	if got := stageVerdict(t, f, "mx_armed2"); got != held {
		t.Fatalf("verdict %q, want held", got)
	}
	env := f.env()
	env.Surfaces = `{"prompt-anchor":"on"}`
	ev := f.event(contract.Prompt)
	ev.Prompt = &contract.PromptIn{Typed: true, Text: "Investigate " + armedReadFile}
	reply, err := Handle(ev, env)
	if err != nil || strings.Contains(reply.Context, armedReadClaim) {
		t.Fatal(reply, err)
	}
	if got := postArmed(t, f, env, bareCodex("cat "+armedReadFile, "export function readLedger() {\n")); strings.Contains(got, armedReadClaim) {
		t.Fatalf("incomplete output delivered: %q", got)
	}
	got := postArmed(t, f, env, bareCodex("cat "+armedReadFile, armedReadBody))
	if !strings.Contains(got, armedReadFull) {
		t.Fatalf("exact output withheld full advice: %q", got)
	}
	if rows := f.rows("entry_id='mx_armed2' AND action='given'"); len(rows) != 1 || !strings.Contains(rows[0], ":anchor-touch:") {
		t.Fatal(rows)
	}
	if again := postArmed(t, f, env, bareCodex("cat "+armedReadFile, armedReadBody)); strings.Contains(again, armedReadClaim) {
		t.Fatalf("repeat delivered: %q", again)
	}
	changed := "export function readLedger() {\n  return next;\n}\n"
	f.file(armedReadFile, changed)
	f.session = "armed-changed"
	ev = f.event(contract.Prompt)
	ev.Prompt = &contract.PromptIn{Typed: true, Text: "Investigate " + armedReadFile}
	if reply, err = Handle(ev, env); err != nil || strings.Contains(reply.Context, armedReadClaim) {
		t.Fatal(reply, err)
	}
	if got := postArmed(t, f, env, bareCodex("cat "+armedReadFile, changed)); strings.Contains(got, armedReadClaim) || strings.Contains(got, armedReadFull) {
		t.Fatalf("changed evidence exposed old advice: %q", got)
	}
}

func TestArmedExactOrdinaryRuleGates(t *testing.T) {
	it := &entries.Item{Entry: &entries.Entry{Kind: "rule", Scope: []string{armedReadFile}}}
	if !armedExactOrdinaryRule(it, armedReadFile) {
		t.Fatal("exact ordinary rule rejected")
	}
	it.Entry.When = []entries.Trigger{{Type: "anti", Match: "literal", Pattern: "ledger"}}
	if armedExactOrdinaryRule(it, armedReadFile) {
		t.Fatal("typed trigger skipped")
	}
	it.Entry.When = nil
	it.Entry.Scope = []string{"src/**"}
	if armedExactOrdinaryRule(it, armedReadFile) {
		t.Fatal("broader scope accepted")
	}
}

func TestCorroborateArmedBareReadGuards(t *testing.T) {
	ok := bareCodex("cat "+armedReadFile, armedReadBody)
	listed := bareCodex("ls src; cat "+armedReadFile, armedReadListing+armedReadBody)
	f := armedReadCheckout(t)
	ev, g := armedBareGroup(f, ok)
	if got := corroborateArmedBareRead(ev, g); got != armedReadFile {
		t.Fatalf("exact cat: %q", got)
	}
	ev, g = armedBareGroup(f, listed)
	if got := corroborateArmedBareRead(ev, g); got != armedReadFile {
		t.Fatalf("listed cat: %q", got)
	}
	for _, tc := range []struct {
		name string
		edit func(*contract.Event, *group)
	}{
		{"project", func(ev *contract.Event, g *group) { g.project = "other" }},
		{"checkout", func(ev *contract.Event, g *group) { g.checkout = t.TempDir() }},
		{"agent", func(ev *contract.Event, g *group) { ev.Agent = "claude-code" }},
		{"batch", func(ev *contract.Event, g *group) { ev.Batch = []contract.Tool{ok} }},
		{"background", func(ev *contract.Event, g *group) { ev.Background = true }},
		{"cwd", func(ev *contract.Event, g *group) { ev.Cwd = filepath.ToSlash(filepath.Join(f.root, "src")) }},
	} {
		t.Run(tc.name, func(t *testing.T) {
			ev, g := armedBareGroup(f, ok)
			tc.edit(&ev, g)
			if got := corroborateArmedBareRead(ev, g); got != "" {
				t.Fatalf("%s corroborated %q", tc.name, got)
			}
		})
	}
	t.Run("symlink parent", func(t *testing.T) {
		f := armedReadCheckout(t)
		real := t.TempDir()
		for _, name := range []string{"ledger.ts", "cursor.ts", "format.ts"} {
			if err := os.WriteFile(filepath.Join(real, name), []byte(armedReadBody), 0o600); err != nil {
				t.Fatal(err)
			}
		}
		src := filepath.Join(filepath.FromSlash(f.root), "src")
		if err := os.RemoveAll(src); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(real, src); err != nil {
			t.Skip(err)
		}
		ev, g := armedBareGroup(f, ok)
		if got := corroborateArmedBareRead(ev, g); got != "" {
			t.Fatalf("symlinked parent corroborated %q", got)
		}
	})
	t.Run("wide directory", func(t *testing.T) {
		f := armedReadCheckout(t)
		for i := 0; i < 62; i++ {
			f.file(fmt.Sprintf("src/n%02d.ts", i), "x\n")
		}
		ev, g := armedBareGroup(f, listed)
		if got := corroborateArmedBareRead(ev, g); got != "" {
			t.Fatalf("wide directory corroborated %q", got)
		}
	})
}
