package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

func TestRulePromptQuotesARuleStatedInPassing(t *testing.T) {
	ev := func(text string) contract.Event {
		return contract.Event{Kind: contract.Prompt, ProjectID: "p", SessionID: "s", Prompt: &contract.PromptIn{Text: text, Typed: true}}
	}
	line := RulePrompt(ev("We always use pnpm in this repo, never npm or yarn. Add lodash 4.17.21 to the dependencies."))
	if !strings.Contains(line, `the person said "We always use pnpm in this repo, never npm or yarn"`) || !strings.Contains(line, "mex note") {
		t.Fatal(line)
	}
	if strings.Contains(line, "lodash") {
		t.Fatal(line)
	}
	for _, text := range []string{
		"Don't commit lockfiles.",
		"Never commit secrets.",
		"Don't push to main.",
		"From now on, don't run the deploy script without a review.",
		"Remember we don't use yarn.",
		"In this repo, don't edit generated files.",
		"From now on, don't commit this yet.",
	} {
		got := RulePrompt(ev(text))
		if !strings.Contains(got, "mex note") || !strings.Contains(got, strings.TrimRight(text, ".")) {
			t.Fatalf("%q: %s", text, got)
		}
	}
	for _, quiet := range []string{
		"Add lodash to the dependencies and run the tests.", // a task, no rule
		"Should we always use pnpm here?",                   // a question
		"mex note: we always use pnpm",                      // the typed form saves itself
		"Run this:\n```\nnever_called()\n```",               // code is not a statement
		"Never mind.",                                       // too short to be a rule
		"Always add a comment explaining this function before you finish.",
		"Never use var in the function you're writing.",
		"Make sure you run the tests.",
		"Make sure you don't run the migration.",
		"Don't run the tests, just change the types.",
		"Don't run npm install, I'll do it.",
		"Don't commit this yet.",
		"Don't commit this.",
	} {
		if got := RulePrompt(ev(quiet)); got != "" {
			t.Fatalf("%q: %s", quiet, got)
		}
	}
	off := ev("We always use pnpm in this repo.")
	off.ProjectID = ""
	if RulePrompt(off) != "" {
		t.Fatal("a repo with MEX off got the nudge")
	}
	machine := ev("We always use pnpm in this repo.")
	machine.Prompt.Typed = false
	if RulePrompt(machine) != "" {
		t.Fatal("a machine prompt got the nudge")
	}
}
