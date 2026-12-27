package check

import (
	"github.com/mex-memory/mex/native/delivery/entries"
	"strings"
	"testing"
)

func TestLearnedSymbolScopeReindex(t *testing.T) {
	root := t.TempDir()
	const file = "lib/handler.ts"
	write(t, root, file, "export function run() {}")
	ix := &testScopeIndex{fakeIndex: &fakeIndex{}, paths: []string{file}}
	scope := Check{Kind: "scope", Target: map[string]any{"glob": "lib/**"}}
	symbol := Check{Kind: "symbol", Role: Supporting, Target: map[string]any{"file": file, "symbol": "run"}}
	e := Entry{Source: entries.Source{Type: "review", Producer: "learn-deeper"}, Checks: []Check{scope, symbol}}
	key := func(asOf string) string {
		ev := evaluator(t, root)
		ev.UseIndex(ix)
		return ev.scopeInput(&e, str(scope.Target, "glob"), asOf)
	}
	orig := key("1")
	if orig != key("2") {
		t.Fatal("same inputs expired")
	}
	write(t, root, "lib/util.ts", "export const code=1")
	added := key("1")
	if added == orig {
		t.Fatal("unindexed addition invisible")
	}
	ix.paths = append(ix.paths, "lib/util.ts")
	both := key("1")
	if both == added || both != key("2") {
		t.Fatal("membership not pinned")
	}
	write(t, root, "lib/util.ts", "export const code=2")
	if key("1") == both {
		t.Fatal("unindexed edit invisible")
	}
	write(t, root, "lib/util.ts", strings.Repeat("x", deliveryFileBytes+1))
	if key("1") == key("2") {
		t.Fatal("over-budget scope lost index dependency")
	}
	write(t, root, "lib/util.ts", "export const code=2")
	write(t, root, "lib/nested/helper.ts", "// new")
	if key("1") == key("2") {
		t.Fatal("nested folder incorrectly covered")
	}
	scope.Target["glob"] = "docs/guide.md"
	ix.paths = []string{"docs/guide.md"}
	write(t, root, "docs/guide.md", "Usage")
	exact := key("1")
	if exact != key("2") {
		t.Fatal("exact companion file expired")
	}
	write(t, root, "docs/guide.md", "Commands")
	if exact == key("1") {
		t.Fatal("companion file change hidden")
	}
	e.Checks = e.Checks[:1]
	if key("1") == key("2") {
		t.Fatal("scope without symbol treated as backed")
	}
}
