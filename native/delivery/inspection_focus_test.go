package delivery

import (
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestInspectionExistingScope(t *testing.T) {
	const task = "Trace how the existing monthly report chooses its currency. Leave export settings unchanged."
	const line = "Keep report pagination independent of printer margins."
	for _, tc := range []struct {
		task, line, scope string
		deferIt           bool
	}{
		{task, line, "reports/**", true},
		{task, line, "reports/print.go", false},
		{task, "Apply currency conversion before the report totals are rounded.", "reports/**", false},
		{task, "Use \x60currency\x60 to select the locale for invoices.", "reports/**", false},
		{task, "Never include credentials in a report.", "reports/**", false},
		{"Trace how the monthly report chooses its currency. Leave export settings unchanged.", line, "reports/**", false},
		{"Trace how the existing monthly report chooses its currency and add a preview. Leave export settings unchanged.", line, "reports/**", false},
		{"Trace how the existing monthly report chooses its currency. Leave export settings unchanged.", "Keep the monthly report in PDF format.", "reports/**", false},
	} {
		e := &entries.Entry{Kind: "rule", Status: "active", Scope: []string{tc.scope}, Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}, OneLine: tc.line, Practice: &entries.Practice{Verdict: "unchecked"}}
		it := entries.Item{Level: "personal", Entry: e}
		f := focusNotes(tc.task, []entries.Item{it})
		v := toolView{name: contract.ToolRead, rel: "reports/print.go", output: &contract.ToolOutput{OK: true, Text: "package reports"}}
		if got := f.applies(0, &it, v, true, nil); got == tc.deferIt {
			t.Errorf("%s, %s, %q got %v, focus=%v", tc.scope, tc.task, tc.line, got, f)
		}
		v.name = contract.ToolEdit
		if !f.applies(0, &it, v, true, nil) {
			t.Fatal("edit affected")
		}
	}
}
