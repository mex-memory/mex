package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

func TestRequestedTestDocTrial(t *testing.T) {
	const subject = "When testing `leaseExpiry` with simulated time, stub the monotonic clock."
	const request = "Add a deterministic test for leaseExpiry with simulated time."
	const source = "test('leaseExpiry', () => { run(leaseExpiry); });"
	if testRead >= linkedRead {
		t.Fatal("test hint overlaps linked scope hints")
	}
	for _, agent := range []string{"claude-code", "codex"} {
		for _, tc := range []struct {
			key, file, task, body string
			want                  bool
		}{
			{"named", "test.js", request, source, true},
			{"suite", "lease.test.ts", request, source, true},
			{"ordinary-source", "lease.js", request, source, false},
			{"no-runner", "test.js", request, "const x = leaseExpiry;", false},
			{"manual", "tests/readme.md", request, source, false},
			{"other-symbol", "lease.test.ts", request, "test('other', () => run(otherExpiry));", false},
			{"negative", "lease.test.ts", "Do not add tests for leaseExpiry with simulated time.", source, false},
			{"other-test", "lease.test.ts", "Add tests for a different API with simulated time.", source, false},
			{"implementation", "lease.test.ts", "Optimize leaseExpiry with simulated time.", source, false},
			{"different-condition", "lease.test.ts", "Add tests for leaseExpiry with live time.", source, false},
			{"prefix-condition", "lease.test.ts", "Add tests for leaseExpiry with simulated timers.", source, false},
			{"unrelated constraints", "lease.test.ts", request + " Reject without waiting. Keep it isolated, with no real sleeps. Do not inspect parent directories.", source, true},
			{"negated qualifier", "lease.test.ts", request + " Avoid simulated time.", source, false},
			{"retraction", "lease.test.ts", request + " Do not do that.", source, false},
			{"unchanged later", "lease.test.ts", request + " Leave the tests unchanged.", source, false},
			{"separate-request", "lease.test.ts", "Tune leaseExpiry. Add a test for delays with simulated time.", source, false},
			{"no-question", "lease.test.ts", "", source, false},
		} {
			t.Run(agent+"/"+tc.key, func(t *testing.T) {
				f := newFixture(t)
				f.agent = agent
				file := f.file(tc.file, tc.body)
				f.heldLearned(spec{id: "mx_timing", kind: "rule", scope: "**", level: "personal", source: "docs", sourceQuote: "Stub the monotonic clock.", ref: "docs/testing.md", evidence: "docs", label: "Learned, trial. Learned from docs/testing.md", producer: "learn-deeper", oneLine: subject})
				f.start("startup")
				if tc.task != "" {
					f.task(tc.task)
				}
				tool := read(file, tc.body)
				if agent == "codex" {
					tool = shell("cat "+tc.file, tc.body, true)
				}
				got := f.send(f.event(postKind(agent), tool))
				if strings.Contains(got, subject) != tc.want {
					t.Fatalf("read=%q", got)
				}
				if got := f.send(f.event(postKind(agent), edit(file, "run(leaseExpiry);"))); strings.Contains(got, subject) {
					t.Fatalf("unexpected edit: %q", got)
				}
				if got := f.send(f.event(contract.Stop)); strings.Contains(got, subject) {
					t.Fatalf("unexpected Stop: %q", got)
				}
			})
		}
	}
}

func TestRequestedTestReadBoundaries(t *testing.T) {
	const file = "samples/example_test.go"
	out := contract.ToolOutput{Text: "func TestProfile(t *testing.T) { profileLimits() }", OK: true}
	view := toolView{name: contract.ToolRead, rel: file, output: &out}
	if !readsTest(view, "profileLimits") {
		t.Fatal("missing exact test symbol")
	}
	if readsTest(view, "profileLimit") {
		t.Fatal("prefix match")
	}
	for _, changed := range []toolView{
		{name: contract.ToolEdit, rel: file, output: &out},
		{name: contract.ToolRead, rel: file, output: &out, failed: true},
		{name: contract.ToolRead, rel: file, output: &out, subagent: true},
		{name: contract.ToolRead, rel: file, output: &out, unconfirmedShell: true},
		{name: contract.ToolRead, rel: file, output: &contract.ToolOutput{Text: out.Text, OK: true, Interrupted: true}},
		{name: contract.ToolRead, rel: file, output: &contract.ToolOutput{Text: out.Text, OK: true, Background: true}},
	} {
		if readsTest(changed, "profileLimits") {
			t.Fatal("unverified read")
		}
	}
}
