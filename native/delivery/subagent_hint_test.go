package delivery

import (
	"strings"
	"testing"
	"time"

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
