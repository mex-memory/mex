package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

// TestRulePromptHeldOut is a fresh set, written before the round-3 matcher.
// The sentences use other verbs, objects, lengths, and tones than the fitted
// table, and they include facts. A lasting row must be quoted. A one-off must
// stay quiet, including when the same practice is tied to this task.
func TestRulePromptHeldOut(t *testing.T) {
	ev := func(text string) contract.Event {
		return contract.Event{Kind: contract.Prompt, ProjectID: "p", SessionID: "s", Prompt: &contract.PromptIn{Text: text, Typed: true}}
	}
	lasting := []struct {
		text   string
		quote  string
		absent []string
	}{
		{"Balances are stored as integer cents.", "stored as", nil},
		{"The admin port is 8080.", "8080", nil},
		{"Prod deploys from the release branch.", "release branch", nil},
		{"Remember: money is stored as integer cents.", "integer cents", nil},
		{"Note: the worker pool size is 32.", "is 32", nil},
		{"FYI: nightly builds ship from the release branch.", "ship from", nil},
		{"Shipping prices in core/shipping.js are stored as euro cents.", "shipping.js", nil},
		{
			"Add the column. The billing quantity is measured in integer cents. Then backfill.",
			"measured in",
			[]string{"backfill", "Add the column"},
		},
		{"Use pnpm, not npm.", "not npm", nil},
		{"Keep functions under 50 lines.", "under 50", nil},
		{"Use snake_case for database columns.", "database columns", nil},
		{"Put new screens in the ui folder.", "ui folder", nil},
		{"Write fresh adapters in internal/adapters.", "internal/adapters", nil},
		{"Name environment variables in screaming snake case.", "screaming snake case", nil},
		{"Store durations as whole milliseconds.", "whole milliseconds", nil},
		{"Place shared hooks in the hooks folder.", "hooks folder", nil},
		{"Leave generated output under the gen tree.", "gen tree", nil},
		{"Please keep modules under 400 lines.", "under 400", nil},
		{"Format SQL identifiers in snake_case.", "snake_case", nil},
		{"Save feature flags as booleans in the config table.", "feature flags", nil},
		{"Don't import from api inside core.", "inside core", nil},
		{"Don\u2019t touch the vendor folder.", "vendor folder", nil},
		{"Don't add new dependencies without asking me.", "without asking", nil},
		{"Don't mock the database in integration tests.", "integration tests", nil},
		{"Don't call the network from unit tests.", "unit tests", nil},
		{"Don't read credentials from the deploy tree.", "deploy tree", nil},
		{"Don't put business logic in the view layer.", "view layer", nil},
		{"Don't open a transaction inside a loop.", "inside a loop", nil},
		{"Don't swallow panics inside library handlers.", "library handlers", nil},
		{"Don't hardcode the tenant id in shared packages.", "shared packages", nil},
		{"Going forward, put new components in src/ui.", "src/ui", nil},
		{"From now on, keep handlers under 80 lines.", "under 80", nil},
		{"As a rule, store prices as integer cents.", "integer cents", nil},
		{"In future, write migrations in the migrations folder.", "migrations folder", nil},
		{"Hey, use tabs for Go files.", "tabs for", nil},
		{"Quick one: don't log emails in the api layer.", "api layer", nil},
		{"Remember: the cache ttl is 900.", "is 900", nil},
		{"Columns for money use integer cents, not floats.", "not floats", nil},
		{"Pin workflow actions to a full sha, not a tag.", "not a tag", nil},
		{"Never log raw cards in the gateway.", "raw cards", nil},
	}
	oneOff := []string{
		"Always check the null case in the function you're fixing.",
		"Never use the staging DB for this run.",
		"Use a switch in the function you're rewriting.",
		"Don't rename the helper you're extracting.",
		"Keep the comment in the method you're editing.",
		"For this migration, store the flag as an integer.",
		"For this run, don't mock the database.",
		"Put the new field on this struct.",
		"Write the explanation in your answer.",
		"Name this variable more clearly before you finish.",
		"Store the intermediate total here.",
		"Don't import that helper into this file.",
		"Don't touch the vendor folder yet.",
		"Use snake_case for this column.",
		"Keep this function under 50 lines.",
		"Remember: fix the null check in this function.",
		"Note: the failing test is 404.",
		"The error code is 500 for this request.",
		"Prod deploys from the release branch for this hotfix.",
		"Don't add the dependency, I'll do it.",
		"Don't run the linter, just save the file.",
		"Change the copy on the button.",
		"Add the retry around the client call.",
		"Make sure you restart the server.",
		"Remember to bump the version number.",
		"Right now, keep the old parser.",
		"For now, store the value as a string.",
		"Don't open the config in the function you are touching.",
		"Always print the sql in your reply.",
		"Never commit it.",
		"Use the pool here instead of a new client.",
		"Don't call the network from this test.",
		"Put new components in src/ui for this page only.",
		"Should prices be stored as integer cents?",
		"Run the backfill.\n```\nKeep functions under 50 lines.\n```\nThen stop.",
		"Don't stop the worker.",
		"Update the docs in this PR.",
		"Fix the race before you commit.",
		"I'll add the index after this run.",
		"Don't format the file you're reading.",
	}
	if len(lasting) != 40 || len(oneOff) != 40 {
		t.Fatalf("held-out set is %d lasting and %d one-off", len(lasting), len(oneOff))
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
		// The line has to tell the agent to leave a one-off alone.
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
