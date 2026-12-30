package hook

import (
	"bytes"
	"encoding/json"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
)

func TestRecallRankWithholdsUnsupportedCodeFacts(t *testing.T) {
	docsID := entries.CodeFactID("follow\n.github/pull_request_template.md\nCHANGELOG.md")
	keepID := "mx_keepchangelog01"
	docs := &entries.Entry{
		ID: docsID, Kind: "procedure", Scope: []string{"**"}, Status: "active", Evidence: "mined",
		Source:  entries.Source{Type: "docs", Ref: ".github/pull_request_template.md", Producer: "code-facts"},
		When:    []entries.Trigger{{Type: "file", Match: "literal", Pattern: "CHANGELOG.md"}},
		OneLine: "This pull request must update the changelog",
		Text:    "This pull request must update the changelog.",
	}
	keep := &entries.Entry{
		ID: keepID, Kind: "procedure", Scope: []string{"**"}, Status: "active",
		Source:  entries.Source{Type: "person", Ref: "typed note"},
		OneLine: "Please update the changelog.",
		Text:    "Please update the changelog.",
	}
	input, _ := json.Marshal(map[string]any{
		"query": "changelog", "recall": true, "entries": []*entries.Entry{docs, keep},
	})
	var out bytes.Buffer
	if code := recallRank(bytes.NewReader(input), &out); code != 0 {
		t.Fatalf("exit %d: %s", code, out.String())
	}
	var reply struct {
		OK      bool `json:"ok"`
		Results []struct {
			Ranked []struct {
				ID string `json:"id"`
			} `json:"ranked"`
		} `json:"results"`
	}
	if err := json.Unmarshal(out.Bytes(), &reply); err != nil || !reply.OK || len(reply.Results) != 1 {
		t.Fatalf("reply %s", out.String())
	}
	got := map[string]bool{}
	for _, row := range reply.Results[0].Ranked {
		got[row.ID] = true
	}
	if got[docsID] || !got[keepID] {
		t.Fatalf("recall ranked %v", got)
	}
}
