package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestReviewDeferralsPreserveDirectWork(t *testing.T) {
	const claim = "When choosing the billing report format, preserve the currency code."
	const receiver = "When calling `audit.record.<event>` with structured data, put the object before the message."
	const direct = "In `billing/reports/`, translate customer messages only and leave diagnostic details unchanged."
	for _, tc := range []struct {
		name, line, task string
		later            bool
	}{
		{"separate follow-up", claim, "Please fix the billing report format. Which keyboard shortcuts can switch panes?", false},
		{"second decision", claim, "Update the billing report format. Decide which shortcuts switch panes.", true},
		{"left alone", claim, "Compute inventory totals. Leave the billing report format alone.", true},
		{"keep as is", claim, "Compute inventory totals. Keep the billing report format unchanged.", true},
		{"conjoined request", claim, "Compute stock totals. Do not touch tax but update the billing report format.", false},
		{"explicitly excluded", claim, "Compute inventory totals. Do not modify the billing report format.", true},
		{"asks about frozen topic", claim, "Explain the billing report format. Do not modify the billing report format.", false},
		{"trailing new task", claim, "Compare stock totals. Do not touch the tax rate. Fix the billing report format.", false},
		{"only incidental prose", "Redact all API tokens including nested values from diagnostic output.", "Explain why the manifest includes the revision field. Leave default permissions alone.", true},
		{"quoted literal", "Preserve the `include` directive in customer templates.", "Explain why the manifest uses the include directive. Leave default permissions alone.", false},
		{"preface separate request", claim, "Please fix the billing report format. As we update the report preview, which shortcuts should cycle through the open panes?", false},
		{"earlier question", claim, "Which billing report format should we use? Follow up. Which shipping center handles weekend orders?", false},
		{"comma then", claim, "Fix totals without changing tax, then update the billing report format.", false},
		{"comma and", claim, "Fix totals without changing tax, and update the billing report format.", false},
		{"explicitly left out", claim, "Fix inventory totals without changing the billing report format.", true},
		{"unrelated", direct, "Compute the new payment date from the last successful withdrawal.", true},
		{"scope alone", direct, "Check sorting of identifiers in billing/reports/weekly.py for missing partners.", true},
		{"topic", direct, "Show the customer a useful message for a missing payment.", false},
		{"vague", direct, "Fix a bug here.", false},
		{"code question", "Use `amountFromLedger()` and preserve the ledger currency.", "Why does amountFromLedger() return the wrong precision on overdue shipments?", false},
		{"separate syntax", receiver, "Leave the style unchanged and use audit.record.info for structured data.", false},
		{"explicit file request", direct, "Review all conventions that apply here.", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := &entries.Entry{Kind: "rule", Status: "active", Scope: []string{"billing/reports/**"}, OneLine: tc.line, Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
			f := focusNotes(tc.task, []entries.Item{{Entry: e, Level: "personal"}})
			v := toolView{name: contract.ToolRead, rel: "billing/reports/total.go", output: &contract.ToolOutput{OK: true, Text: "func process(){}"}}
			if got := !f.applies(0, &entries.Item{Entry: e, Level: "personal"}, v, true, nil); got != tc.later {
				t.Errorf("got focus %v want defer %v", f, tc.later)
			}
		})
	}
	if memberMention(receiver, "import './audit.record.warn.js'") {
		t.Error("path used as method evidence")
	}
}

func TestUnrelatedTrialWaitsForRelevantRead(t *testing.T) {
	const claim = "In `billing/reports/`, translate customer messages only and leave diagnostic details unchanged."
	for _, host := range []string{"claude-code", "codex"} {
		t.Run(host, func(t *testing.T) {
			f := newFixture(t)
			f.agent = host
			f.heldLearned(spec{id: "mx_scoped011", kind: "rule", level: "personal", scope: "billing/reports/**", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: claim})
			f.start("startup")
			const content = "func refunded() {}"
			path := f.file("billing/reports/dates.go", content)
			f.task("Compute the new payment date from the last successful withdrawal.")
			tool := read(path, content)
			if host == "codex" {
				tool = shell("cat billing/reports/dates.go", content, true)
			}
			mustBeEmpty(t, f.send(f.event(postKind(host), tool)))
			f.task("Translate customer messages on the withdrawal screen.")
			mustHave(t, f.send(f.event(postKind(host), tool)), claim)
			mustBeEmpty(t, f.send(f.event(postKind(host), tool)))
		})
	}
}

func TestFolderAdviceOnAnExplicitAddition(t *testing.T) {
	const rule = "Translate messages for users. Leave developer diagnostics in the original language."
	e := &entries.Entry{Kind: "rule", Status: "active", Scope: []string{"src/invoice/**"}, OneLine: rule,
		Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
	item := entries.Item{Entry: e, Level: "personal"}
	for _, tc := range []struct {
		task      string
		deferRead bool
	}{
		{"Add a deprecation warning to the invoice module for obsolete customer records.", false},
		{"We still accept obsolete data. Please implement a warning for invoice importers.", false},
		{"Review invoice rounding logic for overseas refund totals. Leave all warning formatting alone.", true},
		{"Only explain why adding an invoice sometimes duplicates the outstanding balance.", true},
		{"Do not add an invoice subtotal to the weekly summary of payments.", true},
		{"Add a deprecation warning to the payment module for obsolete customer records.", true},
		{"Explain why invoice diagnostics mention the obsolete exchange rate.", false},
	} {
		f := focusNotes(tc.task, []entries.Item{item})
		v := toolView{name: contract.ToolRead, rel: "src/invoice/amount.go", output: &contract.ToolOutput{OK: true, Text: "func updateTotal(){}"}}
		if got := f.applies(0, &item, v, true, nil); got == tc.deferRead {
			t.Errorf("%q focus %v, read %v", tc.task, f, got)
		}
		if len(f) > 0 && f.applies(0, &item, v, false, nil) {
			t.Errorf("%q promoted an otherwise unrelated read", tc.task)
		}
	}
}

func TestFolderDeferralKeepsExactAndComplexScopes(t *testing.T) {
	e := &entries.Entry{Kind: "rule", Status: "active", Scope: []string{"lib/**", "test/load.go"},
		OneLine: "Keep network connections out of the initialization path.",
		Source:  entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
	item := entries.Item{Entry: e, Level: "personal"}
	const task = "Only explain what the date formatting loop writes to out."
	f := focusNotes(task, []entries.Item{item})
	v := toolView{name: contract.ToolRead, rel: "lib/dates.go", output: &contract.ToolOutput{OK: true, Text: "var out string"}}
	if f.applies(0, &item, v, true, nil) {
		t.Error("unrelated folder read consumed the advice")
	}
	v.rel = "test/load.go"
	if !f.applies(0, &item, v, true, nil) || f.applies(0, &item, v, false, nil) {
		t.Error("exact file eligibility changed")
	}
	v.name = contract.ToolEdit
	v.rel = "lib/dates.go"
	if !f.applies(0, &item, v, true, nil) {
		t.Error("edit suppressed")
	}
	e.Scope = []string{"lib/**", "test/*.go"}
	if f := focusNotes(task, []entries.Item{item}); len(f) > 0 {
		t.Errorf("unsupported glob was filtered: %v", f)
	}
}

// File aliases here use the same platform and separator semantics as
// the scope matcher. A path spelling difference must not lose a reminder.
func TestFolderDeferralUsesCompiledFileScope(t *testing.T) {
	for _, exact := range []string{"./test/load.go", "test/load.go", "test/LOAD.go"} {
		t.Run(exact, func(t *testing.T) {
			raw := strings.Replace(learnedRule, `scope: ["src/api/**"]`, `scope: ["lib/**", "`+exact+`"]`, 1)
			item, err := entries.ItemFromFile([]byte(raw), "personal")
			if exact == "./test/load.go" {
				if err == nil {
					t.Error("relative alias should be rejected by the entry parser")
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			e := item.Entry
			e.When = nil
			e.Status = "active"
			e.Source.Label = "Learned, trial. Learned from 1 PR"
			e.OneLine = "Keep network connections out of the initialization path."
			f := focusNotes("Only explain what the date formatting loop writes to out.", []entries.Item{*item})
			v := toolView{name: contract.ToolRead, rel: "lib/dates.go", output: &contract.ToolOutput{OK: true, Text: "var out string"}}
			if f.applies(0, item, v, true, nil) {
				t.Fatal("directory advice was not deferred")
			}
			v.rel = "test/load.go"
			normal := inScope(item, v.rel)
			if exact != "test/LOAD.go" && !normal {
				t.Fatal("expected exact scope match")
			}
			if f.applies(0, item, v, normal, nil) != normal || f.applies(0, item, v, false, nil) {
				t.Errorf("exact match changed for %q", exact)
			}
		})
	}
}

func TestFolderDeferralLeavesComplexDirectoriesAlone(t *testing.T) {
	for _, pattern := range []string{"lib/*/**", "**/dates/**", "packages/{web,cli}/**"} {
		e := &entries.Entry{Kind: "rule", Status: "active", Scope: []string{pattern}, OneLine: "Keep network connections out of the initialization path.", Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
		if f := focusNotes("Only explain what the date formatting loop writes to out.", []entries.Item{{Entry: e, Level: "personal"}}); len(f) != 0 {
			t.Errorf("unsupported directory %q filtered: %v", pattern, f)
		}
	}
}
