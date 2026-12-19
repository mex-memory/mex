package entries

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// practice.test.ts reads the same cases, so the two classifiers can't drift.
func TestVersionPinned(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("testdata", "version-pins.json"))
	if err != nil {
		t.Fatal(err)
	}
	var cases []struct {
		Name, Line string
		Scope      []string
		Pinned     bool
	}
	if err := json.Unmarshal(data, &cases); err != nil || len(cases) == 0 {
		t.Fatalf("%d cases: %v", len(cases), err)
	}
	for _, tc := range cases {
		t.Run(tc.Name, func(t *testing.T) {
			if got := (&Entry{OneLine: tc.Line, Scope: tc.Scope}).VersionPinned(); got != tc.Pinned {
				t.Fatalf("pinned=%v, want %v: %s", got, tc.Pinned, tc.Line)
			}
		})
	}
}
