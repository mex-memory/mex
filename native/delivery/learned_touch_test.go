package delivery

import (
	"strings"
	"testing"
)

func TestLearnedReadRequiresCompletedTool(t *testing.T) {
	for _, kind := range []string{"interrupted", "background", "no result", "unknown shell exit", "interrupted edit", "failed edit"} {
		t.Run(kind, func(t *testing.T) {
			f := newFixture(t)
			if kind == "unknown shell exit" {
				f.agent = "codex"
			}
			p := f.file("src/a.ts", "let a = 1")
			const line = "Keep adapter errors structured."
			f.heldLearned(spec{id: "mx_review1", kind: "rule", scope: "src/**", source: "review", evidence: "review", producer: "learn-deeper", oneLine: line})
			f.start("startup")
			call := read(p, "")
			switch kind {
			case "interrupted":
				call.Output.Interrupted = true
			case "background":
				call.Output.Background = true
			case "no result":
				call.Output = nil
			case "unknown shell exit":
				call = shell("cat src/a.ts", "missing file", true)
				call.Output.ExitCode = nil
			case "interrupted edit":
				call = edit(p, "x")
				call.Output.Interrupted = true
			case "failed edit":
				call = edit(p, "x")
				call.Output.OK = false
			}
			if got := f.send(f.event(postKind(f.agent), call)); strings.Contains(got, line) {
				t.Errorf("incomplete tool consumed advice: %s", got)
			}
			success := read(p, "let a = 1")
			if f.agent == "codex" {
				success = shell("cat src/a.ts", "Exit code: 0\nlet a = 1", true)
			}
			if got := f.send(f.event(postKind(f.agent), success)); !strings.Contains(got, line) {
				t.Errorf("successful read missed advice: %s", got)
			}
		})
	}
}
