package delivery

import (
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestShellPrefixEvidence(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			const snippet = "---\ntitle: Example\n---\n"
			f.file("lib/docs.md", "Heading\nExample:\n"+snippet)
			f.file("lib/package.json", `{"example":{"scripts":{"run":"test"}}}`)
			entry := &entries.Entry{Scope: []string{"lib/**"}, OneLine: "When a documentation title changes, retain the short menu label."}
			for _, tc := range []struct {
				command, output string
				hint            byte
			}{
				{"cat lib/docs.md | tail -n 3", snippet, metadataRead},
				{"Get-Content lib/docs.md | Select -Skip 2 -First 3", snippet, metadataRead},
				{"cat lib/package.json | jq '.example'", `{"scripts":{"run":"test"}}`, manifestRead},
			} {
				event := f.event(postKind(agent), shell(tc.command, tc.output, true))
				for _, v := range views(event, nil) {
					if v.name == contract.ToolRead && matchesFolder(tc.hint, entry, v) {
						t.Errorf("filtered command supplied file prefix: %s", tc.command)
					}
				}
			}
		})
	}
}
