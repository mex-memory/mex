package delivery

import (
	"fmt"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

func TestTrialAppliesToBroadLanguageOnlyWithEvidence(t *testing.T) {
	f := newFixture(t)
	const claim = "Use `checkedWriter` in export jobs."
	f.heldLearned(spec{id: "mx_review1", kind: "rule", scope: "**/*.go", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: claim})
	p := f.file("src/a.go", "package src")
	f.start("startup")
	if got := f.send(f.event(contract.PostToolBatch, read(p, "package src"))); strings.Contains(got, claim) {
		t.Errorf("generic language glob consumed the trial: %s", got)
	}
	mustHave(t, f.send(f.event(contract.PostToolBatch, read(p, "checkedWriter(data)"))), claim)
}

func TestTrialTouchLeavesRoomForNextRead(t *testing.T) {
	f := newFixture(t)
	claims := []string{
		"Use the transaction connection for each batched insert into the journal.",
		"Serialize metrics with integer sample counts before emitting the final report.",
		"Wait for pending requests to close before shutting down the scheduler.",
		"Encrypt all persisted payment details with a unique key for each invoice.",
		"Schedule an isolated task when running the weekly cleanup for archived messages.",
		"Check that the operation has completed before emitting a change notification.",
		"Retry after the specified delay if the server rejects a temporary connection.",
		"Assign each active session its own queue and independent error handler.",
	}
	for i, claim := range claims {
		f.heldLearned(spec{id: fmt.Sprintf("mx_trial%d", i), kind: "rule", scope: "src/core.ts", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: claim})
	}
	p := f.file("src/core.ts", "export {}")
	f.start("startup")
	send := func() string { return f.send(f.event(contract.PostToolBatch, read(p, "export {}"))) }
	first := send()
	if n := strings.Count(first, "[learned, trial]"); n == 0 || n == len(claims) {
		t.Errorf("expected a bounded first message, got %d trials", n)
	}
	second := send()
	mustHave(t, second, "[learned, trial]")
	for _, claim := range claims {
		if strings.Contains(first, claim) && strings.Contains(second, claim) {
			t.Error("repeated trial", claim)
		}
	}
}

func TestBroadTrialWaitsForNamedCode(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			const claim = "Use `safeLookup` instead of `rawLookup`."
			f.heldLearned(spec{id: "mx_review1", kind: "rule", scope: "**", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: claim})
			p := f.file("src/a.ts", "rawLookup(value)")
			f.start("startup")
			send := func(body string) string {
				var tool contract.Tool
				if agent == "codex" {
					tool = shell("cat src/a.ts", body, true)
				} else {
					tool = read(p, body)
				}
				return f.send(f.event(postKind(agent), tool))
			}
			if got := send("rawLookupOther(value) + δrawLookup(value) + rawLookup$() + RAWLOOKUP()"); strings.Contains(got, claim) {
				t.Errorf("unrelated read consumed the rule: %s", got)
			}
			if got := send("rawLookup(value)"); !strings.Contains(got, claim) || !strings.Contains(got, "trial") {
				t.Errorf("matching read missing trial: %s", got)
			}
			if got := send("rawLookup(value)"); strings.Contains(got, claim) {
				t.Errorf("rule repeated: %s", got)
			}
		})
	}
}

func TestScopedTrialKeepsLabelWithoutNamedCode(t *testing.T) {
	f := newFixture(t)
	const claim = "Use `safeLookup` for this adapter."
	f.heldLearned(spec{id: "mx_review1", kind: "rule", scope: "src/adapter/**", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: claim})
	p := f.file("src/adapter/index.ts", "export {}")
	f.start("startup")
	got := f.send(f.event(contract.PostToolBatch, read(p, "export {}")))
	mustHave(t, got, claim, "trial")
}

func TestRepoTrialNeedsRelevantTouch(t *testing.T) {
	for _, tc := range []struct{ line, related string }{
		{"Never call `OldWriter(strict=true)` from workers.", "w := OldWriter(strict=false)"},
		{"Use `lib.safe` for this operation.", "lib.safe(args)"},
		{"Run integration tests with isolated databases.", "func integrationTests() { }"},
	} {
		t.Run(tc.line, func(t *testing.T) {
			f := newFixture(t)
			f.heldLearned(spec{id: "mx_review1", kind: "rule", scope: "**", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: tc.line})
			p := f.file("src/a.ts", tc.related)
			f.start("startup")
			if got := f.send(f.event(contract.PostToolBatch, read(p, "export const thing = 2"))); strings.Contains(got, tc.line) {
				t.Errorf("unrelated read: %s", got)
			}
			mustHave(t, f.send(f.event(contract.PostToolBatch, read(p, tc.related))), tc.line)
		})
	}
}

func TestHandInBoundsUnconfirmedRemindersAndKeepsStrongRule(t *testing.T) {
	f := newFixture(t)
	for _, id := range []string{"mx_trial1", "mx_trial2", "mx_trial3"} {
		f.heldLearned(processSpec(spec{id: id, label: "Learned, trial. Learned from 1 PR", oneLine: "Add a changelog for " + id + " before you push.", practice: uncheckedPracticeYAML}))
	}
	f.heldLearned(processSpec(spec{id: "mx_strong", oneLine: "Sign commits before you push."}))
	first := handInOn(f, denying(f), "git commit -m save", "src/a.ts")
	if first.Decision != contract.Deny || !strings.Contains(first.Reason, "Sign commits") || strings.Count(first.Context, "(learned, trial)") != 1 {
		t.Fatalf("first reminder: %+v", first)
	}
	second := handInOn(f, denying(f), "git push", "src/a.ts")
	if second.Decision != "" || second.Context == first.Context || strings.Count(second.Context, "(learned, trial)") != 1 {
		t.Fatalf("next reminder: %+v", second)
	}
}

func TestRepoTrialNeedsConnectedEvidence(t *testing.T) {
	for _, tc := range []struct{ claim, unrelated, related string }{
		{"For the custom release build, run `compiler build archive --cpu=arm --release`.", "package compiler\nfunc build() { release := 1 }", "compiler build archive --cpu=arm --release"},
		{"Use isolated integration tests for the new adapter.", "integration.NewHandler()\nfunc testsForEverything() {}", "func integrationTests() {}"},
	} {
		f := newFixture(t)
		f.heldLearned(spec{id: "mx_review1", kind: "rule", scope: "**", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: tc.claim})
		p := f.file("src/a.go", tc.related)
		f.start("startup")
		if got := f.send(f.event(contract.PostToolBatch, read(p, tc.unrelated))); strings.Contains(got, tc.claim) {
			t.Errorf("shared words spent a trial: %s", got)
		}
		mustHave(t, f.send(f.event(contract.PostToolBatch, read(p, tc.related))), tc.claim)
	}
}

func TestTrialFileTargetNeedsTheNamedFolderAndExtension(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			const line = "Keep `.adoc` files under `guide/pages/` consistent with `README.md`."
			f.heldLearned(spec{id: "mx_review1", kind: "rule", scope: "**", source: "docs", evidence: "docs", producer: "learn-deeper", label: "Learned, trial. Learned from a guide", oneLine: line})
			f.start("startup")
			send := func(rel string, interrupted bool) string {
				p := f.file(rel, "example")
				tool := read(p, "example")
				if agent == "codex" {
					tool = shell("cat "+rel, "example", true)
				}
				tool.Output.Interrupted = interrupted
				return f.send(f.event(postKind(agent), tool))
			}
			for _, rel := range []string{"other/a.adoc", "guide/pages-old/a.adoc", "guide/pages/a.adoc.bak", "guide/pages/a.md", "other/guide/pages/a.adoc", "guide/pages/.adoc"} {
				if got := send(rel, false); strings.Contains(got, line) {
					t.Fatalf("%s spent the trial: %s", rel, got)
				}
			}
			const rel = "guide/pages/tutorial/start.adoc"
			if got := send(rel, true); strings.Contains(got, line) {
				t.Fatalf("interrupted read spent the trial: %s", got)
			}
			mustHave(t, send(rel, false), line)
			if got := send(rel, false); strings.Contains(got, line) {
				t.Fatalf("duplicate: %s", got)
			}
		})
	}
}

func TestTrialFileTargetDoesNotInventConnections(t *testing.T) {
	for _, tc := range []struct{ line, rel string }{
		{"Keep `.txt` files in `guide/pages/` short.", "guide/pages/a.go"},
		{"Check `.txt` files in `guide/` and `.sql` files under `examples/` against `README.md`.", "examples/sample.txt"},
		{"For `.ts` files under `lib/`, call `safeLookup` with a limit.", "lib/app.ts"},
		{"For `.ts` files under `lib/`, call `res.json()` with the model.", "lib/app.ts"},
		{"For `.ts` files under `lib/`, run `compiler build --release` with tracing.", "lib/app.ts"},
	} {
		if trialApplies(&entries.Entry{OneLine: tc.line}, toolView{rel: tc.rel}, "", &trialContext{}) {
			t.Errorf("%q fired on %s", tc.line, tc.rel)
		}
	}
}

func TestTrialFileTargetDoesNotOverrideStaleEvidence(t *testing.T) {
	f := newFixture(t)
	const line = "Keep `.toml` files within `examples/` consistent with `GUIDE.md`."
	f.heldLearned(spec{id: "mx_review1", kind: "rule", scope: "**", source: "docs", evidence: "docs", producer: "learn-deeper", label: "Learned, trial. Learned from a guide", oneLine: line})
	f.start("startup")
	f.file("policy.json", `{"active":false}`)
	p := f.file("examples/app.toml", "example = true")
	if got := f.send(f.event(postKind(f.agent), read(p, "example = true"))); strings.Contains(got, line) {
		t.Fatalf("stale trial shown: %s", got)
	}
}

func TestBroadTrialWaitsForRelevantFile(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			const api = "Pass a timezone to `renderClock`."
			const topic = "Preserve calendar dates when grouping payments."
			const manual = "Keep `.md` files under `guide/` consistent with `README.md`."
			const manifest = "Update the dependency versions in `package.json` together."
			for i, line := range []string{api, topic, manual, manifest} {
				f.heldLearned(spec{id: fmt.Sprintf("mx_trial%d", i), kind: "rule", scope: "**", source: "docs", evidence: "docs", producer: "learn-deeper", label: "Learned, trial. Learned from guide", oneLine: line})
			}
			f.start("startup")
			send := func(rel, text string) string {
				p := f.file(rel, text)
				tool := read(p, text)
				if agent == "codex" {
					tool = shell("cat "+rel, text, true)
				}
				return f.send(f.event(postKind(agent), tool))
			}
			doc := send("guide/history.md", "Changes in renderClock for calendar dates.")
			mustHave(t, doc, manual)
			pkg := send("package.json", `{"name":"calendar-dates"}`)
			mustHave(t, pkg, manifest)
			for _, got := range []string{doc, pkg, send("src/a.ts", "calendar('dates')"), send("src/b.ts", "calendar}\n  dates: []")} {
				if strings.Contains(got, api) || strings.Contains(got, topic) {
					t.Errorf("indirect mention spent a trial: %s", got)
				}
			}
			mustHave(t, send("src/c.ts", "renderClock(calendarDates)"), api, topic)
		})
	}
}

func TestBroadTrialConnectedTerms(t *testing.T) {
	e := &entries.Entry{OneLine: "Use shared definitions for every request."}
	for _, tc := range []struct {
		view toolView
		want bool
	}{
		{toolView{added: "sharedDefinitions"}, true},
		{toolView{removed: "shared_definitions"}, true},
		{toolView{added: "from '@org/shared-definitions'"}, true},
		{toolView{rel: "src/shared/definitions/reader.ts"}, true},
		{toolView{added: "shared", removed: "definitions"}, false},
		{toolView{added: "shared = definitions"}, false},
		{toolView{added: "shared\ndefinitions"}, false},
		{toolView{rel: "manual.rst", added: "shared definitions"}, false},
		{toolView{rel: "app/go.mod", removed: "org/shared-definitions"}, false},
	} {
		if got := trialApplies(e, tc.view, "", &trialContext{}); got != tc.want {
			t.Errorf("trialApplies(%+v) = %v", tc.view, got)
		}
	}
}

func TestTrialLibraryNeedsMatchingImport(t *testing.T) {
	const line = "Do not introduce Chronos in new tests."
	const php = `use Chronos\Test\MockTrait;`
	for _, tc := range []struct {
		body, rel string
		want      bool
	}{
		{php, "tests/unit.php", true},
		{"using Chronos.Test;", "Test.cs", true},
		{"from Chronos import Stub", "test.py", true},
		{"import Chronos from 'chronos'", "test.ts", true},
		{"use Chronos::Test;", "test.rs", true},
		{php, "docs/test.md", false},
		{php, "composer.json", false},
		{"// " + php, "test.php", false},
		{"return Chronos();", "test.php", false},
		{"return new TestClient();", "test.php", false},
		{"return new TestClient(ChronosAdapter);", "test.php", false},
		{`use ChronosV2\Test;`, "test.php", false},
		{`use chronos\Test;`, "test.php", false},
		{`use Other\Chronos;`, "test.php", false},
		{strings.Repeat(" ", 17000) + "\n" + php, "test.php", false},
	} {
		ctx := &trialContext{}
		view := toolView{rel: tc.rel}
		for _, other := range []string{"Avoid OtherTools in new tests.", "Document Chronos in new tests.", "Avoid Chronos with `legacyMode`."} {
			if trialApplies(&entries.Entry{OneLine: other}, view, tc.body, ctx) {
				t.Errorf("%q spent an unrelated trial in %s", other, tc.rel)
			}
		}
		if got := trialApplies(&entries.Entry{OneLine: line}, view, tc.body, ctx); got != tc.want {
			t.Errorf("%s: got %v for %.48q", tc.rel, got, tc.body)
		}
	}
}

func TestTrialReferenceFitsAfterClaims(t *testing.T) {
	trial := func(id, claim string) shaped {
		it := item(id, claim)
		it.Level = "personal"
		it.Entry.Source = entries.Source{Type: "review", Producer: "learn-deeper", Label: "Learned, trial. Learned from 1 PR", Ref: "https://github.com/acme/project/pull/42"}
		it.Hash = "revision1"
		line := entries.Label(it.Entry, "personal") + " " + claim
		it.Full, it.OneLine = line, line
		cost := entries.EstimateTokens(line)
		return shaped{candidate: candidate{item: it, moment: momentAnchor, tier: tierFolder, exempt: true}, verdict: held,
			action: "given", full: line, oneLine: line, fullTok: cost, lineTok: cost}
	}
	const ref = " [personal advisory from PR #42]"
	one := trial("mx_trial1", "Check the supplied address.")
	single := pack([]shaped{one}, nil)
	if len(single) != 1 || single[0].text != one.full || single[0].oneLine != one.oneLine || single[0].tokens != one.fullTok+8+entries.EstimateTokens(idSuffix(false, one.item.Entry.ID)) {
		t.Fatalf("missing or unpriced reference: %+v", single)
	}
	// Leave just enough room for two different claims, excluding references.
	a := trial("mx_trial2", strings.Repeat("a", 350))
	b := trial("mx_trial3", strings.Repeat("b", 350))
	plan := pack([]shaped{a, b}, nil)
	if len(plan) != 2 || plan[0].tokens+plan[1].tokens > momentTarget {
		t.Fatalf("bad trial budget: %+v", plan)
	}
	for i, p := range plan {
		if p.heldBack || p.form != "full" || strings.Contains(p.text, ref) || !strings.HasPrefix(p.text, entries.TrialLabel+" ") {
			t.Fatalf("reference crowded out reminder: %+v", p)
		}
		hash := requestCandidates(plan)[i].ContentHash
		if hash != contentHash(p.item.Hash+"\n"+p.text) || !matchesGiven(p.item, p.item.Full, hash) {
			t.Fatal("compact form did not survive resume")
		}
		p.item.Hash = "revision2"
		if matchesGiven(p.item, p.item.Full, hash) {
			t.Fatal("accepted a different revision")
		}
	}
}

func TestBroadTrialLibraryBothAgents(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f := newFixture(t)
			f.agent = agent
			const claim = "Avoid Horology in new code."
			f.heldLearned(spec{id: "mx_import1", kind: "rule", scope: "**", source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: claim})
			f.start("startup")
			send := func(body string) string {
				p := f.file("src/lib.py", body)
				tool := read(p, body)
				if agent == "codex" {
					tool = shell("cat src/lib.py", body, true)
				}
				return f.send(f.event(postKind(agent), tool))
			}
			if got := send("# from Horology import Timer"); strings.Contains(got, claim) {
				t.Fatalf("a comment spent the trial: %s", got)
			}
			const usage = "from Horology import Timer"
			mustHave(t, send(usage), claim, "[learned, trial]")
			if got := send(usage); strings.Contains(got, claim) {
				t.Fatalf("repeated trial: %s", got)
			}
		})
	}
}
