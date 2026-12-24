package delivery

import (
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

// The generated-file pitfall reaches the agent at the edit itself, however it
// edits the file. Stop no longer checks it, so this is the only nudge.
func TestGeneratedPitfallReachesEveryWayToEditTheFile(t *testing.T) {
	const want = "Files under `src/gen/` are generated"
	for _, agent := range []string{"claude-code", "codex"} {
		for _, tc := range []struct {
			name string
			tool func(path string) contract.Tool
		}{
			{"edit", func(p string) contract.Tool { return edit(p, "y") }},
			{"write", func(p string) contract.Tool { return write(p, "// DO NOT EDIT\ny\n", "ok") }},
			{"patch", func(p string) contract.Tool {
				return contract.Tool{Name: contract.ToolPatch, RawName: "apply_patch", Input: contract.ToolInput{Files: []contract.PatchFile{{Path: p, Kind: "update",
					Hunks: []contract.Hunk{{Old: "x", New: "y"}}}}}, Output: &contract.ToolOutput{Text: "ok", OK: true}}
			}},
			{"sed in place", func(string) contract.Tool { return shell("sed -i 's/x/y/' src/gen/api.ts", "", true) }},
			{"redirect", func(string) contract.Tool { return shell("printf 'y\n' > src/gen/api.ts", "", true) }},
		} {
			t.Run(agent+"/"+tc.name, func(t *testing.T) {
				f := newFixture(t)
				f.agent = agent
				generatedPitfall(f)
				p := f.file("src/gen/api.ts", "// DO NOT EDIT\nx\n")
				f.start("startup")
				kind := contract.PostTool
				if agent == "claude-code" {
					kind = contract.PostToolBatch
				}
				mustHave(t, f.send(f.event(kind, tc.tool(p))), want)
				if again := f.send(f.event(kind, tc.tool(p))); strings.Contains(again, want) {
					t.Fatalf("the hint came twice:\n%s", again)
				}
			})
		}
	}
}
