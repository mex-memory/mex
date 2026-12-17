package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

func typedPrompt(text string) contract.Event {
	return contract.Event{Kind: contract.Prompt, ProjectID: "p", SessionID: "s", Prompt: &contract.PromptIn{Text: text, Typed: true}}
}

// A task handed to an agent as a pull request description: its sentences are
// requirements of that one task, not rules the person is stating.
func TestRulePromptIgnoresPastedTaskText(t *testing.T) {
	task := func(title, body string) string {
		return "Recreate this pull request on the current checkout. The checkout is already the pull request's base commit. Make the change the description asks for.\n" +
			"Do not look up the pull request, its review, or the original diff.\n\n" +
			"Title: " + title + "\n\nDescription:\n" + body + "\n\nLinked issues: none.\n\n" +
			"When the change is done, commit it on the current branch with a message as you would for this pull request. Do not push."
	}
	pasted := map[string]string{
		"labelled task with a bulleted acceptance list": task("Regenerate the ClickHouse fixtures",
			"Acceptance:\n- Fixture regeneration succeeds for all 50 ClickHouse fixture files.\n- The parser never returns an empty tree.\n- Keep the existing dialect tests green."),
		"labelled task, empty description": task("Update the package to 20240817", "(no description)"),
		"labelled task, prose body":        task("Support more captures", "Passed the limit through the regex builder so that patterns with more than 255 captures work.\n\nWe always use the new builder for this."),
		"just the harness trailer":         "Make the change the title asks for. Then commit it on the current branch. Do not push.",
		"a heading and a paragraph":        "## Problem\nThe formatter always strips trailing commas in this repo.\n\nPlease fix it.",
		"a quoted pull request body":       "The reviewer left this:\n> We never merge without a changelog entry.\n> Please add one.\nCan you do it?",
		"three bullets of criteria":        "Implement the export:\n- it writes one file per table\n- it never overwrites an existing file\n- it keeps the column order",
		"a form with two labels":           "Summary: the importer drops rows.\nExpected: rows are never dropped.",
		"a long pasted description":        "The importer reads each file and always keeps the first row. " + strings.Repeat("It then walks the tree and updates the index for every changed entry. ", 40),
		"reported words":                   "The maintainer said that we always use pnpm in this repo, so switch the script.",
		"quoted sentence":                  `"Always use pnpm in this repo" was in the old guide, please update the doc.`,
		"a bare prohibition":               "Add the retry to the client. Do not push.",
	}
	for name, text := range pasted {
		if got := RulePrompt(typedPrompt(text)); got != "" {
			t.Errorf("%s: offered %q", name, got)
		}
	}
}

// The same kind of sentences, stated by the person in their own words, are
// still offered. Each case here is the other side of one above.
func TestRulePromptStillOffersARuleInTheirOwnWords(t *testing.T) {
	for _, c := range []struct{ name, text, quote string }{
		{"a short rule", "We always use pnpm in this repo, never npm or yarn.", "always use pnpm"},
		{"a rule beside steps of the task", "Fix these two:\n- the null check\n- the retry\nWe never commit lockfiles in this repo.", "never commit lockfiles"},
		{"a list the person gives as their rules", "Rules for this repo:\n- always use pnpm\n- never commit lockfiles\n- keep functions under 50 lines", "always use pnpm"},
		{"a rule after a task sentence", "Add the retry around the client call. From now on, don't run the deploy script without a review.", "don't run the deploy script"},
		{"a prohibition with its object", "Don't push to main.", "push to main"},
		{"a prohibition with a condition", "Never push unless I ask.", "Never push unless I ask"},
		{"their own earlier words", "As I said, we never use yarn here.", "never use yarn"},
		{"a rule with a code fence in the prompt", "Run this:\n```\nnpm test\n```\nWe always use pnpm in this repo.", "always use pnpm"},
		{"a rule between a short task and a question", "Use the helper in utils. Don't commit lockfiles. Is that enough?", "Don't commit lockfiles"},
	} {
		got := RulePrompt(typedPrompt(c.text))
		if !strings.Contains(got, "mex note") || !strings.Contains(got, c.quote) {
			t.Errorf("%s: wanted an offer quoting %q, got %q", c.name, c.quote, got)
		}
		for _, other := range []string{"- ", "> "} {
			if strings.Contains(got, `said "`+other) {
				t.Errorf("%s: quote kept its marker: %q", c.name, got)
			}
		}
	}
}
