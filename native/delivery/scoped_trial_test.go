package delivery

import (
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestScopedTrialWaitsForTheCondition(t *testing.T) {
	const claim = "When parsing invoice totals in `billing/`, preserve the currency code."
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			f.heldLearned(spec{id: "mx_review1", kind: "rule", level: "personal", scope: "billing/**", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: claim})
			f.start("startup")
			visit := func(rel, text string) string {
				t.Helper()
				p := f.file(rel, text)
				tool := read(p, text)
				if agent == "codex" {
					tool = shell("cat "+rel, text, true)
				}
				return f.send(f.event(postKind(agent), tool))
			}
			mustBeEmpty(t, visit("billing/invoice_totals.go", "var currencyCode string"))
			mustBeEmpty(t, visit("billing/shared.go", "return invoice(totals)"))
			mustBeEmpty(t, visit("billing/shared.go", "return invoiceTotalizer()"))
			mustBeEmpty(t, visit("billing/shared.go", "import `billing/invoice_totals`"))
			mustBeEmpty(t, visit("billing/guide.md", "invoice_totals"))
			mustHave(t, visit("billing/shared.go", "return invoiceTotals"), claim)
			mustBeEmpty(t, visit("billing/ledger.py", "invoice_totals = total()"))
			f.session = "another"
			mustHave(t, visit("billing/ledger.py", "invoice_totals = total()"), claim)
			f.session = "edit"
			mustBeEmpty(t, visit("billing/shared.go", "package billing"))
			mustHave(t, f.send(f.event(postKind(agent), edit(f.file("billing/shared.go", "package billing"), "package other"))), claim)
			f.session = "stale"
			f.file("policy.json", "{\"active\":false}")
			mustBeEmpty(t, visit("billing/shared.go", "return invoiceTotals"))
		})
	}
}

func TestScopedTrialSubjectAndExclusions(t *testing.T) {
	const line = "When using FinalizeInvoice, retain the currency code."
	base := entries.Entry{Kind: "rule", Scope: []string{"billing/**"}, Status: "active", OneLine: line,
		Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
	applies := func(e entries.Entry, level, text string) bool {
		it := entries.Item{Entry: &e, Level: level}
		return scopedReadApplies(&it, toolView{rel: "billing/index.py", name: contract.ToolRead}, text, &trialContext{})
	}
	for _, tc := range []struct {
		claim, text string
		want        bool
	}{
		{"When changing TypeScript files, use explicit errors.", "", true},
		{"When updating Swift source files in `billing/`, preserve existing styles.", "", true},
		{"When adding Java files, include the license header.", "", true},
		{"When editing invoice totals in TypeScript files, preserve currency codes.", "var currencyCode string", false},
		{"When editing invoice totals in TypeScript files, preserve currency codes.", "invoice_totals", true},
		{"When changing an invoice total in a folder, keep the currency code.", "currency_code", false},
		{"When touching this module, preserve the public API.", "package billing", true},
		{"When touching invoice totals, preserve currency codes.", "package billing", false},
		{"When writing TypeScript, use explicit errors.", "export {}", true},
		{"When writing `FinalizeInvoice`, preserve currency codes.", "export {}", false},
		{line, "return FinalizeInvoice(x)/100", true},
		{line, "return FinalizeInvoice(x) / 100", true},
		{line, "import \"./billing/FinalizeInvoice\"", false},
		{line, "import \"FinalizeInvoice(x)/adapter\"", false},
		{line, "from billing/FinalizeInvoice import helper", false},
		{line, "FinalizeInvoice(x)", true},
		{line, "FinalizeInvoiceOther() + δFinalizeInvoice(x)", false},
		{line, "currency_code = 'EUR'", false},
		{"When using `settle_batch`, preserve invoice totals.", "settle_batch(batch)", true},
		{"When using `settle_batch`, preserve invoice totals.", "invoiceTotals", false},
		{"When changing code in `billing/`, use explicit errors.", "", true},
		{"Use `checkedWriter` for this folder.", "", true},
		{"When changing the files in this folder, add tests.", "", true},
	} {
		e := base
		e.OneLine = tc.claim
		if got := applies(e, "personal", tc.text); got != tc.want {
			t.Errorf("%s / %q: got %v", tc.claim, tc.text, got)
		}
	}
	for _, change := range []func(*entries.Entry){
		func(e *entries.Entry) { e.Scope = []string{"billing/index.py", "billing/**"} },
		func(e *entries.Entry) { e.Scope = []string{"**"} },
		func(e *entries.Entry) { e.Source.Type = "docs" },
		func(e *entries.Entry) { e.Source.Label = "Learned from 1 PR" },
		func(e *entries.Entry) { e.When = []entries.Trigger{{Type: "anti"}} },
		func(e *entries.Entry) { e.Practice = &entries.Practice{} },
	} {
		e := base
		change(&e)
		if !applies(e, "personal", "") {
			t.Errorf("unexpected delay for %+v", e)
		}
	}
	light := entries.Item{Entry: &base, Level: "personal", HasPractice: true}
	if !scopedReadApplies(&light, toolView{rel: "billing/index.py", name: contract.ToolRead}, "", &trialContext{}) {
		t.Fatal("delayed advice with a cached practice record")
	}
	if !applies(base, "team", "") {
		t.Fatal("delayed shared guidance")
	}
}
