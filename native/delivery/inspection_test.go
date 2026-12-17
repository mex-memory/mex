package delivery

import (
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

const inspectionRule = "Keep rebate calculations independent from invoice totals."
const inspectionQuestion = "How does firstInvoiceDate determine the earliest available business day? Please leave the rebate policy unchanged."

func TestInspectionWithExcludedSubject(t *testing.T) {
	for _, tc := range []struct {
		name, question string
		held           bool
	}{
		{"question", inspectionQuestion, true},
		{"walkthrough", "Walk me through the date fallback in firstInvoiceDate without modifying rebate rules.", true},
		{"polite", "Can you explain why the firstInvoiceDate branch skips regional holidays? Don't touch the rebate policy.", true},
		{"direct", "How does a rebate affect the final charge for an overdue transaction? Leave rebate calculations unchanged.", false},
		{"recommendation", "How should firstInvoiceDate handle regional holidays? Please leave the rebate policy unchanged.", false},
		{"compound pair", "Explain why readInvoiceTotals sometimes returns the wrong currency. Leave the rebate policy unchanged.", false},
		{"scope alone", "How does firstInvoiceDate determine the earliest available business day?", false},
		{"ambiguous", "Why is firstInvoiceDate late? Leave rebates alone.", false},
		{"unrelated exclusion", "How does firstInvoiceDate determine the earliest available business day? Please leave tax deductions alone.", false},
		{"second request", "Explain how firstInvoiceDate determines the earliest available day and fix the broken helper. Leave the rebate policy unchanged.", false},
		{"implementation", "Walk me through implementing a new rounding mode in firstInvoiceDate without changing the rebate policy.", false},
		{"policy", "Tell me the conventions for firstInvoiceDate before shipping a new release. Leave the rebate policy unchanged.", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			for _, practice := range []*entries.Practice{nil, {Verdict: "unchecked"}} {
				e := &entries.Entry{Kind: "rule", Status: "active", Scope: []string{"billing/**"}, OneLine: inspectionRule, Practice: practice,
					Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
				it := entries.Item{Entry: e, Level: "personal"}
				f := focusNotes(tc.question, []entries.Item{it})
				if got := len(f) > 0 && f[0] == laterFolderRead; got != tc.held {
					t.Fatalf("practice=%+v focus=%v", practice, f)
				}
			}
		})
	}
}

func TestInspectionKeepsSpecificEvidence(t *testing.T) {
	e := &entries.Entry{Kind: "rule", Status: "active", Scope: []string{"**"}, OneLine: inspectionRule,
		Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
	original := entries.Item{Entry: e, Level: "personal"}
	for name, change := range map[string]func(*entries.Item){
		"team":      func(i *entries.Item) { i.Level = "team" },
		"confirmed": func(i *entries.Item) { i.Entry.Source.Label = "Learned from 1 PR" },
		"exact":     func(i *entries.Item) { i.Entry.Scope = []string{"billing/date.go"} },
		"trigger": func(i *entries.Item) {
			i.Entry.When = []entries.Trigger{{Type: "anti", Match: "literal", Pattern: "bad()"}}
		},
		"aliases":    func(i *entries.Item) { i.Entry.Aliases = []string{"calendar"} },
		"unknown":    func(i *entries.Item) { i.HasPractice = true },
		"configured": func(i *entries.Item) { i.Entry.Practice = &entries.Practice{Verdict: "unchecked", Form: "co-change"} },
		"followed":   func(i *entries.Item) { i.Entry.Practice = &entries.Practice{Verdict: "followed"} },
		"named":      func(i *entries.Item) { i.Entry.OneLine = "Use `firstInvoiceDate` for every rebate calculation." },
	} {
		t.Run(name, func(t *testing.T) {
			it, copyEntry := original, *e
			it.Entry = &copyEntry
			change(&it)
			if f := focusNotes(inspectionQuestion, []entries.Item{it}); len(f) > 0 {
				t.Fatalf("unexpected deferral %v", f)
			}
		})
	}
	f := focusNotes(inspectionQuestion, []entries.Item{original})
	if len(f) == 0 || f[0] != laterFolderRead {
		t.Fatal(f)
	}
	output := &contract.ToolOutput{OK: true, Text: "func firstInvoiceDate(){}"}
	for _, view := range []toolView{
		{name: contract.ToolEdit, rel: "billing/date.go", output: output},
		{name: contract.ToolRead, rel: "billing/date.go", subagent: true, output: output},
		{name: contract.ToolRead, rel: "billing/date.go"},
	} {
		if !f.applies(0, &original, view, true, nil) || f.applies(0, &original, view, false, nil) {
			t.Fatal("ordinary eligibility changed")
		}
	}
}

func TestInspectionDoesNotSpendTrial(t *testing.T) {
	for _, host := range []string{"claude-code", "codex"} {
		t.Run(host, func(t *testing.T) {
			f := newFixture(t)
			f.agent = host
			f.heldLearned(spec{id: "mx_rebate001", kind: "rule", level: "personal", scope: "billing/**", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: inspectionRule, practice: "  practice: {verdict: unchecked}"})
			f.start("startup")
			const content = "func firstInvoiceDate() {}"
			path := f.file("billing/date.go", content)
			f.task(inspectionQuestion)
			tool := read(path, content)
			if host == "codex" {
				tool = shell("cat billing/date.go", content, true)
			}
			mustBeEmpty(t, f.send(f.event(postKind(host), tool)))
			f.task("Explain how the calendar derives the payroll cutoff. Leave regional holidays alone.")
			mustBeEmpty(t, f.send(f.event(postKind(host), tool)))
			f.task("How do invoice totals affect the rebate? Do not change the rebate calculation.")
			mustHave(t, f.send(f.event(postKind(host), tool)), inspectionRule)
			mustBeEmpty(t, f.send(f.event(postKind(host), tool)))
		})
	}
}

func TestInspectionExplanationOnly(t *testing.T) {
	const report = "Explain how the calendar derives the payroll cutoff. Leave regional holidays alone."
	for _, tc := range []struct {
		name, task, advice string
		deferRead          bool
	}{
		{"separate boundary", report, inspectionRule, true},
		{"explicit limit", "Please trace where the report obtains exchange rates. No edits.", inspectionRule, true},
		{"scope of review", "Review how regional holidays affect working days. Only describe what results the calendar returns.", inspectionRule, true},
		{"direct in limit", "Review how regional holidays affect working days. Only describe how the rebate is applied.", inspectionRule, false},
		{"direct topic", "Explain how the calendar derives the final rebate. Leave regional holidays alone.", inspectionRule, false},
		{"named API", report, "Keep `calendar` queries away from rebate calculations.", false},
		{"compound phrase", "Describe which receipt includes the invoiceTotals value. Read only.", inspectionRule, false},
		{"unbounded", "Explain how the calendar derives the payroll cutoff.", inspectionRule, false},
		{"ask for a change", "Explain how to change the regional payroll calendar. No edits.", inspectionRule, false},
		{"mixed work", "Explain how the calendar derives the payroll cutoff and refactor it. Leave regional holidays alone.", inspectionRule, false},
		{"extra work", "Explain how the calendar derives the payroll cutoff. Do not touch regional holidays and refactor the receipt.", inspectionRule, false},
		{"review", "Review how taxes affect working days. Leave regional holidays alone.", inspectionRule, false},
		{"history", "Explain why the calendar was designed around public holidays. No edits.", inspectionRule, false},
		{"history request", "Describe what changed about payment methods in the previous release. No changes.", inspectionRule, false},
		{"sensitive question", "Explain where the service obtains user credentials. Leave access groups alone.", inspectionRule, false},
		{"sensitive recommendation", report, "Remove customer secrets before generating an archive.", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := &entries.Entry{Kind: "rule", Status: "active", Scope: []string{"billing/**"}, OneLine: tc.advice,
				Practice: &entries.Practice{Verdict: "unchecked"},
				Source:   entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
			f := focusNotes(tc.task, []entries.Item{{Entry: e, Level: "personal"}})
			if got := len(f) != 0 && f[0] == laterFolderRead; got != tc.deferRead {
				t.Fatalf("focus %v, expected deferral %v", f, tc.deferRead)
			}
		})
	}
}
