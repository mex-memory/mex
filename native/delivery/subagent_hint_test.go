package delivery

import (
	"encoding/json"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/adapter/claude"
	"github.com/mex-memory/mex/native/internal/contract"
)

func changesetProcedure(f *fixture) {
	f.file(".changeset/config.json", "{}\n")
	f.entry(spec{
		id: "mx_changeset1", kind: "procedure", scope: "packages/api/**", evidence: "mined",
		source: "config", ref: ".changeset/config.json", producer: "code-facts", label: "from .changeset/config.json",
		// As repo setup writes it: the line says what the repo does, the text
		// which file to add and when.
		oneLine: "This repo adds a changeset for changes there",
		text:    "Changes under the packages need a changeset. Add one matching `.changeset/*.md` in the same turn.",
		when:    []string{"file:.changeset/*.md"},
		checks: []string{`    - kind: source
      role: complete
      target: {file: ".changeset/config.json"}
      saw: {hash: "sha256:44136fa355b3678a1146ad16f7e8649e94fb4fc21fe77e8310c060f61caaff8a"}
      files: {}
`},
	})
	f.verdict("mx_changeset1", held)
}

// M2: the changeset hint reached no subagent. A subagent gets no prompt that
// could arm it, and Stop checks the main agent only after the subagent is
// done, so the subagent gets a required follow-up at its first edit in the
// area, once. It gets the whole text, which names the file to add: in a live
// run the one line alone ("This repo adds a changeset for changes there") left
// a subagent without a changeset.
func TestSubagentGetsTheRequiredFollowUpAtItsEdit(t *testing.T) {
	const want = "Add one matching `.changeset/*.md` in the same turn."
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			changesetProcedure(f)
			p := f.file("packages/api/src/x.ts", "x\n")
			f.start("startup")
			kind := contract.PostTool
			if agent == "claude-code" {
				kind = contract.PostToolBatch
			}
			// The main agent keeps the Stop check: no hint at every edit.
			if got := f.send(f.event(kind, edit(p, "y"))); strings.Contains(got, "changeset for changes there") || strings.Contains(got, want) {
				t.Fatalf("the main agent got the follow-up at an edit:\n%s", got)
			}
			f.agentID = "a92f9967819918727"
			f.send(f.event(contract.SubagentStart))
			mustHave(t, f.send(f.event(kind, edit(p, "z"))), want)
			if again := f.send(f.event(kind, edit(p, "w"))); strings.Contains(again, "changeset") {
				t.Fatalf("the subagent got it twice:\n%s", again)
			}
		})
	}
}

// A subagent that changes the area with a shell command (`sed -i`, a
// redirect, a generator) gets the same follow-up as at an Edit: whole and
// once. The main agent keeps the Stop check alone, and a read changes nothing.
func TestSubagentGetsTheFollowUpAfterAShellWrite(t *testing.T) {
	const want = "Add one matching `.changeset/*.md` in the same turn."
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			changesetProcedure(f)
			plantIndex(t, f, map[string][]plantedSymbol{"packages/api/src/x.ts": nil, "packages/api/src/y.ts": nil})
			f.start("startup")
			kind := contract.PostTool
			if agent == "claude-code" {
				kind = contract.PostToolBatch
			}
			scriptWrote(t, f, "packages/api/src/x.ts", "x2\n", time.Now())
			if got := f.send(f.event(kind, shell("sed -i 's/x/x2/' packages/api/src/x.ts", "", true))); strings.Contains(got, "changeset") {
				t.Fatalf("the main agent got the follow-up at a shell write:\n%s", got)
			}
			f.agentID = "a92f9967819918727"
			f.send(f.event(contract.SubagentStart))
			if got := f.send(f.event(kind, shell("cat packages/api/src/x.ts", "x2", true))); strings.Contains(got, "changeset") {
				t.Fatalf("a read brought the follow-up:\n%s", got)
			}
			scriptWrote(t, f, "packages/api/src/x.ts", "x3\n", time.Now())
			mustHave(t, f.send(f.event(kind, shell("node scripts/gen.mjs > packages/api/src/x.ts", "", true))), want)
			scriptWrote(t, f, "packages/api/src/y.ts", "y2\n", time.Now())
			if again := f.send(f.event(kind, shell("sed -i 's/y/y2/' packages/api/src/y.ts", "", true))); strings.Contains(again, "changeset") {
				t.Fatalf("the subagent got it twice:\n%s", again)
			}
			p := f.file("packages/api/src/y.ts", "y3\n")
			if again := f.send(f.event(kind, edit(p, "y3"))); strings.Contains(again, "changeset") {
				t.Fatalf("the subagent got it again at an Edit:\n%s", again)
			}
		})
	}
}

// subagentBatch is a subagent's PostToolBatch as Claude Code 2.1.340 sends it:
// the batch carries agent_id and agent_type, and each call's tool_response is
// the text the model saw.
func subagentBatch(t *testing.T, f *fixture, calls ...map[string]any) contract.Event {
	t.Helper()
	raw, err := json.Marshal(map[string]any{
		"session_id": f.session, "transcript_path": filepath.Join(f.home, "transcript.jsonl"), "cwd": filepath.FromSlash(f.root),
		"prompt_id": "c41f0b2e-7d8a-4f61-9b3c-5e2a1d0f9c87", "permission_mode": "default", "agent_id": f.agentID,
		"agent_type": "general-purpose", "hook_event_name": "PostToolBatch", "tool_calls": calls,
	})
	if err != nil {
		t.Fatal(err)
	}
	ev, err := claude.Profile{}.Parse("PostToolBatch", raw)
	if err != nil {
		t.Fatal(err)
	}
	ev.ProjectID, ev.Checkout = f.project, f.root
	return ev
}

func bashCall(id, command, out string) map[string]any {
	return map[string]any{"tool_name": "Bash", "tool_input": map[string]any{"command": command, "description": "Run the tests"}, "tool_use_id": id, "tool_response": out}
}

// In a live run the subagent ran the tests first and got the repo's test
// recipe. Its later edit in the area then batched the edit with another test
// run, and the follow-up was held back: a subagent's epoch is 600 tokens and
// its main lane 60, so the recipe's 29 left no room for the follow-up's 51.
// The follow-up is the subagent's only chance to hear about the file to add,
// so no earlier hint may crowd it out.
func TestSubagentFollowUpIsNotCrowdedOutByAnEarlierHint(t *testing.T) {
	const want = "Add one matching `.changeset/*.md` in the same turn."
	editCall := func(f *fixture, p string) map[string]any {
		return map[string]any{"tool_name": "Edit", "tool_input": map[string]any{"replace_all": false, "file_path": filepath.FromSlash(p), "old_string": "x", "new_string": "y"},
			"tool_use_id": "toolu_01FW4W2TBayx3GR9A4Lr8DE7", "tool_response": "The file " + filepath.FromSlash(p) + " has been updated successfully."}
	}
	shellCall := func(f *fixture, p string) map[string]any {
		scriptWrote(t, f, "packages/api/src/x.ts", "y\n", time.Now())
		return bashCall("toolu_01Q2c8sXbZ4nLm7Rk3VtYw9e", "sed -i 's/x/y/' packages/api/src/x.ts", "")
	}
	for name, change := range map[string]func(*fixture, string) map[string]any{"edit": editCall, "shell write": shellCall} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			changesetProcedure(f)
			f.entry(spec{id: "mx_recipe", kind: "recipe", scope: "**", source: "config", ref: "package.json", producer: "setup-recipe", label: "from package.json", evidence: "docs", text: "Tests: `npm run test`", oneLine: "Tests: `npm run test`", checks: []string{commandCheck("npm run test", "test")}})
			f.file("package.json", `{"scripts":{"test":"node --test"}}`)
			p := f.file("packages/api/src/x.ts", "x\n")
			plantIndex(t, f, map[string][]plantedSymbol{"packages/api/src/x.ts": nil})
			f.start("startup")
			f.agentID = "a0b08da354ba8caae"
			f.send(f.event(contract.SubagentStart))
			mustHave(t, f.send(subagentBatch(t, f, bashCall("toolu_01JkvnsEWyfnroUYLcdgMDH2", "cat .changeset/config.json; npm test 2>&1 | tail -25", "{}\nok 1 - clamp\n# pass 1"))), "npm run test")
			got := f.send(subagentBatch(t, f, change(f, p), bashCall("toolu_01USL7PgtKYCTMh36FFNLih6", "npm run test 2>&1 | tail -15", "ok 1 - clamp\n# pass 1")))
			mustHave(t, got, want)
			if strings.Contains(got, "npm run test") {
				t.Fatalf("the recipe came again with the follow-up:\n%s", got)
			}
		})
	}
}
