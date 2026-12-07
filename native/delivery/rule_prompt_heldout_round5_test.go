package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

// TestRulePromptHeldOutRound5 is a fourth set, written against the round-4
// matcher. The sentences are recurring events, naming habits, repo facts,
// universal subjects and objects, duties, paths, branch policy, and
// "leave alone", plus the this-task choices those shapes must not catch.
// A lasting row must be quoted. A one-off must stay quiet.
func TestRulePromptHeldOutRound5(t *testing.T) {
	ev := func(text string) contract.Event {
		return contract.Event{Kind: contract.Prompt, ProjectID: "p", SessionID: "s", Prompt: &contract.PromptIn{Text: text, Typed: true}}
	}
	lasting := []struct {
		text   string
		quote  string
		absent []string
	}{
		// A practice tied to a recurring event. The verb is open.
		// "the null check" is this task; a bare kind is not.
		{"Squash commits before merging to main.", "before merging", nil},
		{"Rebase onto trunk before you push.", "before you push", nil},
		{"Write release notes when releasing.", "when releasing", nil},
		{"Bump the version when you release.", "when you release", nil},
		{"Sign commits before a deploy.", "before a deploy", nil},
		{"Add a test before you commit.", "before you commit", nil},
		{"Before merging to main, squash commits.", "squash commits", nil},
		{"After publishing, tag the release.", "tag the release", nil},
		{"The CI runs before merging.", "before merging", nil},
		{"Check licenses before a release.", "before a release", nil},
		// A naming verb and a general object. The name after it can be new.
		{"Prefix feature branches with feat/.", "feat/", nil},
		{"Suffix migration files with the date.", "migration files", nil},
		{"Label metrics with the service name.", "service name", nil},
		{"Name worker queues with the environment.", "worker queues", nil},
		{"Title pull requests with the ticket id.", "ticket id", nil},
		{"Call public routes with /v1/.", "/v1/", nil},
		{"Prefix a branch with feat/.", "feat/", nil},
		// "our X" / "the X" stating how the system represents something.
		{"Our API returns errors as RFC 7807 problem details.", "RFC 7807", nil},
		{"The gateway exposes faults as problem documents.", "problem documents", nil},
		{"Our client encodes timestamps as unix milliseconds.", "unix milliseconds", nil},
		{"Our schema names columns as snake_case.", "snake_case", nil},
		{"The storage layer stores keys as strings.", "keys as strings", nil},
		// each / every / all as the subject of a standing property.
		{"Each service owns its own migrations.", "its own migrations", nil},
		{"Every package keeps its own lockfile.", "own lockfile", nil},
		{"All workers publish their own metrics.", "their own metrics", nil},
		{"Each handler validates its input.", "validates its input", nil},
		{"All ids are uuids.", "are uuids", nil},
		{"Every handler must reject an empty body.", "empty body", nil},
		// every / each in the object, not only "every commit".
		{"Wrap every external call in a timeout.", "every external call", nil},
		{"Bound every query with a limit.", "every query", nil},
		{"Validate every request in the gateway.", "every request", nil},
		{"Timeout every remote call.", "every remote call", nil},
		{"Guard every outbound call with a deadline.", "outbound call", nil},
		// must / should / need to be on a general plural subject.
		{"Background jobs must be idempotent.", "must be idempotent", nil},
		{"Handlers should be stateless.", "should be stateless", nil},
		{"Migrations need to be backward compatible.", "backward compatible", nil},
		{"Workers have to be restartable.", "have to be restartable", nil},
		{"Side effects must not be hidden.", "must not be hidden", nil},
		// A fact that names a repo path. A dot inside the path stays.
		{"The design tokens come from packages/theme.", "packages/theme", nil},
		{"Schemas live in proto/public.", "proto/public", nil},
		{"Constants belong in internal/constants.", "internal/constants", nil},
		{"Handlers are imported from packages/legacy.", "packages/legacy", nil},
		{"The schema lives in proto/api.proto.", "proto/api.proto", nil},
		// A deploy or release that names a branch, with words in between.
		{"Staging deploys happen automatically from the develop branch.", "develop branch", nil},
		{"Nightly builds happen from the develop branch.", "develop branch", nil},
		{"Releases go out from the release branch.", "release branch", nil},
		{"Builds are cut from main.", "from main", nil},
		// Branch policy. The lead-in is the same family as FYI; the fact is the policy.
		{"heads up: main is protected, open a PR", "main is protected", nil},
		{"FYI: main is protected.", "main is protected", nil},
		{"btw: the develop branch is locked.", "develop branch", nil},
		{"The release branch requires a pull request.", "pull request", nil},
		{"PS: master requires reviews.", "requires reviews", nil},
		{"The default branch is protected.", "default branch", nil},
		// leave / let X alone when X is a place or a preserved kind.
		{"Leave the legacy folder alone.", "legacy folder", nil},
		{"Leave deprecated modules alone.", "deprecated modules", nil},
		{"Let the vendor tree alone.", "vendor tree", nil},
		{"Leave generated output alone.", "generated output", nil},
		{"Leave legacy code alone.", "legacy code", nil},
		// A relative "that" is not a pointer at this task.
		{"Don't write handlers that swallow panics.", "swallow panics", nil},
		{
			"Add the retry. Squash commits before merging to main. Then push.",
			"before merging",
			[]string{"Add the retry", "Then push"},
		},
		{
			"Rename the helper. Leave the legacy folder alone. Then stop.",
			"legacy folder",
			[]string{"Rename the helper", "Then stop"},
		},
		{
			"Fix the null check. Our API returns errors as RFC 7807 problem details.",
			"RFC 7807",
			[]string{"null check"},
		},
	}
	oneOff := []string{
		// A demonstrative points at this task. A relative "that" does not.
		"Avoid the extra allocation in that loop.",
		"Avoid that buffer.",
		"Prefer that approach for the helper.",
		"Never edit those files.",
		"Always keep a copy in these handlers.",
		"Always wrap that call in a timeout.",
		"Don't reuse that buffer.",
		// An ordinal or an option letter is this choice, not a practice.
		"Prefer the second option.",
		"Prefer option B.",
		"Prefer option b.",
		"Always use the first approach.",
		"Prefer the third one.",
		"Always keep the latter.",
		"Always take choice C.",
		// The same event, tied to this task.
		"Fix the null check before merging.",
		"Fix the race before you push.",
		"Squash this commit before merging.",
		"Rename the helper before you push.",
		"The log shows a failure before merging.",
		"Look at the code before merging.",
		"Read the notes before you push.",
		"Update the code before you push.",
		// Naming this thing, or "call" that is not a name.
		"Prefix the branch with feat/.",
		"Prefix this branch with feat/.",
		"Name this file with the ticket.",
		"Name the test file with spec.",
		"Call me with the result.",
		"Call customers with an update.",
		// "our X" that is this run, not a representation.
		"Our build is broken.",
		"Our tests failed.",
		"Our button is blue.",
		"Our API returns this error.",
		// each / every that is not a standing subject or object.
		"Check each error in the log.",
		"Read every line.",
		"Show every build log.",
		"Format every file in the diff.",
		"All tests passed.",
		"Every line is wrong.",
		"Each error is fatal.",
		"All test files failed badly.",
		"Each time you save, stop.",
		"Every build log shows a failure.",
		// A modal on this task, or a status, not a duty.
		"The tests must be fixed.",
		"You must run the tests.",
		"The bug must be fixed.",
		"Jobs must be green.",
		// A path that is this failure, or an order to touch a path.
		"The error comes from src/app.ts.",
		"The panic comes from the parser.",
		"Fix the bug in packages/theme.",
		// This branch, or a lead-in with no fact.
		"The branch is protected.",
		"The branch is ready.",
		"The release branch is ready.",
		"heads up: fix the null check.",
		"heads up: the button is blue.",
		"Deploy from this branch.",
		// leave alone this task's files.
		"Leave the tests alone.",
		"Just rename the helper and leave the tests alone.",
		"Leave that folder alone.",
		"Leave the new folder alone.",
		"This time, leave the snapshot alone.",
		"Leave the helper alone.",
	}
	if len(lasting) < 40 || len(oneOff) < 40 {
		t.Fatalf("round-5 set is %d lasting and %d one-off", len(lasting), len(oneOff))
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
		if !strings.Contains(got, "do nothing") {
			t.Errorf("WORDING %q got %q", c.text, got)
		}
	}
	for _, text := range oneOff {
		if got := RulePrompt(ev(text)); got != "" {
			t.Errorf("ONEOFF NUDGE %q got %q", text, got)
		}
	}
}
