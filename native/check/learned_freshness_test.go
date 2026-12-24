package check

import (
	"testing"

	"github.com/mex-memory/mex/native/internal/rulechange"
)

// A model can interpret a changed observation. It cannot supply a missing
// one, even if a second check has put the entry in the judge's queue.
func TestLearnedConfirmationRequiresReadableEvidence(t *testing.T) {
	for _, tc := range []struct {
		name   string
		status Status
		now    any
		want   string
	}{
		{"edited", Fail, "new hash", Held},
		{"no current observation of edit", Fail, nil, Changed},
		{"deleted", Gone, nil, Changed},
		{"unreadable or lapsed", Floor, nil, Changed},
	} {
		t.Run(tc.name, func(t *testing.T) {
			res := Result{Verdict: Changed, Checks: []CheckResult{
				{Role: Complete, Kind: "scope", Status: Pass},
				{Role: Supporting, Kind: "source", Status: tc.status, Now: tc.now},
			}}
			settle(&res, nil, true, true)
			if res.Verdict != tc.want || (res.Label != "") != (tc.want == Held) {
				t.Fatalf("want %s, got %+v", tc.want, res)
			}
		})
	}
	res := Result{Verdict: Held, Checks: []CheckResult{{Role: Complete, Kind: "scope", Status: Pass}}}
	settle(&res, &rulechange.Signal{Pending: true}, true, true)
	if res.Verdict != Changed || res.Label != "" {
		t.Fatalf("an unresolved rule change was overridden: %+v", res)
	}
}
