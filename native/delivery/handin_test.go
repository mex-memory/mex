package delivery

import (
	"database/sql"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	_ "modernc.org/sqlite"
)

const followedPracticeYAML = `  practice:
    verdict: followed
    form: pr-title
    n: 10
    follows: 9
    newest: 10
    prs: [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]
    until: "2026-05-01T00:00:00.000Z"
    check:
      form: pr-title
      pattern: "."
`

const notFollowedPracticeYAML = `  practice:
    verdict: not-followed
    form: base-branch
    n: 100
    follows: 0
    newest: 10
    prs: [10, 9, 8, 7, 6, 5, 4, 3, 2, 1]
    until: "2026-05-01T00:00:00.000Z"
    check:
      form: base-branch
      base: {pattern: "^dev"}
`

const tooFewPracticeYAML = `  practice:
    verdict: too-few
    form: co-change
    n: 0
    follows: 0
    newest: 0
    until: "2026-05-01T00:00:00.000Z"
    check:
      form: co-change
      when: tox.ini
      also: [pyproject.toml]
`

const uncheckedPracticeYAML = `  practice:
    verdict: unchecked
`

func processSpec(over spec) spec {
	s := spec{
		id: "mx_review1", kind: "rule", scope: "**", source: "review", evidence: "review",
		producer: "learn-deeper", oneLine: "Add a changelog fragment before you push.",
		ref: "https://github.com/acme/app/pull/4", label: "Learned from 2 PRs, 1 maintainer",
		when:     []string{"hand-in:~hand-in"},
		practice: followedPracticeYAML,
	}
	if over.id != "" {
		s.id = over.id
	}
	if over.kind != "" {
		s.kind = over.kind
	}
	if over.scope != "" {
		s.scope = over.scope
	}
	if over.oneLine != "" {
		s.oneLine = over.oneLine
	}
	if over.label != "" {
		s.label = over.label
	}
	if over.fix != "" {
		s.fix = over.fix
	}
	if over.when != nil {
		s.when = over.when
	}
	if over.evidence != "" {
		s.evidence = over.evidence
	}
	if over.practice == "omit" {
		s.practice = ""
	} else if over.practice != "" {
		s.practice = over.practice
	}
	return s
}

func handIn(f *fixture, command string, files ...string) contract.Reply {
	f.t.Helper()
	return handInOn(f, f.env(), command, files...)
}

func handInOn(f *fixture, env Environment, command string, files ...string) contract.Reply {
	f.t.Helper()
	if len(files) > 0 {
		env.Changed = ChangedLines{}
		for _, file := range files {
			env.Changed[file] = nil
		}
	}
	kind := contract.PreTool
	var tool contract.Tool
	if command == "" {
		kind = contract.Stop
	} else {
		tool = shell(command, "", true)
	}
	return HandIn(f.event(kind, tool), env)
}

func TestHandInShowsAProcessRuleOnceWhenWorkIsHandedIn(t *testing.T) {
	f := newFixture(t)
	f.heldLearned(processSpec(spec{fix: "  fragment()\n", label: "Learned, trial. Learned from 2 PRs, 1 maintainer"}))
	first := handIn(f, "git commit -m save", "src/a.ts")
	if first.Decision != "" {
		t.Fatalf("hand-in denied the command: %+v", first)
	}
	for _, want := range []string{
		"Before you hand this in:",
		"Add a changelog fragment before you push.",
		"Do this instead",
		"(learned, trial)",
		"`mex recall mx_review1`",
		"https://github.com/acme/app/pull/4",
	} {
		if !strings.Contains(first.Context, want) {
			t.Fatalf("missing %q in %q", want, first.Context)
		}
	}
	if again := handIn(f, "git push", "src/a.ts"); again.Context != "" || again.Decision != "" {
		t.Fatalf("shown twice: %+v", again)
	}
}

func TestHandInStaysQuietInTheCasesThatMustNotFire(t *testing.T) {
	t.Run("read-only session", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{}))
		if reply := handIn(f, "git commit -m save"); reply.Context != "" || reply.Decision != "" {
			t.Fatalf("read-only session was reminded: %+v", reply)
		}
	})
	t.Run("not a hand-in command", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{}))
		if reply := handIn(f, "npm test", "src/a.ts"); reply.Context != "" {
			t.Fatalf("npm test was a hand-in: %q", reply.Context)
		}
		if reply := handIn(f, "git commit --dry-run", "src/a.ts"); reply.Context != "" {
			t.Fatalf("dry run was a hand-in: %q", reply.Context)
		}
		if reply := handIn(f, "git commit -m save", "src/a.ts"); !strings.Contains(reply.Context, "changelog") {
			t.Fatalf("a real commit after a dry run was not reminded: %q", reply.Context)
		}
	})
	t.Run("chained and cd-prefixed", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{}))
		if reply := handIn(f, "cd src && git commit -m save", "src/a.ts"); !strings.Contains(reply.Context, "changelog") {
			t.Fatalf("cd-prefixed commit: %q", reply.Context)
		}
	})
	t.Run("wrapped in a shell", func(t *testing.T) {
		for _, command := range []string{
			`bash -lc 'git commit -m save'`,
			`sh -c 'git push'`,
			`pwsh -Command 'gh pr create --title Add'`,
		} {
			f := newFixture(t)
			f.heldLearned(processSpec(spec{}))
			reply := handIn(f, command, "src/a.ts")
			if reply.Decision != "" || !strings.Contains(reply.Context, "changelog") {
				t.Fatalf("%s: %+v", command, reply)
			}
		}
		f := newFixture(t)
		f.heldLearned(processSpec(spec{}))
		if reply := handIn(f, `bash -lc 'npm test'`, "src/a.ts"); reply.Context != "" || reply.Decision != "" {
			t.Fatalf("wrapped npm test was a hand-in: %+v", reply)
		}
		if reply := handIn(f, `bash -lc 'echo git commit'`, "src/a.ts"); reply.Context != "" || reply.Decision != "" {
			t.Fatalf("echo inside a shell was a hand-in: %+v", reply)
		}
	})
	t.Run("untouched scope", func(t *testing.T) {
		f := newFixture(t)
		f.file("docs/guide.md", "guide\n")
		f.heldLearned(processSpec(spec{scope: "docs/guide.md", oneLine: "Update the guide when the command changes."}))
		if reply := handIn(f, "git commit -m save", "src/a.ts"); reply.Context != "" {
			t.Fatalf("untouched scope fired: %q", reply.Context)
		}
		if reply := handIn(f, "git commit -m save", "docs/guide.md"); !strings.Contains(reply.Context, "guide") {
			t.Fatalf("touched scope did not fire: %q", reply.Context)
		}
	})
	t.Run("stale refused and unproven", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{}))
		// The code the rule rests on changed: the stage now says changed.
		f.file("policy.json", `{"active":false}`)
		f.verdict("mx_review1", changed)
		if reply := handIn(f, "git commit -m save", "src/a.ts"); strings.Contains(reply.Context, "changelog") {
			t.Fatalf("stale rule delivered as true: %q", reply.Context)
		}
		f.heldLearned(processSpec(spec{id: "mx_review2", oneLine: "Target the next branch before you push."}))
		p := filepath.Join(f.root, ".mex", "learned", "mx_review2.md")
		body, err := os.ReadFile(p)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(strings.Replace(string(body), "status: active", "status: retired", 1)), 0o600); err != nil {
			t.Fatal(err)
		}
		if reply := handIn(f, "git commit -m save", "src/a.ts"); strings.Contains(reply.Context, "next branch") {
			t.Fatalf("retired rule delivered: %q", reply.Context)
		}
		f.entry(processSpec(spec{id: "mx_review3", oneLine: "Write the pull request title in the conventional form."}))
		q := filepath.Join(f.root, ".mex", "learned", "mx_review3.md")
		raw, err := os.ReadFile(q)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(q, []byte(strings.Replace(string(raw), "status: active", "status: proposed", 1)), 0o600); err != nil {
			t.Fatal(err)
		}
		if reply := handIn(f, "git commit -m save", "src/a.ts"); strings.Contains(reply.Context, "conventional") || strings.Contains(reply.Context, "changelog") {
			t.Fatalf("unaccepted or stale rule delivered: %q", reply.Context)
		}
	})
	t.Run("noise", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{}))
		db, err := sql.Open("sqlite", filepath.Join(f.dir, "record.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		_, err = db.Exec(`CREATE TABLE settings (scope TEXT, key TEXT, value TEXT, PRIMARY KEY(scope, key)); INSERT INTO settings VALUES ('project','learning.noise.mx_review1','{"stops":20,"ignored":3,"at":"2026-11-23T00:00:00Z"}')`)
		if err != nil {
			t.Fatal(err)
		}
		if reply := handIn(f, "git commit -m save", "src/a.ts"); strings.Contains(reply.Context, "changelog") {
			t.Fatalf("noisy rule delivered: %q", reply.Context)
		}
	})
	t.Run("code pattern is not a process reminder", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{oneLine: "Don't commit the generated client.", when: []string{"anti:generatedClient()"}}))
		if reply := handIn(f, "git commit -m save", "src/a.ts"); reply.Context != "" {
			t.Fatalf("code rule delivered at hand-in: %q", reply.Context)
		}
	})
	t.Run("file follow-up stays off", func(t *testing.T) {
		f := newFixture(t)
		t.Setenv("MEX_LEARNED_FOLLOWUPS", "")
		f.heldLearned(processSpec(spec{kind: "procedure", oneLine: "This repo adds a changeset for changes there", when: []string{"file:.changeset/*.md"}}))
		if reply := handIn(f, "git commit -m save", "src/a.ts"); reply.Context != "" || reply.Decision != "" {
			t.Fatalf("file follow-up came through hand-in: %+v", reply)
		}
	})
}

func TestHandInUsesSavedProcessWordingAndSkipsAMetObligation(t *testing.T) {
	t.Run("saved rule without a marker", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{when: []string{}}))
		if reply := handIn(f, "npm test && git commit -m save", "src/a.ts"); !strings.Contains(reply.Context, "changelog") {
			t.Fatalf("unmarked process rule was not eligible: %q", reply.Context)
		}
	})
	t.Run("changelog already added", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{oneLine: "Add a fragment in `.changes/notes.md`."}))
		if reply := handIn(f, "git commit -m save", ".changes/notes.md"); reply.Context != "" {
			t.Fatalf("met obligation repeated: %q", reply.Context)
		}
		if reply := handIn(f, "git push", "src/a.ts"); reply.Context != "" {
			t.Fatalf("met obligation repeated on the next hand-in: %q", reply.Context)
		}
	})
	t.Run("command already ran", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{oneLine: "Run `npm test` before you push."}))
		db, err := sql.Open("sqlite", filepath.Join(f.dir, "hooks.db"))
		if err != nil {
			t.Fatal(err)
		}
		defer db.Close()
		if _, err := db.Exec(`INSERT INTO journal(session_id,ts,kind,text,exit_code,marks) VALUES(?,?,?,?,?,?)`, f.session, f.now.Format(time.RFC3339Nano), "command", "npm test", 0, ""); err != nil {
			t.Fatal(err)
		}
		if reply := handIn(f, "git commit -m save", "src/a.ts"); reply.Context != "" {
			t.Fatalf("ran command was repeated: %q", reply.Context)
		}
	})
	t.Run("uncheckable obligation is still said once", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{oneLine: "Target the next branch before you push."}))
		if reply := handIn(f, "git commit -m save", "src/a.ts"); !strings.Contains(reply.Context, "next branch") {
			t.Fatalf("uncheckable rule was hidden: %q", reply.Context)
		}
	})
}

func TestHandInStopRemindsWithoutBlocking(t *testing.T) {
	f := newFixture(t)
	t.Setenv("MEX_LEARNED_FOLLOWUPS", "")
	f.heldLearned(processSpec(spec{}))
	stop := handIn(f, "", "src/a.ts")
	if stop.Decision != "" {
		t.Fatalf("stop blocked: %+v", stop)
	}
	if !strings.Contains(stop.Context, "changelog") {
		t.Fatalf("stop missed the rule: %q", stop.Context)
	}
	if again := handIn(f, "", "src/a.ts"); again.Context != "" || again.Decision != "" {
		t.Fatalf("stop repeated: %+v", again)
	}
	quiet := newFixture(t)
	quiet.heldLearned(processSpec(spec{}))
	if reply := handIn(quiet, ""); reply.Context != "" {
		t.Fatalf("read-only stop fired: %q", reply.Context)
	}
	hidden := newFixture(t)
	hidden.heldLearned(processSpec(spec{}))
	env := hidden.env()
	env.NoContext = true
	env.Changed = ChangedLines{"src/a.ts": nil}
	if reply := HandIn(hidden.event(contract.PreTool, shell("git commit -m save", "", true)), env); reply.Context != "" {
		t.Fatalf("a host that drops context was marked: %q", reply.Context)
	}
	if reply := handIn(hidden, "git commit -m save", "src/a.ts"); !strings.Contains(reply.Context, "changelog") {
		t.Fatalf("the rule was marked shown even though the host dropped it: %q", reply.Context)
	}
}

func denying(f *fixture) Environment {
	env := f.env()
	env.CanDeny = true
	return env
}

func TestHandInStopsAStrongRuleOnce(t *testing.T) {
	f := newFixture(t)
	f.heldLearned(processSpec(spec{fix: "  fragment()\n"}))
	f.heldLearned(processSpec(spec{id: "mx_review2", oneLine: "Target the next branch before you push."}))
	env := denying(f)
	first := handInOn(f, env, "git commit -m save", "src/a.ts")
	if first.Decision != contract.Deny {
		t.Fatalf("strong rules did not stop the commit: %+v", first)
	}
	if first.Context != "" {
		t.Fatalf("the stop was also sent as context: %q", first.Context)
	}
	for _, want := range []string{
		"Before you hand this in:",
		"Add a changelog fragment before you push.",
		"Do this instead",
		"Target the next branch before you push.",
		"`mex recall mx_review1`",
		"https://github.com/acme/app/pull/4",
		"Run the command again when done or if it does not apply.",
	} {
		if !strings.Contains(first.Reason, want) {
			t.Fatalf("missing %q in %q", want, first.Reason)
		}
	}
	if strings.Contains(first.Reason, "learned, trial") {
		t.Fatalf("a confirmed rule was labelled a trial: %q", first.Reason)
	}
	// The same rules do not stop the next hand-in, even a different command.
	if again := handInOn(f, env, "git commit -m save", "src/a.ts"); again.Decision != "" || again.Context != "" || again.Reason != "" {
		t.Fatalf("stopped twice for the same rules: %+v", again)
	}
	if push := handInOn(f, env, "git push", "src/a.ts"); push.Decision != "" || push.Context != "" {
		t.Fatalf("a later push was stopped again: %+v", push)
	}
}

func TestHandInNeverStopsWhenItMustNot(t *testing.T) {
	t.Run("trial only", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{label: "Learned, trial. Learned from 1 PR, 1 maintainer"}))
		reply := handInOn(f, denying(f), "git commit -m save", "src/a.ts")
		if reply.Decision != "" || strings.Contains(reply.Context, "Run the command again") {
			t.Fatalf("a trial stopped the commit: %+v", reply)
		}
		if !strings.Contains(reply.Context, "changelog") || !strings.Contains(reply.Context, "(learned, trial)") {
			t.Fatalf("trial was not context: %q", reply.Context)
		}
		if again := handInOn(f, denying(f), "git commit -m save", "src/a.ts"); again.Context != "" || again.Decision != "" {
			t.Fatalf("trial shown twice: %+v", again)
		}
	})
	t.Run("trial beside a strong rule", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{}))
		f.heldLearned(processSpec(spec{id: "mx_review2", label: "Learned, trial. Learned from 1 PR, 1 maintainer", oneLine: "Write the pull request title in the conventional form."}))
		reply := handInOn(f, denying(f), "git commit -m save", "src/a.ts")
		if reply.Decision != contract.Deny || !strings.Contains(reply.Reason, "changelog") {
			t.Fatalf("the strong rule did not stop: %+v", reply)
		}
		if strings.Contains(reply.Reason, "conventional") || strings.Contains(reply.Reason, "trial") {
			t.Fatalf("the trial was part of the stop: %q", reply.Reason)
		}
		if !strings.Contains(reply.Context, "conventional") || !strings.Contains(reply.Context, "(learned, trial)") {
			t.Fatalf("the trial was not context: %q", reply.Context)
		}
	})
	t.Run("observed rule", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{evidence: "observed"}))
		reply := handInOn(f, denying(f), "git commit -m save", "src/a.ts")
		if reply.Decision != "" || !strings.Contains(reply.Context, "changelog") {
			t.Fatalf("an observed rule stopped the commit: %+v", reply)
		}
	})
	t.Run("mined rule with a complete check", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{evidence: "mined"}))
		reply := handInOn(f, denying(f), "git commit -m save", "src/a.ts")
		if reply.Decision != contract.Deny || !strings.Contains(reply.Reason, "changelog") {
			t.Fatalf("a proven mined rule did not stop: %+v", reply)
		}
	})
	t.Run("obligation already met", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{oneLine: "Add a fragment in `.changes/notes.md`."}))
		reply := handInOn(f, denying(f), "git commit -m save", ".changes/notes.md")
		if reply.Decision != "" || reply.Context != "" {
			t.Fatalf("a met rule stopped the commit: %+v", reply)
		}
		if again := handInOn(f, denying(f), "git push", "src/a.ts"); again.Decision != "" || again.Context != "" {
			t.Fatalf("a met rule stopped the next hand-in: %+v", again)
		}
	})
	t.Run("read-only session", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{}))
		if reply := handInOn(f, denying(f), "git commit -m save"); reply.Decision != "" || reply.Context != "" {
			t.Fatalf("a read-only session was stopped: %+v", reply)
		}
	})
	t.Run("dry run", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{}))
		env := denying(f)
		for _, command := range []string{"git commit --dry-run", "git push -n", `bash -lc 'git commit --dry-run'`} {
			if reply := handInOn(f, env, command, "src/a.ts"); reply.Decision != "" || reply.Context != "" {
				t.Fatalf("%s stopped the command: %+v", command, reply)
			}
		}
		if reply := handInOn(f, env, "git commit -m save", "src/a.ts"); reply.Decision != contract.Deny {
			t.Fatalf("a dry run consumed the stop: %+v", reply)
		}
	})
	t.Run("state cannot be saved", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{}))
		blocker := filepath.Join(f.dir, "speed-bump")
		if err := os.WriteFile(blocker, []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		env := denying(f)
		if reply := handInOn(f, env, "git commit -m save", "src/a.ts"); reply.Decision != "" || reply.Context != "" {
			t.Fatalf("unwritable state still stopped the commit: %+v", reply)
		}
		if err := os.Remove(blocker); err != nil {
			t.Fatal(err)
		}
		if reply := handInOn(f, env, "git commit -m save", "src/a.ts"); reply.Decision != contract.Deny {
			t.Fatalf("the failed save consumed the stop: %+v", reply)
		}
	})
	t.Run("crash", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{}))
		FeatureFault = func(feature string) error {
			if feature == "hand-in" {
				return errors.New("boom")
			}
			return nil
		}
		t.Cleanup(func() { FeatureFault = nil })
		env := denying(f)
		if reply := handInOn(f, env, "git commit -m save", "src/a.ts"); reply.Decision != "" || reply.Context != "" {
			t.Fatalf("a crash stopped the commit: %+v", reply)
		}
		FeatureFault = nil
		if reply := handInOn(f, env, "git commit -m save", "src/a.ts"); reply.Decision != contract.Deny {
			t.Fatalf("the crash consumed the stop: %+v", reply)
		}
	})
	t.Run("host cannot deny", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{}))
		reply := handIn(f, "git commit -m save", "src/a.ts")
		if reply.Decision != "" || !strings.Contains(reply.Context, "changelog") {
			t.Fatalf("a host that cannot deny was stopped, or saw nothing: %+v", reply)
		}
	})
	t.Run("stop stays a note", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{}))
		env := denying(f)
		stop := handInOn(f, env, "", "src/a.ts")
		if stop.Decision != "" || strings.Contains(stop.Reason, "Run the command again") || !strings.Contains(stop.Context, "changelog") {
			t.Fatalf("stop blocked: %+v", stop)
		}
	})
	t.Run("wrapped command", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{}))
		env := denying(f)
		first := handInOn(f, env, `bash -lc 'git commit -m save'`, "src/a.ts")
		if first.Decision != contract.Deny || !strings.Contains(first.Reason, "changelog") {
			t.Fatalf("wrapped commit was not stopped: %+v", first)
		}
		if again := handInOn(f, env, `sh -c 'git commit -m save'`, "src/a.ts"); again.Decision != "" {
			t.Fatalf("wrapped commit stopped twice: %+v", again)
		}
	})
}

func TestHandInDeliversEveryRuleWithoutStoppingTwice(t *testing.T) {
	plant := func(f *fixture, n int, fix string) []string {
		t.Helper()
		var claims []string
		for i := 1; i <= n; i++ {
			claim := fmt.Sprintf("Write changelog note %02d before you commit.", i)
			claims = append(claims, claim)
			f.heldLearned(processSpec(spec{id: fmt.Sprintf("mx_over%02d", i), oneLine: claim, fix: fix}))
		}
		return claims
	}
	delivered := func(replies ...contract.Reply) string {
		var b strings.Builder
		for _, reply := range replies {
			b.WriteString(reply.Reason)
			b.WriteString("\n")
			b.WriteString(reply.Context)
			b.WriteString("\n")
		}
		return b.String()
	}
	t.Run("more than eight rules", func(t *testing.T) {
		f := newFixture(t)
		env := denying(f)
		claims := plant(f, 9, "")
		extra := claims[8]
		first := handInOn(f, env, "git commit -m save", "src/a.ts")
		if first.Decision != contract.Deny || strings.Contains(first.Reason, extra) || strings.Contains(first.Context, extra) {
			t.Fatalf("the extra rule was in the first stop, or the commit was not stopped: %+v", first)
		}
		second := handInOn(f, env, "git commit -m save", "src/a.ts")
		if second.Decision != "" || !strings.Contains(second.Context, extra) {
			t.Fatalf("the same command was stopped again, or the extra text was not context: %+v", second)
		}
		third := handInOn(f, env, "git commit -m save", "src/a.ts")
		if third.Decision != "" || third.Context != "" || third.Reason != "" {
			t.Fatalf("a delivered rule was shown again: %+v", third)
		}
		got := delivered(first, second)
		for _, claim := range claims {
			if !strings.Contains(got, claim) {
				t.Fatalf("rule text never delivered: %s", claim)
			}
		}
	})
	t.Run("stop carries the rules that did not fit", func(t *testing.T) {
		f := newFixture(t)
		env := denying(f)
		claims := plant(f, 9, "")
		extra := claims[8]
		first := handInOn(f, env, "git commit -m save", "src/a.ts")
		if first.Decision != contract.Deny || strings.Contains(first.Reason, extra) {
			t.Fatalf("first stop: %+v", first)
		}
		stop := handInOn(f, env, "", "src/a.ts")
		if stop.Decision != "" || !strings.Contains(stop.Context, extra) {
			t.Fatalf("Stop did not carry the extra rule as context: %+v", stop)
		}
		again := handInOn(f, env, "git commit -m save", "src/a.ts")
		if again.Decision != "" || strings.Contains(again.Reason, extra) {
			t.Fatalf("the commit was stopped again after Stop delivered the rule: %+v", again)
		}
		got := delivered(first, stop)
		for _, claim := range claims {
			if !strings.Contains(got, claim) {
				t.Fatalf("rule text never delivered: %s", claim)
			}
		}
	})
	t.Run("more than 2400 bytes", func(t *testing.T) {
		f := newFixture(t)
		env := denying(f)
		claims := plant(f, 4, strings.Repeat("x", 500))
		extra := claims[3]
		first := handInOn(f, env, "git commit -m save", "src/a.ts")
		if first.Decision != contract.Deny || strings.Contains(first.Reason, extra) {
			t.Fatalf("a rule past the byte cap was in the first stop: %+v", first)
		}
		second := handInOn(f, env, "git commit -m save", "src/a.ts")
		if second.Decision != "" || !strings.Contains(second.Context, extra) {
			t.Fatalf("the same command was stopped again, or the extra text was not context: %+v", second)
		}
		got := delivered(first, second)
		for _, claim := range claims {
			if !strings.Contains(got, claim) {
				t.Fatalf("rule text never delivered: %s", claim)
			}
		}
	})
}

func TestHandInScoresTheNextCommit(t *testing.T) {
	followups := func(f *fixture) map[string]string {
		t.Helper()
		db := fixtureHooksDB(t, f.dir)
		defer db.Close()
		rows, err := db.Query(`SELECT d.entry_id, f.kind FROM followups f JOIN deliveries d ON d.id=f.delivery_id WHERE d.moment='hand-in' AND d.action='given'`)
		if err != nil {
			t.Fatal(err)
		}
		defer rows.Close()
		out := map[string]string{}
		for rows.Next() {
			var id, kind string
			if err := rows.Scan(&id, &kind); err != nil {
				t.Fatal(err)
			}
			out[id] = kind
		}
		if err := rows.Err(); err != nil {
			t.Fatal(err)
		}
		return out
	}
	t.Run("met obligation", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{oneLine: "Add a fragment in `.changes/notes.md` before you commit."}))
		env := denying(f)
		first := handInOn(f, env, "git commit -m save", "src/a.ts")
		if first.Decision != contract.Deny {
			t.Fatalf("the unmet rule did not stop the commit: %+v", first)
		}
		second := handInOn(f, env, "git commit -m save", "src/a.ts", ".changes/notes.md")
		if second.Decision != "" {
			t.Fatalf("the same command was stopped after the obligation was met: %+v", second)
		}
		if followups(f)["mx_review1"] != "followed" {
			t.Fatalf("a met obligation was not followed: %v", followups(f))
		}
		db := fixtureHooksDB(t, f.dir)
		defer db.Close()
		var detail string
		if err := db.QueryRow(`SELECT detail FROM deliveries WHERE moment='hand-in' AND action='given'`).Scan(&detail); err != nil {
			t.Fatal(err)
		}
		if !strings.Contains(detail, `"rule_path"`) || !strings.Contains(detail, `"entry_hash"`) {
			t.Fatalf("the stop receipt cannot be scored: %s", detail)
		}
	})
	t.Run("unmet obligation", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{oneLine: "Add a fragment in `.changes/notes.md` before you commit."}))
		env := denying(f)
		if first := handInOn(f, env, "git commit -m save", "src/a.ts"); first.Decision != contract.Deny {
			t.Fatalf("the unmet rule did not stop the commit: %+v", first)
		}
		second := handInOn(f, env, "git commit -m save", "src/a.ts")
		if second.Decision != "" {
			t.Fatalf("the same command was stopped twice: %+v", second)
		}
		if followups(f)["mx_review1"] != "missed" {
			t.Fatalf("an unmet obligation was not missed: %v", followups(f))
		}
	})
	t.Run("nothing the hook can see", func(t *testing.T) {
		f := newFixture(t)
		f.heldLearned(processSpec(spec{oneLine: "Target the next branch before you push."}))
		env := denying(f)
		if first := handInOn(f, env, "git commit -m save", "src/a.ts"); first.Decision != contract.Deny {
			t.Fatalf("the rule did not stop the commit: %+v", first)
		}
		if second := handInOn(f, env, "git commit -m save", "src/a.ts"); second.Decision != "" {
			t.Fatalf("the same command was stopped twice: %+v", second)
		}
		if got := followups(f); len(got) != 0 {
			t.Fatalf("a rule with no visible obligation was scored: %v", got)
		}
	})
}

func TestHandInShowsUncheckedRulesAsContext(t *testing.T) {
	for _, tc := range []struct{ name, practice string }{
		{"not-followed", notFollowedPracticeYAML},
		{"too-few", tooFewPracticeYAML},
		{"unchecked", uncheckedPracticeYAML},
		{"missing", "omit"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			f.heldLearned(processSpec(spec{practice: tc.practice}))
			reply := handInOn(f, denying(f), "git commit -m save", "src/a.ts")
			context := tc.name == "unchecked" || tc.name == "missing"
			if (reply.Context != "") != context || reply.Decision != "" || strings.Contains(reply.Context, "Followed in") {
				t.Fatalf("unexpected hand-in reply: %+v", reply)
			}
		})
	}
}

func TestHandInVersionPinnedRulesNeedFollowedPractice(t *testing.T) {
	for _, line := range []string{
		"Target `4.2` for ordinary bug-fix PRs.",
		"Open maintenance PRs against the 4.x branch.",
		"Merge release fixes into release/4.",
		"Use version 4 when cutting the release.",
	} {
		t.Run(line, func(t *testing.T) {
			for _, tc := range []struct {
				name, practice string
				followed       bool
			}{
				{"unchecked", uncheckedPracticeYAML, false},
				{"missing", "omit", false},
				{"followed", followedPracticeYAML, true},
			} {
				t.Run(tc.name, func(t *testing.T) {
					f := newFixture(t)
					f.heldLearned(processSpec(spec{oneLine: line, practice: tc.practice}))
					reply := handInOn(f, denying(f), "git commit -m save", "src/a.ts")
					if reply.Context != "" || (reply.Decision == contract.Deny) != tc.followed {
						t.Fatalf("unexpected hand-in reply: %+v", reply)
					}
				})
			}
		})
	}
}

func TestHandInUncheckedContextLeavesRoomForFollowedRules(t *testing.T) {
	f := newFixture(t)
	for i := range handInMax {
		f.heldLearned(processSpec(spec{id: fmt.Sprintf("mx_context%d", i),
			oneLine: fmt.Sprintf("Mention area %d in the pull request.", i), practice: uncheckedPracticeYAML}))
	}
	const required = "Add a changelog fragment before you push."
	f.heldLearned(processSpec(spec{id: "mx_zzprior", oneLine: required}))
	reply := handInOn(f, denying(f), "git commit -m save", "src/a.ts")
	if reply.Decision != contract.Deny || !strings.Contains(reply.Reason, required) || !strings.Contains(reply.Context, "Mention area") {
		t.Fatalf("followed advice lost its place at hand-in: %+v", reply)
	}
}

func TestHandInNamesTheRecentMerges(t *testing.T) {
	f := newFixture(t)
	f.heldLearned(processSpec(spec{}))
	reply := handIn(f, "git commit -m save", "src/a.ts")
	if !strings.Contains(reply.Context, "Followed in 9 of the team's last 10 matching pull requests.") {
		t.Fatalf("missing the evidence line: %q", reply.Context)
	}
}

func TestHandInRecognizesTowncrierWithoutAnExplicitMarker(t *testing.T) {
	const line = "Add a Towncrier fragment for every behavior change."
	for _, tc := range []struct{ name, practice string }{
		{"followed", followedPracticeYAML},
		{"unchecked", uncheckedPracticeYAML},
	} {
		t.Run(tc.name, func(t *testing.T) {
			f := newFixture(t)
			f.heldLearned(processSpec(spec{oneLine: line, when: []string{}, practice: tc.practice}))
			reply := handIn(f, "git commit -m save", "src/a.ts")
			if !strings.Contains(reply.Context, line) {
				t.Fatalf("unexpected hand-in context: %q", reply.Context)
			}
		})
	}
}

func TestHandInMissesStayCheap(t *testing.T) {
	f := newFixture(t)
	f.heldLearned(processSpec(spec{}))
	env := f.env()
	env.Changed = ChangedLines{"src/a.ts": nil}
	miss := f.event(contract.PreTool, shell("npm test", "", true))
	start := time.Now()
	for i := 0; i < 2000; i++ {
		if reply := HandIn(miss, env); reply.Context != "" || reply.Decision != "" {
			t.Fatalf("miss %d fired: %+v", i, reply)
		}
	}
	misses := time.Since(start)
	hit := f.event(contract.PreTool, shell("git commit -m save", "", true))
	start = time.Now()
	one := HandIn(hit, env)
	hitTime := time.Since(start)
	if !strings.Contains(one.Context, "changelog") {
		t.Fatalf("the timed hand-in missed the rule: %q", one.Context)
	}
	// A miss returns before the snapshot. Two thousand of them stay cheaper
	// than one real hand-in, with room for a noisy machine.
	if misses > hitTime*5 && misses > 100*time.Millisecond {
		t.Fatalf("non-hand-in path %s was not cheaper than one hand-in %s", misses, hitTime)
	}
}
