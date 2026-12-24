package delivery

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestHandInRoutingParity(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "test", "fixtures", "knowledge", "hand-in.json"))
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Line   string
		HandIn bool
		When   []string
	}
	if err := json.Unmarshal(data, &cases); err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		e := &entries.Entry{ID: "mx_deeprouting", Kind: "rule", OneLine: tc.Line}
		for _, trigger := range tc.When {
			e.When = append(e.When, entries.Trigger{Type: trigger})
		}
		if processRule(e) != tc.HandIn {
			t.Errorf("hand-in should be %v for %q with triggers %v", tc.HandIn, tc.Line, tc.When)
		}
	}
}

func TestHandInLegacyAdviceAtTheRightMoment(t *testing.T) {
	f := newFixture(t)
	const code = "Merge overlapping intervals before dispatch."
	const process = "Target bug-fix PRs to stable."
	f.heldLearned(processSpec(spec{oneLine: code, scope: "src/**", when: []string{}, practice: "omit"}))
	f.heldLearned(processSpec(spec{id: "mx_review2", oneLine: process, when: []string{}, practice: uncheckedPracticeYAML}))
	f.start("startup")
	path := f.file("src/a.ts", "const intervals = []")
	got := f.send(f.event(contract.PostToolBatch, read(path, "const intervals = []")))
	if !strings.Contains(got, code) || strings.Contains(got, process) {
		t.Errorf("first read: %q", got)
	}
	reply := handInOn(f, denying(f), "git commit -m save", "src/a.ts")
	if !strings.Contains(reply.Context, process) || strings.Contains(reply.Context, code) || reply.Decision != "" {
		t.Errorf("commit: %+v", reply)
	}
}
