package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

// The next edit answers a learned rule only from what the tool itself
// supplied; anything the hook cannot see stays unknown, never heeded.
func TestRuleEditOutcomeUsesOnlyWhatTheToolSupplied(t *testing.T) {
	anti := &entries.Item{Entry: &entries.Entry{ID: "mx_anti", Source: entries.Source{Producer: "learn-deeper"},
		When: []entries.Trigger{{Type: "anti", Match: "literal", Pattern: "console.log("}}}}
	prose := &entries.Item{Entry: &entries.Entry{ID: "mx_prose", Source: entries.Source{Producer: "learn-deeper"}}}
	relation := func(role string) *entries.Item {
		return &entries.Item{Entry: &entries.Entry{ID: "mx_import", Source: entries.Source{Producer: "learn-deeper"},
			Checks: []entries.Check{{Kind: "relation", Role: role, Target: map[string]any{"query": "imports", "from": "core/**", "to": "app/**"}}}}}
	}
	importRule, supportingImport := relation("complete"), relation("supporting")
	ok := &contract.ToolOutput{OK: true}
	edit := func(added string) toolView {
		return toolView{name: contract.ToolEdit, rel: "src/a.ts", added: added, knownEdit: true, output: ok}
	}
	editRel := func(added string) toolView {
		return toolView{name: contract.ToolEdit, rel: "core/a.ts", added: added, knownEdit: true, output: ok}
	}
	with := func(v toolView, change func(*toolView)) toolView { change(&v); return v }
	for _, c := range []struct {
		name string
		item *entries.Item
		view toolView
		want string
	}{
		{"clean edit heeds", anti, edit("logger.info(x)"), "followed"},
		{"edit adding the pattern ignores", anti, edit("console.log(x)"), "missed"},
		{"edit of unknown shape stays unknown", anti, with(edit("logger.info(x)"), func(v *toolView) { v.knownEdit = false }), ""},
		{"failed edit stays unknown", anti, with(edit("console.log(x)"), func(v *toolView) { v.failed = true }), ""},
		{"edit without a result stays unknown", anti, with(edit("console.log(x)"), func(v *toolView) { v.output = nil }), ""},
		{"interrupted edit stays unknown", anti, with(edit("logger.info(x)"), func(v *toolView) { v.output = &contract.ToolOutput{OK: true, Interrupted: true} }), ""},
		{"shell write with unseen bytes stays unknown", anti, with(edit("logger.info(x)"), func(v *toolView) { v.blind = true }), ""},
		{"edit with cut old text stays unknown", anti, with(edit("logger.info(x)"), func(v *toolView) { v.removedTruncated = true }), ""},
		{"oversized edit stays unknown", anti, edit(string(make([]byte, 32769))), ""},
		{"whole-file rewrite that keeps a match is not ignored", anti,
			with(edit("console.log(x)"), func(v *toolView) { v.name = contract.ToolWrite }), ""},
		{"whole-file rewrite without a match heeds", anti,
			with(edit("logger.info(x)"), func(v *toolView) { v.name = contract.ToolWrite }), "followed"},
		{"new file with a match ignores", anti,
			with(edit("console.log(x)"), func(v *toolView) { v.name, v.created = contract.ToolWrite, true }), "missed"},
		{"append with a match ignores", anti,
			with(edit("console.log(x)"), func(v *toolView) { v.name, v.appended = contract.ToolWrite, true }), "missed"},
		{"prose rule has nothing to observe", prose, edit("console.log(x)"), ""},
		{"added import into the forbidden folder ignores", importRule, editRel("import { x } from \"../app/m\"\n"), "missed"},
		{"import that stays in the allowed folder heeds", importRule, editRel("import { x } from \"./local\"\n"), "followed"},
		{"whole-file rewrite that keeps a forbidden import is not ignored", importRule,
			with(editRel("import { x } from \"../app/m\"\n"), func(v *toolView) { v.name = contract.ToolWrite }), ""},
		{"appended forbidden import ignores", importRule,
			with(editRel("import { x } from \"../app/m\"\n"), func(v *toolView) { v.name, v.appended = contract.ToolWrite, true }), "missed"},
		{"too many imports to read stay unknown", importRule, editRel(strings.Repeat("import { x } from \"./local\"\n", 257)), ""},
		{"a relation that is not the rule's check is not evidence", supportingImport, editRel("import { x } from \"../app/m\"\n"), ""},
	} {
		if got := ruleEditOutcome(c.item, c.view); got != c.want {
			t.Errorf("%s: got %q, want %q", c.name, got, c.want)
		}
	}
}
