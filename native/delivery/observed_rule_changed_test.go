package delivery

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

const (
	observedClaim     = "Keep the captured listener port from the last session."
	authoredClaim     = "Keep the service listener on the agreed port."
	observedAnti      = "legacyCors"
	observedFile      = "src/config.ts"
	observedHeldSrc   = "const legacyCors = true\nexport const PORT = 3412\n"
	observedChanged   = "const legacyCors = true\nexport const PORT = 5100\n"
	observedValueHeld = "    - kind: value\n      role: supporting\n      target: {file: src/config.ts, symbol: PORT}\n      saw: {value: 3412}\n      files: {}\n"
	observedValueFull = "    - kind: value\n      role: complete\n      target: {file: src/config.ts, symbol: PORT}\n      saw: {value: 3412}\n      files: {}\n"
)

func observedRule(id, level, evidence, source, claim, check string) spec {
	return spec{
		id: id, kind: "rule", level: level, scope: "src/**", oneLine: claim,
		when: []string{"anti:" + observedAnti}, evidence: evidence, source: source,
		ref: "capture journal", checks: []string{check},
	}
}

func touchObserved(f *fixture, body string) string {
	path := f.file(observedFile, body)
	return f.send(f.event(contract.PostToolBatch, read(path, body)))
}

func TestObservedCheckedRuleChangedDoesNotRepeatStaleClaim(t *testing.T) {
	for _, level := range []string{"personal", "team"} {
		t.Run(level+"/saved-changed", func(t *testing.T) {
			f := newFixture(t)
			id := "mx_obscors1"
			f.file(observedFile, observedHeldSrc)
			f.entry(observedRule(id, level, "observed", "observed", observedClaim, observedValueHeld))
			if got := stageVerdict(t, f, id); got != held {
				t.Fatalf("initial verdict %q, want held", got)
			}
			f.setIntent("working")
			mustHave(t, touchObserved(f, observedHeldSrc), observedClaim)

			f.file(observedFile, observedChanged)
			f.session = "live-stale"
			f.setIntent("working")
			if ctx := touchObserved(f, observedChanged); strings.Contains(ctx, observedClaim) {
				t.Fatalf("live stale held delivered the observed claim: %s", ctx)
			}

			if got := stageVerdict(t, f, id); got != changed {
				t.Fatalf("saved verdict %q, want changed", got)
			}
			f.session = "saved-changed"
			f.setIntent("working")
			ctx := touchObserved(f, observedChanged)
			if strings.Contains(ctx, observedClaim) {
				t.Fatalf("saved changed repeated the stale observed claim: %s", ctx)
			}
			mustHave(t, ctx, "MEX has a note on `PORT`", observedFile)
		})

		t.Run(level+"/held", func(t *testing.T) {
			f := newFixture(t)
			id := "mx_obscors2"
			f.file(observedFile, observedHeldSrc)
			f.entry(observedRule(id, level, "observed", "observed", observedClaim, observedValueHeld))
			if got := stageVerdict(t, f, id); got != held {
				t.Fatalf("verdict %q, want held", got)
			}
			f.setIntent("working")
			mustHave(t, touchObserved(f, observedHeldSrc), observedClaim)
		})

		t.Run(level+"/broken", func(t *testing.T) {
			f := newFixture(t)
			id := "mx_obscors3"
			f.file(observedFile, observedHeldSrc)
			f.entry(observedRule(id, level, "observed", "observed", observedClaim, observedValueFull))
			if got := stageVerdict(t, f, id); got != held {
				t.Fatalf("initial verdict %q, want held", got)
			}
			f.file(observedFile, observedChanged)
			if got := stageVerdict(t, f, id); got != broken {
				t.Fatalf("saved verdict %q, want broken", got)
			}
			f.setIntent("working")
			if ctx := touchObserved(f, observedChanged); strings.Contains(ctx, observedClaim) || strings.Contains(ctx, "MEX has a note") {
				t.Fatalf("broken observed rule was delivered: %s", ctx)
			}
		})

		t.Run(level+"/missing-pointer", func(t *testing.T) {
			f := newFixture(t)
			id := "mx_obscors4"
			f.file(observedFile, observedHeldSrc)
			f.file("src/other.ts", "const legacyCors = true\n")
			f.entry(observedRule(id, level, "observed", "observed", observedClaim, observedValueHeld))
			if got := stageVerdict(t, f, id); got != held {
				t.Fatalf("initial verdict %q, want held", got)
			}
			if err := os.Remove(filepath.Join(filepath.FromSlash(f.root), filepath.FromSlash(observedFile))); err != nil {
				t.Fatal(err)
			}
			if got := stageVerdict(t, f, id); got != changed {
				t.Fatalf("saved verdict %q, want changed", got)
			}
			f.setIntent("working")
			other := f.file("src/other.ts", "const legacyCors = true\n")
			ctx := f.send(f.event(contract.PostToolBatch, read(other, "const legacyCors = true\n")))
			if strings.Contains(ctx, observedClaim) {
				t.Fatalf("missing pointer repeated the stale observed claim: %s", ctx)
			}
			if strings.Contains(ctx, "MEX has a note") {
				t.Fatalf("missing pointer invented a location: %s", ctx)
			}
		})

		t.Run(level+"/authored-policy", func(t *testing.T) {
			f := newFixture(t)
			id := "mx_authpol1"
			f.file(observedFile, observedHeldSrc)
			f.entry(observedRule(id, level, "person", "person", authoredClaim, observedValueHeld))
			if got := stageVerdict(t, f, id); got != held {
				t.Fatalf("initial verdict %q, want held", got)
			}
			f.file(observedFile, observedChanged)
			if got := stageVerdict(t, f, id); got != changed {
				t.Fatalf("saved verdict %q, want changed", got)
			}
			f.setIntent("working")
			mustHave(t, touchObserved(f, observedChanged), authoredClaim)
		})

		t.Run(level+"/mixed-source", func(t *testing.T) {
			f := newFixture(t)
			id := "mx_mixsrc01"
			f.file(observedFile, observedHeldSrc)
			f.entry(observedRule(id, level, "observed", "person", authoredClaim, observedValueHeld))
			if got := stageVerdict(t, f, id); got != held {
				t.Fatalf("initial verdict %q, want held", got)
			}
			f.file(observedFile, observedChanged)
			if got := stageVerdict(t, f, id); got != changed {
				t.Fatalf("saved verdict %q, want changed", got)
			}
			f.setIntent("working")
			mustHave(t, touchObserved(f, observedChanged), authoredClaim)
		})
	}
}

func TestObservedCheckedRuleZeroCheckAndLearnedStayOnTheirPaths(t *testing.T) {
	t.Run("zero-check", func(t *testing.T) {
		f := newFixture(t)
		f.entry(spec{id: "mx_obszero1", kind: "rule", level: "personal", scope: "src/**", oneLine: observedClaim,
			when: []string{"anti:" + observedAnti}, evidence: "observed", source: "observed", ref: "capture journal"})
		f.verdict("mx_obszero1", changed)
		f.setIntent("working")
		mustHave(t, touchObserved(f, observedChanged), observedClaim)
	})
	t.Run("preference", func(t *testing.T) {
		f := newFixture(t)
		f.entry(spec{id: "mx_prefer01", kind: "rule", level: "personal", scope: "**", oneLine: "I prefer small commits.", when: []string{"anti:TODO"}})
		f.setIntent("working")
		mustHave(t, f.send(f.event(contract.PostToolBatch, read(f.file("a.ts", "TODO"), "TODO"))), "small commits")
	})
	t.Run("learned", func(t *testing.T) {
		f := newFixture(t)
		const id = "mx_deepobs0123456789abcdef01234567"
		f.file("policy.json", `{"active":true}`)
		f.file(observedFile, observedHeldSrc)
		f.heldLearned(spec{id: id, kind: "rule", level: "personal", scope: "src/**", oneLine: observedClaim,
			source: "review", evidence: "review", producer: "learn-deeper",
			checks: []string{observedValueHeld}})
		f.file(observedFile, observedChanged)
		_ = stageVerdict(t, f, id)
		f.start("startup")
		ctx := touchObserved(f, observedChanged)
		if strings.Contains(ctx, observedClaim) {
			t.Fatalf("learned changed path restated the claim: %s", ctx)
		}
	})
}
