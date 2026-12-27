package delivery

import (
	"fmt"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/check"
	"github.com/mex-memory/mex/native/internal/crossing"
)

// A deliberate edit explains a failed pattern check in the edited file.
// The same edit cannot explain a changed review or a failure elsewhere.
func TestLearnedCrossingRequiresIndependentEvidence(t *testing.T) {
	const id = "mx_layer1"
	const url = "https://github.com/acme/app/pull/4#discussion_r1"
	const target = "apps/api/dates.ts"
	const other = "apps/api/other.ts"
	hash := "sha256:" + strings.Repeat("ab", 32)
	for _, tc := range []struct {
		name, state, crossed, want string
		age                        time.Duration
	}{
		{"same file", "same", target, held, 0},
		{"different file", "same", other, broken, 0},
		{"review edited", "edited", target, broken, 0},
		{"review deleted", "deleted", target, broken, 0},
		{"review unavailable", "unavailable", target, broken, 0},
		{"review lapsed", "same", target, broken, check.LinkLapse + time.Hour},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stageQueue(t)
			f := newFixture(t)
			f.file(target, "export {}")
			f.file(other, "export {}")
			s := layerSpec(id, "Avoid moment.", "review", "review", "learn-deeper", "complete")
			s.checks = append(s.checks, fmt.Sprintf("    - kind: source\n      role: supporting\n      target: {url: %q}\n      saw: {hash: %q}\n      files: {}\n", url, hash))
			f.entry(s)
			f.linkObservation(url, hash, "same", time.Now())
			if got := stageVerdict(t, f, id); got != held {
				t.Fatalf("before the edit: got %q, want held", got)
			}
			if err := crossing.Note(f.dir, f.root, id, tc.crossed); err != nil {
				t.Fatal(err)
			}
			if tc.crossed != target {
				f.file(tc.crossed, "import m from 'moment'\nexport {}")
			}
			f.file(target, "import m from 'moment'\nexport {}")
			f.linkObservation(url, hash, tc.state, time.Now().Add(-tc.age))
			verify := func(when string) {
				t.Helper()
				if got := ruleAction(t, f, id); (got == "given") != (tc.want == held) {
					t.Errorf("%s: action %s, want verdict %s", when, got, tc.want)
				}
			}
			verify("before stage")
			if got := stageVerdict(t, f, id); got != tc.want {
				t.Errorf("stage: got %q, want %s", got, tc.want)
			}
			verify("after stage")
		})
	}
}

func TestLearnedCrossingEndsForTheCommittedFile(t *testing.T) {
	const id = "mx_layer1"
	const target = "apps/api/dates.ts"
	const other = "apps/api/other.ts"
	stageQueue(t)
	f := newFixture(t)
	f.file(target, "export {}")
	f.file(other, "export {}")
	gitCmd(t, f.root, "init")
	gitCmd(t, f.root, "add", target, other)
	gitCmd(t, f.root, "commit", "-m", "base")
	f.entry(layerSpec(id, "Avoid moment.", "review", "review", "learn-deeper", "complete"))
	if got := stageVerdict(t, f, id); got != held {
		t.Fatalf("before the edit: got %q, want held", got)
	}
	for _, rel := range []string{target, other} {
		if err := crossing.Note(f.dir, f.root, id, rel); err != nil {
			t.Fatal(err)
		}
		f.file(rel, "import m from 'moment'\nexport {}")
	}
	if got := ruleAction(t, f, id); got != "given" {
		t.Fatalf("dirty target: got %q, want given", got)
	}
	gitCmd(t, f.root, "add", target)
	gitCmd(t, f.root, "commit", "-m", "only the checked file")
	if !crossing.Open(f.dir, f.root).Keeps(id, other) {
		t.Fatal("uncommitted crossing was lost")
	}
	if got := ruleAction(t, f, id); got == "given" {
		t.Fatal("the remaining dirty file kept a committed failure alive")
	}
	if got := stageVerdict(t, f, id); got != broken {
		t.Fatalf("committed target: got %q, want broken", got)
	}
}
