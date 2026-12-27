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

// TestRulePromptTellsALastingRuleFromAOneOff is the table of sentences a person
// actually types. A row is lasting when the sentence points at a practice, and
// a one-off when it points at this task. Comments mark the rows wording alone
// cannot settle; those stay quiet, because a missed nudge is cheaper than a
// nudge on "Don't commit this."
func TestRulePromptTellsALastingRuleFromAOneOff(t *testing.T) {
	ev := func(text string) contract.Event {
		return contract.Event{Kind: contract.Prompt, ProjectID: "p", SessionID: "s", Prompt: &contract.PromptIn{Text: text, Typed: true}}
	}
	lasting := []struct {
		text   string
		quote  string
		absent []string
	}{
		{"Always use pnpm.", "Always use pnpm", nil},
		{"Never use default exports.", "Never use default exports", nil},
		{"never use default exports", "never use default exports", nil},
		{"Always run npm run check before you commit.", "npm run check", nil},
		{"Never edit files under src/generated.", "src/generated", nil},
		{"Don't use any in TypeScript.", "any in TypeScript", nil},
		{"Prefer early returns over nested ifs.", "early returns", nil},
		{"pls always use the shared logger", "shared logger", nil},
		{"plz never commit .env files", ".env", nil},
		{"always format with the repo formatter before you commit", "repo formatter", nil},
		{"Don't commit lockfiles.", "lockfiles", nil},
		{"Never commit secrets.", "secrets", nil},
		{"Don't push to main.", "push to main", nil},
		{"Do not use var.", "Do not use var", nil},
		{"Use early returns instead of nested ifs.", "instead of", nil},
		{"Avoid nested ternaries.", "nested ternaries", nil},
		{"We always use tabs.", "We always use tabs", nil},
		{"We never mock the database in tests.", "mock the database", nil},
		{"We use pnpm.", "We use pnpm", nil},
		{"We use pnpm in this repo.", "We use pnpm in this repo", nil},
		// "here" is a task tie for a bare practice, not for an explicit team habit.
		{"We always use pnpm here.", "We always use pnpm here", nil},
		{"We don't use npm here.", "don't use npm", nil},
		{"We don't mock the database in tests.", "don't mock the database", nil},
		{"We do not mock the database in tests.", "do not mock the database", nil},
		{"We avoid boolean flags in public functions.", "boolean flags", nil},
		{"And we always use tabs.", "we always use tabs", nil},
		{"From now on, don't run the deploy script without a review.", "deploy script", nil},
		{"From now on, don't commit this yet.", "don't commit this yet", nil},
		{"From now on, run the linter before you commit.", "linter", nil},
		{"Remember we don't use yarn.", "don't use yarn", nil},
		{"Remember to use pnpm.", "Remember to use pnpm", nil},
		{"In this repo, don't edit generated files.", "generated files", nil},
		{"In this repo, use pnpm.", "In this repo, use pnpm", nil},
		{"In this repository, use pnpm.", "In this repository, use pnpm", nil},
		{"In this codebase, prefer early returns.", "prefer early returns", nil},
		{"Please, in this repo, use pnpm.", "use pnpm", nil},
		{"In this project, prefer composition over inheritance.", "composition", nil},
		{"As a rule, don't swallow errors.", "swallow errors", nil},
		{"Going forward, use the client in internal/http.", "internal/http", nil},
		{"Don't edit files under vendor.", "files under vendor", nil},
		{"Don't leave console.log in the code.", "console.log", nil},
		{"Don't add default exports.", "default exports", nil},
		{"Don't add nested ternaries.", "nested ternaries", nil},
		{"do not push straight to main", "straight to main", nil},
		{"Do not push to master.", "push to master", nil},
		{"Don't push to the main branch.", "main branch", nil},
		{"Never disable a lint rule without a comment that says why.", "lint rule", nil},
		{"Don't write tests that call the network.", "call the network", nil},
		{"Don't run tests that hit the network.", "hit the network", nil},
		{"Never deploy without a green build.", "green build", nil},
		{"Stop using moment for dates.", "Stop using moment", nil},
		{"You must not leave floating promises.", "floating promises", nil},
		{"Let's not use yarn anywhere in the workspace.", "not use yarn", nil},
		{"Can't use any in the public API.", "public API", nil},
		{"Make sure you always use pnpm.", "always use pnpm", nil},
		{"Just always use pnpm.", "Just always use pnpm", nil},
		{"Make sure you don't commit lockfiles.", "commit lockfiles", nil},
		{"I'll always use pnpm.", "I'll always use pnpm", nil},
		{"I never use npm.", "I never use npm", nil},
		{"I always use pnpm.", "I always use pnpm", nil},
		// Same sentence as a task note: "I'll do the install" does not cancel "don't use".
		{"Don't use npm, I'll do the install.", "Don't use npm", nil},
		{"Don't run prettier on generated files.", "generated files", nil},
		{"Don't edit src/generated/api.ts.", "src/generated", nil},
		{"Don't allow any in TypeScript.", "any in TypeScript", nil},
		{"Don't edit the generated files.", "generated files", nil},
		{"Please don't commit secrets to the tree.", "secrets", nil},
		{"Don't ever commit lockfiles.", "commit lockfiles", nil},
		{"Don't commit .env files.", ".env files", nil},
		{"Prefer named exports.", "Prefer named exports", nil},
		{"Run the linter before you push.", "before you push", nil},
		{"Make sure you run the tests before you commit.", "before you commit", nil},
		{"In this repo, run the tests before you commit.", "before you commit", nil},
		{"Always delete the branch after a merge.", "delete the branch", nil},
		// "the fix" plus a condition is a practice. "Never commit the fix." is not.
		{"Never ship the fix without a test.", "without a test", nil},
		{"Always pin actions to a full commit hash.", "commit hash", nil},
		{"Here is the rule, always use pnpm.", "always use pnpm", nil},
		{"Here: always use pnpm.", "always use pnpm", nil},
		{"Never mind, always use pnpm.", "always use pnpm", nil},
		{"I always forget, so never use a default export.", "default export", nil},
		{"Don\u2019t use any in TypeScript.", "any in TypeScript", nil},
		{
			"Add a health check. Always use the existing logger. Wire it to /health.",
			"Always use the existing logger",
			[]string{"health check", "Wire it"},
		},
		{
			"Never use any. Then add the parser.",
			"Never use any",
			[]string{"parser"},
		},
		{
			"Rename the helper in this file. Prefer const over let.",
			"Prefer const over let",
			[]string{"this file"},
		},
		{
			"Don't commit this. Always use pnpm.",
			"Always use pnpm",
			[]string{"Don't commit"},
		},
		{
			"Always use pnpm. Should we add a retry?",
			"Always use pnpm",
			[]string{"retry"},
		},
		{
			"We always use var. In the function you're writing, use a number.",
			"We always use var",
			[]string{"you're writing"},
		},
	}
	// Orders, reminders, and sentences that point at this task.
	oneOff := []string{
		"Make sure you run the tests.",
		"Don't run npm install, I'll do it.",
		"Don't commit this yet.",
		"Don't run the tests, just change the types.",
		"Add lodash to the dependencies and run the tests.",
		"Should we always use pnpm here?",
		"Always add a comment explaining this function before you finish.",
		"Never use var in the function you're writing.",
		"Never use var in the function you are writing.",
		"Make sure you don't run the migration.",
		"Don't commit this.",
		"Don't commit it.",
		"Don't commit the fix.",
		"Don't push the branch.",
		"Don't commit the files.",
		"Never mind.",
		"Never mind the whitespace.",
		"Never mind using pnpm for this install.",
		"For now, skip the slow tests.",
		"For now, always use a console log.", // "for now" beats "always"
		"Don't change this file.",
		"Update the types here.",
		"Always use pnpm here.", // "here" beats "always"
		"We use pnpm here.",     // bare "we use" plus "here" is this place, not "we always"
		"This time, leave the snapshot alone.",
		"Before you finish, run the unit tests.",
		"Put the explanation in your answer.",
		"Always put the reason in your answer.",
		"Don't push it yet.",
		"Just rename the helper and leave the tests alone.",
		"Don't run the build, I'll do that.",
		"Right now, only fix the type error.",
		"Right now don't use any.", // "right now" beats "don't use"
		"In this function, use a switch instead of ifs.",
		"Use a map here instead of a loop.",
		"Don't deploy this.",
		"Leave the formatting for now.",
		"Fix the null check in this function.",
		"Fix the null check before you commit.",
		"pls just change the return type",
		"Don't touch this change.",
		"Always pass the id into this function.",
		"Don't use it again.",
		"Always pin it to a full hash.",
		"For this file, prefer early returns.",
		"I'll run npm install once the patch is in.",
		"Don't run the tests.", // an order to skip a step, no practice object
		"Don't change the button color.",
		"Don't change the types.",
		"Don't change the button so that it matches the mock.",
		"You must run the tests.",
		"Remember to run the tests.",
		"I always forget to update the snapshot.",
		"I always forget to use pnpm.", // a confession, not "always use pnpm"
		"We use this function to parse the date.",
		"We always use this function for dates.",
		"We always commit the fix.",
		"In the function you're writing, we always use a number.",
		"Don't finish the page, just fix the type.",
		"Explain the diff in your reply.",
		"Don't revert this commit.",
		"Here's the bug, please fix the null check.",
		"Can you always explain this function?",
		"Can you run the tests.",
		"Don't push them.",
		"Make sure you run the migration before you finish.",
		"Don't fix the bug that I mentioned.",
		"Don't fix that bug.",
		"We don't need that helper.",
		"Yes, add the retry around the client call.",
		"Run the tests in this repo before you finish.",
		"Run the tests in this repo.",
		"In this repo, run the tests.",
		"In this repo, run the tests before you finish.",
		"In this repo, add a health check.",
		"Don't edit this file in this project.",
		"In this repo, don't edit this file.",
		"Don't run the tests that failed.",
		"Don't stop the server.",
		"Don\u2019t commit this.",
		"Don't finish until the tests pass.", // about finishing this task
		"Delete the files we don't need anymore.",
		"Look at the parser we don't use for this.",
		"Don't edit src/app.ts.",
		"Never commit the fix.", // "the fix" is this change; "without a test" would be a practice
		"Run the formatter.\n```\nAlways use pnpm.\nNever commit secrets.\n```\nThen commit.",
	}
	if len(lasting) < 30 || len(oneOff) < 30 {
		t.Fatalf("table too small: %d lasting, %d one-off", len(lasting), len(oneOff))
	}
	for _, c := range lasting {
		got := RulePrompt(ev(c.text))
		if !strings.Contains(got, "mex note") || !strings.Contains(got, c.quote) {
			t.Errorf("LASTING MISS %q quote %q got %q", c.text, c.quote, got)
			continue
		}
		for _, bad := range c.absent {
			if strings.Contains(got, bad) {
				t.Errorf("LASTING MISS %q also quoted %q in %q", c.text, bad, got)
			}
		}
	}
	for _, text := range oneOff {
		if got := RulePrompt(ev(text)); got != "" {
			t.Errorf("ONEOFF NUDGE %q got %q", text, got)
		}
	}
}

// A bare plural after "don't" is a class ("errors"). "the new button" is this task.
func TestRulePromptClassNotThisThing(t *testing.T) {
	ev := func(text string) contract.Event {
		return contract.Event{Kind: contract.Prompt, ProjectID: "p", SessionID: "s", Prompt: &contract.PromptIn{Text: text, Typed: true}}
	}
	got := RulePrompt(ev("Don't catch errors and ignore them."))
	if !strings.Contains(got, "mex note") || !strings.Contains(got, "catch errors") {
		t.Fatalf("class: %s", got)
	}
	if got := RulePrompt(ev("Don't add the new button.")); got != "" {
		t.Fatalf("this thing: %s", got)
	}
}
