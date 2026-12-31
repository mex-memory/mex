package delivery

import (
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/check"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/record/place"
)

// stageQueue counts the stages a hook queues, in place of a detached run.
func stageQueue(t *testing.T) *atomic.Int32 {
	t.Helper()
	var n atomic.Int32
	saved := QueueStage
	QueueStage = func(string, string, string) { n.Add(1) }
	t.Cleanup(func() { QueueStage = saved })
	return &n
}

// touch is the agent's own call after a tool ran: one batch on Claude Code,
// one tool on Codex.
func (f *fixture) touch(tools ...contract.Tool) string {
	f.t.Helper()
	if f.agent == "codex" {
		var out []string
		for _, tool := range tools {
			out = append(out, f.send(f.event(contract.PostTool, tool)))
		}
		return strings.Join(out, "\n")
	}
	return f.send(f.event(contract.PostToolBatch, tools...))
}

// One call that touches many held rules gives every one of them: no shared
// deadline turns the later ones into pointers. Each rule carries the checks
// review rules carry (a scope over an indexed folder, its source link and a
// code check), so each one costs what it costs in a real checkout.
func TestOneTouchGivesEveryHeldRuleInScope(t *testing.T) {
	const url = "https://github.com/acme/app/pull/4#discussion_r1"
	hash := "sha256:" + strings.Repeat("ab", 32)
	checks := []string{
		"    - kind: scope\n      role: complete\n      target: {glob: \"src/**\"}\n      saw: {count: 1}\n      files: {}\n",
		fmt.Sprintf("    - kind: source\n      role: supporting\n      target: {url: %q}\n      saw: {hash: %q}\n      files: {}\n", url, hash),
	}
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			queued := stageQueue(t)
			f := rescueFixture(t)
			f.agent = agent
			files := map[string][]plantedSymbol{}
			// An area, not most of the code, so the rules are the area's own.
			for i := range 300 {
				if i < 100 {
					files[fmt.Sprintf("src/m%d/f%d.ts", i%20, i)] = nil
				}
				files[fmt.Sprintf("lib/m%d/f%d.ts", i%20, i)] = nil
				files[fmt.Sprintf("app/m%d/f%d.ts", i%20, i)] = nil
			}
			plantIndex(t, f, files)
			f.linkObservation(url, hash, "same", time.Now())
			// As many as one touch has room for: the budget, not the clock, is the limit.
			const n = 20
			for i := range n {
				f.heldLearned(spec{id: fmt.Sprintf("mx_deep%032x", i+1), kind: "rule", scope: "src/**", source: "review", evidence: "review",
					producer: "learn-deeper", oneLine: fmt.Sprintf("Keep loader %d small.", i+1), checks: append([]string(nil), checks...)})
			}
			f.start("startup")
			got := f.touch(read(f.file("src/m1/f1.ts", "export {}"), "export {}"))
			for i := range n {
				mustHave(t, got, fmt.Sprintf("Keep loader %d small.", i+1))
			}
			if strings.Contains(got, "re-checking") {
				t.Fatalf("a held rule went out as a pointer: %s", got)
			}
			if queued.Load() != 0 {
				t.Fatalf("current stored verdicts queued a stage")
			}
		})
	}
}

// A file the rule rests on is edited during the session. The hook decides
// the rule again from the new bytes: still true is given, no longer true is
// withheld. When more rules changed than one call decides, the rest are
// pointers and the stage is queued for them.
func TestAnEditMidSessionIsDecidedAtTheNextTouch(t *testing.T) {
	for _, tc := range []struct {
		name, policy string
		rules        int
		given        int
	}{
		{"still true", `{"active": true}`, 1, 1},
		{"no longer true", `{"active":false}`, 1, 0},
		{"more changed than one call decides", `{"active": true}`, check.LearnedEvaluations + 1, check.LearnedEvaluations},
	} {
		t.Run(tc.name, func(t *testing.T) {
			queued := stageQueue(t)
			f := newFixture(t)
			for i := range tc.rules {
				f.heldLearned(spec{id: fmt.Sprintf("mx_deep%032x", i+1), kind: "rule", scope: "src/**", source: "review", evidence: "review",
					producer: "learn-deeper", oneLine: fmt.Sprintf("Use checked loader %d.", i+1)})
			}
			f.start("startup")
			f.file("policy.json", tc.policy)
			got := f.touch(read(f.file("src/a.ts", "export {}"), "export {}"))
			given, pointers := 0, strings.Count(got, "MEX is re-checking a learned rule")
			for i := range tc.rules {
				if strings.Contains(got, fmt.Sprintf("Use checked loader %d.", i+1)) {
					given++
				}
			}
			if given != tc.given || pointers != tc.rules-tc.given && tc.policy != `{"active":false}` {
				t.Fatalf("want %d given and %d pointers, got %d and %d: %s", tc.given, tc.rules-tc.given, given, pointers, got)
			}
			if tc.policy == `{"active":false}` && pointers != 0 {
				t.Fatalf("a rule that no longer holds went out as a pointer: %s", got)
			}
			// The stored verdicts are for the old bytes: the stage is asked to
			// store new ones, so the next call reads them.
			if queued.Load() == 0 {
				t.Fatalf("no stage queued for rules decided in the hook")
			}
		})
	}
}

// Codex reports a shell read or a patch after it ran. Each of these brings
// the rule for the file it touched.
func TestCodexShellReadsAndPatchesBringTheRule(t *testing.T) {
	const claim = "Use the checked loader."
	for name, tool := range map[string]func(p string) contract.Tool{
		"cat":    func(string) contract.Tool { return shell("cat src/a.ts", "export {}", true) },
		"sed -n": func(string) contract.Tool { return shell("sed -n '1,20p' src/a.ts", "export {}", true) },
		"rg":     func(string) contract.Tool { return shell("rg -n export src/a.ts", "1:export {}", true) },
		"Get-Content": func(p string) contract.Tool {
			return shell(fmt.Sprintf("Get-Content -LiteralPath '%s'", p), "export {}", true)
		},
		"apply_patch": func(p string) contract.Tool {
			return contract.Tool{Name: contract.ToolPatch, RawName: "apply_patch", Input: contract.ToolInput{Files: []contract.PatchFile{{Path: p, Kind: "update",
				Hunks: []contract.Hunk{{Old: "export {}", New: "export const a = 1"}}}}}, Output: &contract.ToolOutput{Text: "ok", OK: true}}
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFixture(t)
			f.agent = "codex"
			f.heldLearned(spec{id: "mx_deep" + strings.Repeat("e", 32), kind: "rule", scope: "src/**", source: "review", evidence: "review",
				producer: "learn-deeper", oneLine: claim})
			p := f.file("src/a.ts", "export {}")
			if start := f.start("startup"); strings.Contains(start, claim) {
				t.Fatalf("learned rule at session start: %s", start)
			}
			mustHave(t, f.send(f.event(contract.PostTool, tool(p))), claim)
		})
	}
}

// linkObservation records the weekly pass's last read of a rule's source.
func (f *fixture) linkObservation(url, hash, state string, at time.Time) {
	f.t.Helper()
	db, err := sql.Open("sqlite", filepath.Join(f.dir, "record.db"))
	if err != nil {
		f.t.Fatal(err)
	}
	defer db.Close()
	if _, err := db.Exec("CREATE TABLE IF NOT EXISTS settings(scope TEXT,key TEXT,value TEXT,PRIMARY KEY(scope,key))"); err != nil {
		f.t.Fatal(err)
	}
	key := "learning.deep.url." + strings.TrimPrefix(check.URLRowDigest(url, hash), "sha256:")
	value, _ := json.Marshal(map[string]string{"state": state, "at": at.UTC().Format(time.RFC3339Nano)})
	if _, err := db.Exec("INSERT OR REPLACE INTO settings VALUES(?,?,?)", f.project, key, string(value)); err != nil {
		f.t.Fatal(err)
	}
}

// Every channel gives a learned rule from the same verdict: the first touch,
// hand-in, Stop, the probe recall's receipt reads, and the start check of a rule
// file an older build wrote. Nothing learned is in the start brief.
func TestEveryChannelAgreesOnALearnedRule(t *testing.T) {
	const url = "https://github.com/acme/app/pull/4#discussion_r1"
	hash := "sha256:" + strings.Repeat("ab", 32)
	source := fmt.Sprintf("    - kind: source\n      role: supporting\n      target: {url: %q}\n      saw: {hash: %q}\n      files: {}\n", url, hash)
	for _, tc := range []struct {
		name  string
		setup func(f *fixture)
		given bool
	}{
		{"held", func(*fixture) {}, true},
		{"held with a link read 15 days ago", func(f *fixture) { f.linkObservation(url, hash, "same", time.Now().Add(-15*24*time.Hour)) }, true},
		{"no link read for 61 days", func(f *fixture) { f.linkObservation(url, hash, "same", time.Now().Add(-61*24*time.Hour)) }, false},
		{"source edited", func(f *fixture) { f.linkObservation(url, hash, "edited", time.Now()) }, false},
		{"code changed", func(f *fixture) { f.file("policy.json", `{"active":false}`) }, false},
		{"code gone", func(f *fixture) { f.remove("policy.json") }, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			stageQueue(t)
			f := newFixture(t)
			f.project = "g-0123456789abcdef01234567" // the brief reads only real project ids
			root, err := place.RealPath(f.root)
			if err != nil {
				t.Fatal(err)
			}
			f.root = root
			const id, claim = "mx_review1", "Add a changelog fragment before you push."
			f.linkObservation(url, hash, "same", time.Now())
			process := processSpec(spec{})
			process.checks = []string{source}
			f.heldLearned(process)
			const areaID, areaClaim = "mx_deep" + "0123456789abcdef0123456789abcdef", "Use the checked loader."
			f.heldLearned(spec{id: areaID, kind: "rule", scope: "src/**", source: "review", evidence: "review", producer: "learn-deeper",
				oneLine: areaClaim, checks: []string{source}})
			// An older build's rule file, loaded before any hook runs, with a
			// third rule that rests on the same code and source.
			const legacyID, legacyClaim = "mx_deep" + "fedcba9876543210fedcba9876543210", "Keep loader errors typed."
			f.heldLearned(spec{id: legacyID, kind: "rule", scope: "lib/**", source: "review", evidence: "review", producer: "learn-deeper",
				oneLine: legacyClaim, checks: []string{source}})
			f.file("lib/b.ts", "export {}")
			text := "<!-- mex:generated -->\n- " + legacyClaim + " Because the team agreed. <!-- mex:" + legacyID + " -->\n"
			f.file("AGENTS.md", text)
			nativeManifest(f, "AGENTS.md", text)
			f.agent = "codex"
			tc.setup(f)

			start := f.start("startup")
			if strings.Contains(start, claim) || strings.Contains(start, areaClaim) {
				t.Fatalf("learned text in the start brief: %s", start)
			}
			named := strings.Contains(start, legacyClaim)
			if named == tc.given {
				t.Fatalf("start check of the older rule file: named=%v for given=%v: %s", named, tc.given, start)
			}
			if strings.Contains(start, "Don't follow") && tc.given {
				t.Fatalf("a held rule was named wrong: %s", start)
			}
			touch := f.touch(read(f.file("src/a.ts", "export {}"), "export {}"))
			if strings.Contains(touch, areaClaim) != tc.given {
				t.Fatalf("first touch: given=%v: %s", tc.given, touch)
			}
			if strings.Contains(touch, claim) {
				t.Fatalf("a process rule came at a file touch: %s", touch)
			}
			reply := handIn(f, "git commit -m save", "src/a.ts")
			if strings.Contains(reply.Context+reply.Reason, claim) != tc.given {
				t.Fatalf("hand-in: given=%v: %+v", tc.given, reply)
			}
			// Another session that ends without handing in gets it at Stop.
			f.session = "s2"
			stop := handIn(f, "", "src/a.ts")
			if strings.Contains(stop.Context+stop.Reason, claim) != tc.given {
				t.Fatalf("stop: given=%v: %+v", tc.given, stop)
			}
			f.session = "s1"
			probe, err := Probe(f.env(), f.project, f.root, []string{id, areaID})
			if err != nil {
				t.Fatal(err)
			}
			for _, r := range probe {
				if (r.Form == "full") != tc.given {
					t.Fatalf("probe %s: %+v, want given=%v", r.ID, r, tc.given)
				}
			}
		})
	}
}

// A rule withheld because no link pass succeeded for 60 days comes back at
// the next touch after a pass succeeds: no manual step, no stage run first.
func TestALinkPassBringsBackALapsedRule(t *testing.T) {
	const url = "https://github.com/acme/app/pull/4#discussion_r1"
	hash := "sha256:" + strings.Repeat("ab", 32)
	source := fmt.Sprintf("    - kind: source\n      role: supporting\n      target: {url: %q}\n      saw: {hash: %q}\n      files: {}\n", url, hash)
	queued := stageQueue(t)
	f := newFixture(t)
	const id, claim = "mx_deep" + "0123456789abcdef0123456789abcdef", "Use the checked loader."
	f.linkObservation(url, hash, "same", time.Now())
	f.heldLearned(spec{id: id, kind: "rule", scope: "src/**", source: "review", evidence: "review", producer: "learn-deeper",
		oneLine: claim, checks: []string{source}})
	f.linkObservation(url, hash, "same", time.Now().Add(-61*24*time.Hour))
	f.start("startup")
	if got := f.touch(read(f.file("src/a.ts", "export {}"), "export {}")); strings.Contains(got, claim) {
		t.Fatalf("a rule with no link pass for 61 days was given: %s", got)
	}
	// The weekly pass reads the source again and finds it the same.
	f.linkObservation(url, hash, "same", time.Now())
	f.session = "s2"
	f.start("startup")
	mustHave(t, f.touch(read(f.file("src/a.ts", "export {}"), "export {}")), claim)
	if queued.Load() == 0 {
		t.Fatalf("no stage queued to store the recovered verdict")
	}
}

func (f *fixture) remove(rel string) {
	f.t.Helper()
	if err := os.Remove(filepath.Join(f.root, filepath.FromSlash(rel))); err != nil {
		f.t.Fatal(err)
	}
}

// nativeManifest records a generated rule file as MEX's own.
func nativeManifest(f *fixture, name, text string) {
	f.t.Helper()
	sum := sha256.Sum256([]byte(text))
	data, _ := json.Marshal(map[string]any{"version": 1, "files": map[string]string{name: "sha256:" + hex.EncodeToString(sum[:])}})
	f.file(".mex/native.json", string(data))
}
