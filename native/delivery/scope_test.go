package delivery

import (
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestScopedEnvironment(t *testing.T) {
	e := &entries.Entry{Kind: "decision", Status: "active", Scope: []string{"docs/usage.md", "app/**"}, OneLine: "Keep the `PAYMENT_HOST` environment variable for compatibility with existing customers.", Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR"}}
	it := &entries.Item{Entry: e, Level: "personal"}
	for _, tc := range []struct {
		tool                       contract.ToolName
		file, body, added, removed string
		want                       bool
	}{
		{contract.ToolRead, "app/main.go", "var x = PAYMENT_PORT", "", "", false},
		{contract.ToolRead, "app/main.go", "load(PAYMENT_HOST)", "", "", true},
		{contract.ToolRead, "docs/usage.md", "config manual", "", "", true},
		{contract.ToolEdit, "app/main.go", "", "PAYMENT_HOST_SUFFIX", "PAYMENT_PORT", false},
		{contract.ToolEdit, "app/main.go", "", "", "PAYMENT_HOST", true},
		{contract.ToolPatch, "app/main.go", "", "use(PAYMENT_HOST)", "", true},
		{contract.ToolEdit, "app/main.go", "", "", "", true},
	} {
		v := toolView{name: tc.tool, rel: tc.file, added: tc.added, removed: tc.removed}
		if got := scopedReadApplies(it, v, tc.body, &trialContext{}); got != tc.want {
			t.Errorf("%+v got %v", tc, got)
		}
	}
	it.Level = "team"
	if !scopedReadApplies(it, toolView{name: contract.ToolRead, rel: "app/main.go"}, "unrelated", &trialContext{}) {
		t.Fatal("team entry suppressed")
	}
}
