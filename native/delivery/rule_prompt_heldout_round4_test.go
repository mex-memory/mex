package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

// TestRulePromptHeldOutRound4 is a third set, written against the round-3
// matcher. The sentences are recurrences, exclusions, file-name patterns, and
// infrastructure facts, not the verbs and nouns already in the other tables.
// A lasting row must be quoted. A one-off must stay quiet.
func TestRulePromptHeldOutRound4(t *testing.T) {
	ev := func(text string) contract.Event {
		return contract.Event{Kind: contract.Prompt, ProjectID: "p", SessionID: "s", Prompt: &contract.PromptIn{Text: text, Typed: true}}
	}
	lasting := []struct {
		text   string
		quote  string
		absent []string
	}{
		// A repeated occasion, not only "before you commit".
		{"Run prettier before every commit.", "before every commit", nil},
		{"Lint the diff before each push.", "each push", nil},
		{"Check licenses before every release.", "every release", nil},
		{"Run the type checker on every pull request.", "pull request", nil},
		{"Review each pull request.", "each pull request", nil},
		{"Rebase onto main before every merge.", "every merge", nil},
		{"Run prettier per commit.", "per commit", nil},
		{"Format all new files with the repo formatter.", "all new files", nil},
		{"Cover each new endpoint with a test.", "each new endpoint", nil},
		{"Whenever you add an endpoint, update the openapi spec.", "openapi spec", nil},
		{"Whenever a schema changes, write a migration note.", "migration note", nil},
		{"Write a migration note whenever you change a column.", "change a column", nil},
		{"The CI runs before every commit.", "before every commit", nil},
		{"All new files must use the shared logger.", "shared logger", nil},
		{"All new files need a header comment.", "header comment", nil},
		{"Each pull request needs a reviewer.", "needs a reviewer", nil},
		// keep / leave / move X out of / away from Y. The verb is not special.
		{"Keep SQL out of the handlers.", "out of the handlers", nil},
		{"Leave raw queries out of the view layer.", "view layer", nil},
		{"Move payment logic away from the request handlers.", "request handlers", nil},
		{"Keep secrets out of the logs.", "out of the logs", nil},
		{"Pull tokens out of client logs.", "client logs", nil},
		{"Shift parsing away from the domain package.", "domain package", nil},
		{
			"Add the column. Keep SQL out of the handlers. Then backfill.",
			"out of the handlers",
			[]string{"backfill", "Add the column"},
		},
		// A name or a place with a pattern or a glob. The dot in the pattern
		// is part of the token, so the quote keeps the whole pattern.
		{"Name test files *.spec.ts.", "*.spec.ts", nil},
		{"Name handlers *_handler.go.", "*_handler.go", nil},
		{"Call load tests *_load_test.go.", "*_load_test.go", nil},
		{"Fixtures are named *.fixture.ts.", "*.fixture.ts", nil},
		{"Services are named user.service.ts.", "user.service.ts", nil},
		{"Snapshot files end with .snap.", ".snap", nil},
		{"Migrations end in .sql.", ".sql", nil},
		{"Test files should be named *.spec.ts.", "*.spec.ts", nil},
		{"Contract files match *.contract.ts.", "*.contract.ts", nil},
		{"Don't edit *.pb.go files.", "*.pb.go", nil},
		{"The suffix for handlers is .go.", ".go", nil},
		{
			"Rename the helper. Name test files *.spec.ts. Then stop.",
			"*.spec.ts",
			[]string{"Rename the helper", "Then stop"},
		},
		// A repo fact: host, URL, port, branch, runtime, version.
		// A colon after FYI or Note is not the reason; the fact is.
		{"The staging server is staging.example.internal.", "staging.example.internal", nil},
		{"FYI: the CI runs on Node 22.", "Node 22", nil},
		{"The admin API is https://admin.example.com/v1.", "https://admin.example.com/v1", nil},
		{"The registry is ghcr.io.", "ghcr.io", nil},
		{"The database host is localhost.", "localhost", nil},
		{"The docs live at https://docs.example.com.", "https://docs.example.com", nil},
		{"Images are served from cdn.example.com.", "cdn.example.com", nil},
		{"The deploy host is deploy.example.internal.", "deploy.example.internal", nil},
		{"Prod listens on port 443.", "443", nil},
		{"The worker version is 2.4.1.", "2.4.1", nil},
		{"The API version is v2.", "v2", nil},
		{"Note: the CI requires Python 3.12.", "Python 3.12", nil},
		{"The minimum runtime is Node 22.", "Node 22", nil},
		{"The runtime is on Node 22.", "Node 22", nil},
		{"The default branch is main.", "main", nil},
		// A definite singular file is this task. A plural or a class is not.
		{"Don't commit scratch files.", "scratch files", nil},
		{"Don't commit the scratch files.", "scratch files", nil},
		{"Don't commit generated files.", "generated files", nil},
		{"Don't commit the generated file.", "generated file", nil},
		{"Don't commit the .env file.", ".env", nil},
		{"Don't commit the lockfile.", "lockfile", nil},
		{"Don't commit the vendor folder.", "vendor folder", nil},
		{"From now on, don't commit the scratch file.", "scratch file", nil},
	}
	oneOff := []string{
		// One file in this task. The plural forms above are the other side.
		"Don't commit the scratch file.",
		"Never commit the scratch file.",
		"Don't push the scratch file.",
		"Don't commit the notes file.",
		"Don't commit the test file.",
		// The same shapes, tied to this task, or not a rule at all.
		"Run prettier on this file.",
		"Run prettier before you commit this.",
		"Add all new files to the commit.",
		"Format all the files in this change.",
		"Read every line of this diff.",
		"Check each error in the log.",
		"Read every line.",
		"Show every build log.",
		"The log shows a failure before every commit.",
		"Whenever you're done, run prettier.",
		"Whenever you finish, stop.",
		"Whenever possible, skip the slow test.",
		"Each time you save this file, stop.",
		"Run the tests every time you touch this file.",
		"All new files in this PR need tests.",
		"Keep the query out of the handlers.",
		"Keep the scratch file out of the diff.",
		"Move this query away from the handler you're editing.",
		"Get the bug out of the handler.",
		"Leave the parser out of this change.",
		"Take it out of the handlers.",
		"Keep an eye out for the null check.",
		"Name this file *.spec.ts.",
		"Name the test file *.spec.ts.",
		"The helper is named *.spec.ts.",
		"Open *.spec.ts and fix the assertion.",
		"Open the *.spec.ts file you're reading.",
		"Don't edit *.pb.go in the function you're rewriting.",
		"Fix the bug in user.service.ts.",
		"FYI: fix the null check in this function.",
		"FYI: the button is blue.",
		"Note: restart the staging server.",
		"Remember: bump the build number.",
		"The branch is ready.",
		"The release branch is ready.",
		"The mirror is down.",
		"The CI runs on my machine.",
		"The port is 500 for this request.",
		"The failing test runs on Node 22.",
		"Hit staging.example.internal and check the header.",
		"Curl https://admin.example.com/v1.",
		"Deploy to staging.example.internal.",
		"Don't commit it.",
		"Don't edit src/app.ts.",
		"Rename the helper to parser.",
	}
	if len(lasting) < 40 || len(oneOff) < 40 {
		t.Fatalf("round-4 set is %d lasting and %d one-off", len(lasting), len(oneOff))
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
