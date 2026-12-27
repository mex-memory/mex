package delivery

import (
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestQuestionAboutSeparateDecision(t *testing.T) {
	const line = "When choosing the billing report format, preserve the currency code."
	for _, tc := range []struct {
		name, task string
		later      bool
	}{
		{"preface", "The billing report format is fixed. As we update the report preview, which shortcuts should cycle through the open panes?", true},
		{"continues action", "The billing report format is fixed. As we update the report preview, which currency code should be used for foreign payments?", false},
		{"already supplied", "The billing report imports refunds. The report format is already supplied. Which records should the billing job load for reconciliation?", true},
		{"already supplied, asks again", "The billing report imports refunds. The report format is already supplied. Could a different format prevent overflow?", false},
		{"related setup", "The billing report format now includes refunds. What happens to refunds when a payment is cancelled?", false},
		{"multiple requests", "Which billing report format is best? As we update the report preview, which shortcuts should cycle through the open panes?", false},
		{"same subject", "The billing report format is fixed. While implementing the preview, which billing report format should we display?", false},
		{"still uncertain", "The billing report format may be supplied. Should the report include the currency code?", false},
		{"brief question", "The billing report format is selected. What next?", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := &entries.Entry{Kind: "rule", Status: "active", Scope: []string{"billing/**"}, OneLine: line, Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
			f := focusNotes(tc.task, []entries.Item{{Entry: e, Level: "personal"}})
			if got := len(f) > 0 && f[0] == laterRead; got != tc.later {
				t.Fatalf("focus %v, want deferred %v", f, tc.later)
			}
		})
	}
}

func TestManifestCommandRequiresLiteralScriptTable(t *testing.T) {
	e := &entries.Entry{Scope: []string{"lib/**"}}
	for _, tc := range []struct {
		body string
		want bool
	}{
		{`{"scripts":{"start":"go"}}`, true},
		{`{"Scripts":{"start":"go"}}`, false},
		{`{"dependencies":{"scripts":"1.0"}}`, false},
		{`{"scripts":{"lint":null}}`, false},
		{`{"scripts":{}}`, true},
		{`{"scripts":[]}`, false},
		{`{"scripts":null}`, false},
	} {
		v := toolView{rel: "lib/package.json", readFromStart: true, output: &contract.ToolOutput{OK: true, Text: tc.body}}
		if got := matchesFolder(manifestRead, e, v); got != tc.want {
			t.Errorf("scripts %s got %v, want %v", tc.body, got, tc.want)
		}
	}
}

func TestPackageCommandDecision(t *testing.T) {
	const line = "When adding unit tests to a package, use the common runner."
	e := &entries.Entry{Kind: "rule", Status: "active", Scope: []string{"lib/**"}, OneLine: line, Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
	for _, tc := range []struct {
		task string
		want bool
	}{
		{"Our widget needs a unit-test command. Which executable should we use in this package?", true},
		{"Our widget needs a unit-test command. The executable has been chosen. Should we replace the check script in this package?", false},
		{"Which executable should run the package build?", false},
		{"Add a unit price check. Which executable should we use in this package?", false},
		{"What executable should handle deployment? Leave this package's unit tests unchanged.", false},
	} {
		f := focusNotes(tc.task, []entries.Item{{Entry: e, Level: "personal"}})
		if got := len(f) > 0 && f[0] == manifestRead; got != tc.want {
			t.Errorf("task %q focus %v, want manifest %v", tc.task, f, tc.want)
		}
	}
}

// A missing or small index does not turn a hint about the contents
// of a file into evidence that every file in that directory qualifies.
func TestReadNeedsCorroborationInSmallFolder(t *testing.T) {
	const runner = "When adding unit tests to a package, use the common runner."
	const ask = "Our widget needs a unit-test command. Which executable should we use in this package?"
	const scripts = `{"scripts":{"run":"test"}}`
	const doc = "When a documentation page title exceeds the menu width, use a short menu label."
	const title = "Update the documentation page title, keeping its menu label short."
	for _, host := range []string{"claude-code", "codex"} {
		for _, tc := range []struct {
			name, claim, task, first, body, next, evidence string
		}{
			{"projection", runner, ask, "package.json", `{"example":{"scripts":{"run":"test"}}}`, "widget/package.json", scripts},
			{"wrong key", runner, ask, "package.json", `{"Scripts":{"run":"test"}}`, "widget/package.json", scripts},
			{"other file", runner, ask, "helper.js", "const a = 1", "widget/package.json", scripts},
			{"other title", doc, title, "helper.js", "const a = 1", "docs.md", "---\ntitle: Start\n---\n"},
		} {
			t.Run(host+"/"+tc.name, func(t *testing.T) {
				f := newFixture(t)
				f.agent = host
				f.heldLearned(spec{id: "mx_scoped011", kind: "rule", level: "personal", scope: "lib/**", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: tc.claim})
				f.start("startup")
				open := func(name, body string) contract.Tool {
					file := f.file("lib/"+name, body)
					if host == "codex" {
						return shell("cat lib/"+name, body, true)
					}
					return read(file, body)
				}
				other := open(tc.first, tc.body)
				if tc.name == "projection" {
					other = shell("cat lib/package.json | jq '.example'", scripts, true)
				}
				f.task(tc.task)
				mustBeEmpty(t, f.send(f.event(postKind(host), other)))
				good := open(tc.next, tc.evidence)
				mustHave(t, f.send(f.event(postKind(host), good)), tc.claim)
				mustBeEmpty(t, f.send(f.event(postKind(host), good)))
			})
		}
	}
}
