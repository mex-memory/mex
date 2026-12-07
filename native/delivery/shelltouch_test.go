package delivery

import (
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
)

func layerRule(f *fixture) {
	f.file("core/baseline.ts", "export const baseline = 1")
	f.entry(spec{id: "mx_layer1", kind: "rule", scope: "core/**", evidence: "mined", source: "mined",
		oneLine: "`core` never imports `api`; keep the dependency one-way.",
		text:    "`core` never imports `api`; keep the dependency one-way.",
		checks:  []string{"    - kind: relation\n      role: complete\n      target: {query: imports, from: \"core/**\", to: \"api/**\"}\n      saw: {count: 0}\n      files: {core/baseline.ts: " + contentHash("export const baseline = 1") + "}\n"}})
	f.verdict("mx_layer1", "held")
	f.start("startup")
}

func shellCommand(command string) contract.Tool {
	return contract.Tool{Name: contract.ToolShell, RawName: "Bash", Input: contract.ToolInput{Command: command}}
}

func TestShellHeredocStopsTheLayerRuleOnce(t *testing.T) {
	f := newFixture(t)
	layerRule(f)
	f.file("core/deep/a.ts", "export {}\n")
	cmd := "cat > core/deep/a.ts <<'EOF'\nimport { m } from '../../api/errors.js'\nEOF\n"
	tool := shellCommand(cmd)
	r := preEdit(f, tool)
	if r.Decision != contract.Deny || !strings.Contains(r.Reason, "`core` never imports `api`") || !strings.Contains(r.Reason, "api/errors.js") {
		t.Fatalf("heredoc not stopped: %+v", r)
	}
	if r := preEdit(f, tool); r.Decision != "" {
		t.Fatalf("stopped twice: %+v", r)
	}
	ev := f.event(contract.PreTool, tool)
	if !Deliberate(f.dir, ev, currentEpoch(t, f))["mx_layer1"] {
		t.Fatal("the repeat is not recorded as deliberate")
	}
	// A heredoc that does not add the import is not stopped.
	harmless := shellCommand("cat > core/deep/a.ts <<'EOF'\nexport const n = 1\nEOF\n")
	if r := preEdit(f, harmless); r.Decision != "" {
		t.Fatalf("harmless heredoc stopped: %+v", r)
	}
}

func TestShellPowerShellLiteralStopsTheLayerRuleOnce(t *testing.T) {
	f := newFixture(t)
	f.agent = "codex"
	layerRule(f)
	f.file("core/order.js", "export {}\n")
	cmd := "Set-Content -Path core/order.js -Value \"import { warn } from '../api/errors.js'\""
	tool := contract.Tool{Name: contract.ToolShell, RawName: "command_execution", Input: contract.ToolInput{Command: cmd}}
	r := preEdit(f, tool)
	if r.Decision != contract.Deny || !strings.Contains(r.Reason, "`core` never imports `api`") {
		t.Fatalf("Set-Content not stopped: %+v", r)
	}
	if r := preEdit(f, tool); r.Decision != "" {
		t.Fatalf("stopped twice: %+v", r)
	}
	here := "Set-Content core/order.js -Value @'\nimport { warn } from '../api/errors.js'\n'@"
	g := newFixture(t)
	g.agent = "codex"
	layerRule(g)
	g.file("core/order.js", "export {}\n")
	if r := preEdit(g, contract.Tool{Name: contract.ToolShell, RawName: "command_execution", Input: contract.ToolInput{Command: here}}); r.Decision != contract.Deny {
		t.Fatalf("here-string not stopped: %+v", r)
	}
}

func TestShellReadReleasesAnchoredRule(t *testing.T) {
	arm := func(t *testing.T, agent string) (*fixture, Environment) {
		t.Helper()
		f := rescueFixture(t)
		f.agent = agent
		f.entry(spec{id: "mx_anchor1", kind: "rule", scope: "src/**", oneLine: "Keep the shared pool alive."})
		plantIndex(t, f, map[string][]plantedSymbol{"src/pool.ts": {{"makeWidget", "function", 1, 1}}})
		indexedSource(t, f, "src/pool.ts", "function makeWidget() {}\n")
		f.file("src/other.ts", "x")
		env := f.env()
		env.Surfaces = `{"prompt-anchor":"on"}`
		ev := f.event(contract.Prompt)
		ev.Prompt = &contract.PromptIn{Typed: true, Text: "Investigate makeWidget"}
		reply, err := Handle(ev, env)
		if err != nil || strings.Contains(reply.Context, "shared pool") {
			t.Fatal(reply, err)
		}
		return f, env
	}
	kind := func(agent string) contract.Kind {
		if agent == "claude-code" {
			return contract.PostToolBatch
		}
		return contract.PostTool
	}
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent+" negatives", func(t *testing.T) {
			f, env := arm(t, agent)
			for _, cmd := range []string{
				"cat src/pool.ts > /dev/null",
				"grep -r makeWidget .",
				"git show HEAD:src/pool.ts",
				"echo src/pool.ts",
				"echo hello",
				"rg -n makeWidget src",
			} {
				reply, err := Handle(f.event(kind(agent), shell(cmd, "out", true)), env)
				if err != nil || strings.Contains(reply.Context, "shared pool") {
					t.Fatalf("%s released the rule: %q %v", cmd, reply.Context, err)
				}
			}
		})
		t.Run(agent+" reads", func(t *testing.T) {
			reads := []string{
				"cat src/pool.ts src/other.ts",
				"cat src/pool.ts 2>/dev/null",
				"Get-Content src/pool.ts; Get-Content src/other.ts",
				"rg -n makeWidget src/pool.ts",
				"git grep -n makeWidget -- src/pool.ts",
				"less src/pool.ts",
			}
			for _, cmd := range reads {
				f, env := arm(t, agent)
				reply, err := Handle(f.event(kind(agent), shell(cmd, "function makeWidget() {}", true)), env)
				if err != nil || !strings.Contains(reply.Context, "shared pool") {
					t.Fatalf("%s did not release: %q %v", cmd, reply.Context, err)
				}
			}
		})
	}
}

func TestBlindShellWriteCaughtAfterwards(t *testing.T) {
	f := newFixture(t)
	layerRule(f)
	root := filepath.FromSlash(f.root)
	git := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=mex", "GIT_AUTHOR_EMAIL=dev@example.com", "GIT_COMMITTER_NAME=mex", "GIT_COMMITTER_EMAIL=dev@example.com")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	git("init")
	git("config", "core.autocrlf", "false")
	f.file("core/order.js", "export function find() { return 1 }\n")
	git("add", "core/order.js")
	git("commit", "-m", "base")
	f.file("core/order.js", "import { warn } from '../api/errors.js'\nexport function find() { return 1 }\n")
	f.now = time.Now().Add(time.Minute)
	cmd := "node -e \"const fs=require('fs');const p='core/order.js';fs.writeFileSync(p, fs.readFileSync(p,'utf8'))\""
	out := f.send(f.event(contract.PostToolBatch, shell(cmd, "ok", true)))
	if !strings.Contains(out, "never imports") {
		t.Fatalf("blind write not caught: %q", out)
	}
	// The import was already in the committed file; a later comment edit is
	// not a new core -> api import.
	g := newFixture(t)
	layerRule(g)
	groot := filepath.FromSlash(g.root)
	ggit := func(args ...string) {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = groot
		cmd.Env = append(os.Environ(), "GIT_AUTHOR_NAME=mex", "GIT_AUTHOR_EMAIL=dev@example.com", "GIT_COMMITTER_NAME=mex", "GIT_COMMITTER_EMAIL=dev@example.com")
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %v: %v\n%s", args, err, out)
		}
	}
	ggit("init")
	ggit("config", "core.autocrlf", "false")
	g.file("core/order.js", "import { warn } from '../api/errors.js'\nexport function find() { return 1 }\n")
	ggit("add", "core/order.js")
	ggit("commit", "-m", "base")
	g.file("core/order.js", "import { warn } from '../api/errors.js'\nexport function find() { return 2 }\n")
	g.now = time.Now().Add(time.Minute)
	again := g.send(g.event(contract.PostToolBatch, shell(cmd, "ok", true)))
	if strings.Contains(again, "is added") {
		t.Fatalf("an import already in the file was treated as new: %q", again)
	}
}

func TestShellTouchTiming(t *testing.T) {
	f := newFixture(t)
	f.start("startup")
	var longRead strings.Builder
	longRead.WriteString("echo ")
	for longRead.Len() < 40000 {
		longRead.WriteString("hello ")
	}
	var longWrite strings.Builder
	longWrite.WriteString("cat > core/a.js <<'EOF'\n")
	for longWrite.Len() < 40000 {
		longWrite.WriteString("export const x = 1\n")
	}
	longWrite.WriteString("EOF\n")
	f.file("core/a.js", "export {}\n")
	measure := func(kind contract.Kind, command string) (p50, p95 time.Duration) {
		t.Helper()
		var samples []time.Duration
		for i := 0; i < 40; i++ {
			ev := f.event(kind, shell(command, "ok", true))
			start := time.Now()
			if kind == contract.PreTool {
				ev.Tool.Output = nil
				_ = SpeedBump(ev, f.env())
			} else if _, err := Handle(ev, f.env()); err != nil {
				t.Fatal(err)
			}
			if i >= 5 {
				samples = append(samples, time.Since(start))
			}
		}
		sortTimes(samples)
		return samples[len(samples)/2], samples[len(samples)*95/100]
	}
	// Claude Code sends the moment on PostToolBatch. Codex sends it on
	// PostToolUse. PreToolUse is the speed bump for both.
	rp50, rp95 := measure(contract.PreTool, longRead.String())
	pp50, pp95 := measure(contract.PostToolBatch, longRead.String())
	wp50, wp95 := measure(contract.PreTool, longWrite.String())
	op50, op95 := measure(contract.PostToolBatch, longWrite.String())
	f.agent = "codex"
	cp50, cp95 := measure(contract.PostTool, longRead.String())
	dp50, dp95 := measure(contract.PostTool, longWrite.String())
	t.Logf("long read  pre  p50=%s p95=%s", rp50, rp95)
	t.Logf("long read  post p50=%s p95=%s", pp50, pp95)
	t.Logf("long write pre  p50=%s p95=%s", wp50, wp95)
	t.Logf("long write post p50=%s p95=%s", op50, op95)
	t.Logf("codex read  post p50=%s p95=%s", cp50, cp95)
	t.Logf("codex write post p50=%s p95=%s", dp50, dp95)
	// A read does not start git. Git on this machine is about 160ms; a
	// parse of a long command has to stay well under that.
	if rp95 > 500*time.Millisecond || pp95 > 500*time.Millisecond || cp95 > 500*time.Millisecond {
		t.Fatalf("read-only hook called something as slow as git: pre %s batch %s post %s", rp95, pp95, cp95)
	}
}

func sortTimes(s []time.Duration) {
	for i := 1; i < len(s); i++ {
		for j := i; j > 0 && s[j] < s[j-1]; j-- {
			s[j], s[j-1] = s[j-1], s[j]
		}
	}
}
