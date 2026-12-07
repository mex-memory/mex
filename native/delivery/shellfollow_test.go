package delivery

import (
	"context"
	"math"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/capture"
	"github.com/mex-memory/mex/native/internal/contract"
)

// gitRepo makes the fixture checkout a real repository. Identity stays in
// the command environment so the test never reads a personal git config.
func gitRepo(t *testing.T, root string) {
	t.Helper()
	gitRun(t, root, "init")
	gitRun(t, root, "config", "core.autocrlf", "false")
	gitRun(t, root, "add", "-A")
	gitRun(t, root, "commit", "-m", "base")
}

func gitRun(t *testing.T, dir string, args ...string) {
	t.Helper()
	c := exec.Command("git", append([]string{"-c", "user.name=mex", "-c", "user.email=fixture@example.com"}, args...)...)
	c.Dir = dir
	c.Env = append(os.Environ(), "GIT_CONFIG_GLOBAL="+filepath.Join(dir, "empty-gitconfig"), "GIT_CONFIG_NOSYSTEM=1")
	if out, err := c.CombinedOutput(); err != nil {
		t.Fatalf("git %v: %v %s", args, err, out)
	}
}

func violating() string {
	return "import { warn } from '../api/errors.js'\nexport const n = 1\n"
}

func (f *fixture) fresh(rel, content string) {
	f.t.Helper()
	f.file(rel, content)
	f.now = time.Now().Add(time.Minute)
}

func mention(t *testing.T, f *fixture, command string) string {
	t.Helper()
	return f.send(f.event(contract.PostToolBatch, shell(command, "ok", true)))
}

func TestUnnamedScriptIsAnEdit(t *testing.T) {
	f := newFixture(t)
	layerRule(f)
	f.file("core/order.js", "export function find() { return 1 }\n")
	gitRepo(t, filepath.FromSlash(f.root))
	f.fresh("core/order.js", violating())
	got := mention(t, f, "node scripts/fix.js")
	if !strings.Contains(got, "never imports") {
		t.Fatalf("script write not caught: %q", got)
	}
}

func TestReadOnlyCommandNeverStartsGit(t *testing.T) {
	f := newFixture(t)
	layerRule(f)
	f.file("core/order.js", "export function find() { return 1 }\n")
	gitRepo(t, filepath.FromSlash(f.root))
	f.fresh("core/order.js", violating())
	for _, cmd := range []string{"git log -1", "cat core/order.js", "ls core", "rg warn core"} {
		before := capture.GitCalls()
		got := mention(t, f, cmd)
		if capture.GitCalls() != before {
			t.Fatalf("%s started git (%d -> %d)", cmd, before, capture.GitCalls())
		}
		if strings.Contains(got, "never imports") {
			t.Fatalf("%s counted as an edit: %q", cmd, got)
		}
	}
}

func TestOldDirtyFileIsNotThisCommand(t *testing.T) {
	f := newFixture(t)
	layerRule(f)
	f.file("core/order.js", "export function find() { return 1 }\n")
	root := filepath.FromSlash(f.root)
	gitRepo(t, root)
	f.file("core/order.js", violating())
	past := time.Now().Add(-time.Hour)
	if err := os.Chtimes(filepath.Join(root, "core", "order.js"), past, past); err != nil {
		t.Fatal(err)
	}
	f.now = time.Now()
	got := mention(t, f, "node scripts/noop.js")
	if strings.Contains(got, "never imports") {
		t.Fatalf("an hour-old edit was blamed on this command: %q", got)
	}
}

func TestDeliveryReusesTheSharedSnapshot(t *testing.T) {
	f := newFixture(t)
	layerRule(f)
	f.file("core/order.js", "export function find() { return 1 }\n")
	gitRepo(t, filepath.FromSlash(f.root))
	f.fresh("core/order.js", violating())
	share := &capture.Share{}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	if _, _, ok := share.Snapshot(ctx, f.root); !ok {
		t.Fatal("snapshot")
	}
	before := capture.GitCalls()
	env := f.env()
	env.Worktree = share
	reply, err := Handle(f.event(contract.PostToolBatch, shell("node scripts/fix.js", "ok", true)), env)
	if err != nil {
		t.Fatal(err)
	}
	if capture.GitCalls() != before {
		t.Fatalf("delivery started git again: %d -> %d", before, capture.GitCalls())
	}
	if !strings.Contains(reply.Context, "never imports") {
		t.Fatalf("shared snapshot was not used: %q", reply.Context)
	}
}

func TestBranchCheckoutBesideAScriptStillSeesTheEdit(t *testing.T) {
	f := newFixture(t)
	layerRule(f)
	root := filepath.FromSlash(f.root)
	f.file("core/order.js", "export const n = 1\n")
	gitRepo(t, root)
	gitRun(t, root, "branch", "other-branch")
	f.fresh("core/order.js", violating())
	got := f.send(f.event(contract.PostToolBatch, shell("git checkout other-branch", "ok", true), shell("node scripts/fix.js", "ok", true)))
	if !strings.Contains(got, "never imports") {
		t.Fatalf("a script beside a branch checkout was skipped: %q", got)
	}
}

func TestStashBesideAScriptDoesNotClaimEveryFile(t *testing.T) {
	f := newFixture(t)
	layerRule(f)
	root := filepath.FromSlash(f.root)
	for i := range 5 {
		f.file("core/f"+string(rune('a'+i))+".js", "export const n = 1\n")
	}
	gitRepo(t, root)
	for i := range 5 {
		f.file("core/f"+string(rune('a'+i))+".js", violating())
	}
	f.now = time.Now().Add(time.Minute)
	before := capture.GitCalls()
	got := f.send(f.event(contract.PostToolBatch, shell("git stash pop", "ok", true), shell("node scripts/fix.js", "ok", true)))
	if strings.Contains(got, "never imports") || capture.GitCalls() != before {
		t.Fatalf("stash beside a script claimed files or started git: %q calls %d -> %d", got, before, capture.GitCalls())
	}

	named := newFixture(t)
	layerRule(named)
	root = filepath.FromSlash(named.root)
	for i := range 5 {
		named.file("core/f"+string(rune('a'+i))+".js", "export const n = 1\n")
	}
	gitRepo(t, root)
	for i := range 5 {
		named.file("core/f"+string(rune('a'+i))+".js", violating())
	}
	named.now = time.Now().Add(time.Minute)
	var spans ChangedLines
	env := named.env()
	env.RecordShellChanges = func(c ChangedLines, _ map[string]int64) { spans = c }
	reply, err := Handle(named.event(contract.PostToolBatch, shell("git stash pop", "ok", true), shell("sed -i 's/n/n/' core/fa.js", "ok", true)), env)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(reply.Context, "never imports") {
		t.Fatalf("the named file beside a stash was dropped: %q", reply.Context)
	}
	if len(spans) != 1 || spanFor(spans, "core/fa.js") == nil {
		t.Fatalf("a stash caused a wide scan: %v", spans)
	}
}

func TestTreeMoveDoesNotMentionEachFile(t *testing.T) {
	f := newFixture(t)
	layerRule(f)
	root := filepath.FromSlash(f.root)
	for i := range 5 {
		f.file("core/f"+string(rune('a'+i))+".js", "export const n = 1\n")
	}
	gitRepo(t, root)
	for i := range 5 {
		f.file("core/f"+string(rune('a'+i))+".js", violating())
	}
	f.now = time.Now().Add(time.Minute)
	for _, cmd := range []string{"git stash pop", "git checkout other-branch"} {
		before := capture.GitCalls()
		if r := preEdit(f, shell(cmd, "", true)); r.Decision != "" {
			t.Fatalf("%s stopped the turn: %+v", cmd, r)
		}
		got := mention(t, f, cmd)
		if capture.GitCalls() != before {
			t.Fatalf("%s started git", cmd)
		}
		if strings.Contains(got, "never imports") {
			t.Fatalf("%s mentioned a rule per file: %q", cmd, got)
		}
	}
}

func TestBulkShellChangeIsNotPerFile(t *testing.T) {
	f := newFixture(t)
	layerRule(f)
	root := filepath.FromSlash(f.root)
	for i := range 3 {
		f.file("core/few"+string(rune('a'+i))+".js", "export const n = 1\n")
	}
	gitRepo(t, root)
	for i := range 3 {
		f.fresh("core/few"+string(rune('a'+i))+".js", violating())
	}
	if got := mention(t, f, "node scripts/fix.js"); !strings.Contains(got, "never imports") {
		t.Fatalf("three files were not caught: %q", got)
	}

	many := newFixture(t)
	layerRule(many)
	root = filepath.FromSlash(many.root)
	for i := range 33 {
		many.file("core/n"+strconv.Itoa(i)+".js", "export const n = 1\n")
	}
	gitRepo(t, root)
	for i := range 33 {
		many.file("core/n"+strconv.Itoa(i)+".js", violating())
	}
	many.now = time.Now().Add(time.Minute)
	if got := mention(t, many, "node scripts/fix.js"); strings.Contains(got, "never imports") {
		t.Fatalf("a bulk change mentioned a rule: %q", got)
	}
}

func TestNamedFileSurvivesABulkChange(t *testing.T) {
	f := newFixture(t)
	layerRule(f)
	root := filepath.FromSlash(f.root)
	f.file("core/named.js", "export const n = 1\n")
	for i := range 33 {
		f.file("core/n"+strconv.Itoa(i)+".js", "export const n = 1\n")
	}
	gitRepo(t, root)
	f.file("core/named.js", violating())
	for i := range 33 {
		f.file("core/n"+strconv.Itoa(i)+".js", "export const n = 1\nexport const extra = "+strconv.Itoa(i)+"\n")
	}
	f.now = time.Now().Add(time.Minute)
	got := mention(t, f, "sed -i 's/n/n/' core/named.js")
	if !strings.Contains(got, "never imports") {
		t.Fatalf("the named file was dropped with the bulk change: %q", got)
	}
}

func TestShellDiffUsesHunkLines(t *testing.T) {
	f := newFixture(t)
	f.start("startup")
	body := "line one\nline two\nline three\nline four\n"
	f.file("src/a.ts", body)
	gitRepo(t, filepath.FromSlash(f.root))
	f.fresh("src/a.ts", "line one\nline two\nline THREE\nline four\n")
	f.fresh("src/new.ts", "a\nb\nc\n")
	var got ChangedLines
	env := f.env()
	env.RecordShellChanges = func(c ChangedLines, _ map[string]int64) { got = c }
	if _, err := Handle(f.event(contract.PostToolBatch, shell("node scripts/fix.js", "ok", true)), env); err != nil {
		t.Fatal(err)
	}
	edited := spanFor(got, "src/a.ts")
	if len(edited) != 1 || edited[0].From != 3 || edited[0].To != 3 || edited[0].To == math.MaxInt32 {
		t.Fatalf("edited span: %+v", edited)
	}
	created := spanFor(got, "src/new.ts")
	if len(created) != 1 || created[0].From != 1 || created[0].To != 3 {
		t.Fatalf("new file span: %+v", created)
	}
}

func spanFor(got ChangedLines, suffix string) []LineSpan {
	for path, spans := range got {
		if strings.HasSuffix(filepath.ToSlash(path), suffix) {
			return spans
		}
	}
	return nil
}

func TestEditAndShellWriteDeliverTheSameRule(t *testing.T) {
	const line = "Keep handlers small."
	setup := func(t *testing.T) *fixture {
		t.Helper()
		f := newFixture(t)
		f.heldLearned(spec{id: "mx_small1", kind: "rule", scope: "src/**", source: "review", evidence: "review",
			producer: "learn-deeper", oneLine: line})
		f.start("startup")
		return f
	}
	byEdit := setup(t)
	p := byEdit.file("src/a.ts", "export const a = 1\n")
	editOut := byEdit.send(byEdit.event(contract.PostToolBatch, edit(p, "export const a = 2\n")))
	byShell := setup(t)
	byShell.file("src/a.ts", "export const a = 1\n")
	gitRepo(t, filepath.FromSlash(byShell.root))
	byShell.fresh("src/a.ts", "export const a = 2\n")
	shellOut := mention(t, byShell, "node scripts/fix.js")
	if !strings.Contains(editOut, line) || !strings.Contains(shellOut, line) {
		t.Fatalf("edit %q\nshell %q", editOut, shellOut)
	}
	outside := setup(t)
	outside.file("other/a.ts", "export const a = 1\n")
	gitRepo(t, filepath.FromSlash(outside.root))
	outside.fresh("other/a.ts", "export const a = 2\n")
	if got := mention(t, outside, "node scripts/fix.js"); strings.Contains(got, line) {
		t.Fatalf("out of scope mentioned: %q", got)
	}
	quiet := setup(t)
	quiet.file("src/a.ts", "export const a = 1\n")
	gitRepo(t, filepath.FromSlash(quiet.root))
	quiet.fresh("src/a.ts", "export const a = 2\n")
	before := capture.GitCalls()
	if got := mention(t, quiet, "git log -1"); strings.Contains(got, line) || capture.GitCalls() != before {
		t.Fatalf("read-only delivered or started git: %q calls %d -> %d", got, before, capture.GitCalls())
	}
}

func TestEditAndVisibleShellStopTheSamePattern(t *testing.T) {
	const line = "Use the structured accessor."
	setup := func(t *testing.T) *fixture {
		t.Helper()
		f := newFixture(t)
		f.heldLearned(spec{id: "mx_access", kind: "rule", scope: "src/**", source: "review", evidence: "review",
			producer: "learn-deeper", oneLine: line, when: []string{"anti:oldAccessor()"}})
		f.start("startup")
		return f
	}
	byEdit := setup(t)
	if r := preEdit(byEdit, edited(byEdit, "src/a.ts", "export {}", "oldAccessor()")); r.Decision != contract.Deny || !strings.Contains(r.Reason, line) {
		t.Fatalf("edit: %+v", r)
	}
	byShell := setup(t)
	byShell.file("src/a.ts", "export {}\n")
	cmd := "cat > src/a.ts <<'EOF'\noldAccessor()\nEOF\n"
	if r := preEdit(byShell, shell(cmd, "", true)); r.Decision != contract.Deny || !strings.Contains(r.Reason, line) {
		t.Fatalf("shell: %+v", r)
	}
	harmless := setup(t)
	if r := preEdit(harmless, edited(harmless, "src/a.ts", "export {}", "newAccessor()")); r.Decision != "" {
		t.Fatalf("edit without the pattern stopped: %+v", r)
	}
	if r := preEdit(harmless, shell("cat > src/a.ts <<'EOF'\nnewAccessor()\nEOF\n", "", true)); r.Decision != "" {
		t.Fatalf("shell without the pattern stopped: %+v", r)
	}
}

func TestBlindShellWriteMatchesTheEditRule(t *testing.T) {
	const line = "Use the structured accessor."
	f := newFixture(t)
	f.heldLearned(spec{id: "mx_access", kind: "rule", scope: "src/**", source: "review", evidence: "review",
		producer: "learn-deeper", oneLine: line, when: []string{"anti:oldAccessor()"}})
	f.start("startup")
	f.file("src/a.ts", "export const a = 1\n")
	gitRepo(t, filepath.FromSlash(f.root))
	f.fresh("src/a.ts", "export const a = 1\noldAccessor()\n")
	got := mention(t, f, "perl -pi -e 's/a/a/' src/a.ts")
	if !strings.Contains(got, line) {
		t.Fatalf("blind write did not mention the rule an edit would stop: %q", got)
	}
	quiet := newFixture(t)
	quiet.heldLearned(spec{id: "mx_access", kind: "rule", scope: "src/**", source: "review", evidence: "review",
		producer: "learn-deeper", oneLine: line, when: []string{"anti:oldAccessor()"}})
	quiet.start("startup")
	quiet.file("src/a.ts", "export const a = 1\n")
	gitRepo(t, filepath.FromSlash(quiet.root))
	quiet.fresh("src/a.ts", "export const a = 2\n")
	if got := mention(t, quiet, "perl -pi -e 's/a/a/' src/a.ts"); strings.Contains(got, line) {
		t.Fatalf("a change without the pattern mentioned it: %q", got)
	}
}

func TestShellFormsCaughtAfterTheCommand(t *testing.T) {
	forms := []string{
		"git apply fix.patch",
		"patch -p1 < fix.patch",
		"perl -pi -e 's/a/a/' core/order.js",
		"awk -i inplace '{print}' core/order.js",
		"dd of=core/order.js",
		"python - <<'PY'\nopen(target,'w').write(payload)\nPY\n",
		"[IO.File]::WriteAllLines('core/order.js', @('a','b'))",
	}
	for _, cmd := range forms {
		t.Run(cmd, func(t *testing.T) {
			f := newFixture(t)
			layerRule(f)
			f.file("core/order.js", "export function find() { return 1 }\n")
			gitRepo(t, filepath.FromSlash(f.root))
			f.fresh("core/order.js", violating())
			before := capture.GitCalls()
			var spans ChangedLines
			env := f.env()
			env.RecordShellChanges = func(c ChangedLines, _ map[string]int64) { spans = c }
			reply, err := Handle(f.event(contract.PostToolBatch, shell(cmd, "ok", true)), env)
			if err != nil {
				t.Fatal(err)
			}
			got := reply.Context
			if !strings.Contains(got, "never imports") {
				t.Fatalf("not caught: %q git+%d spans=%v", got, capture.GitCalls()-before, spans)
			}
		})
	}
}

func TestVisibleShellFormsStopBefore(t *testing.T) {
	line := "import { warn } from '../api/errors.js'"
	forms := []string{
		"tee core/order.js <<'EOF'\n" + line + "\nEOF\n",
		"echo \"" + line + "\" >> core/order.js",
		"Add-Content core/order.js -Value \"" + line + "\"",
		"Out-File -FilePath core/order.js -InputObject \"" + line + "\"",
		"python - <<'PY'\nopen(\"core/order.js\",\"w\").write(\"" + line + "\\n\")\nPY\n",
	}
	for _, cmd := range forms {
		t.Run(cmd, func(t *testing.T) {
			f := newFixture(t)
			layerRule(f)
			f.file("core/order.js", "export const n = 1\n")
			if r := preEdit(f, shell(cmd, "", true)); r.Decision != contract.Deny || !strings.Contains(r.Reason, "never imports") {
				t.Fatalf("not seen before the command: %+v", r)
			}
		})
	}
}

func TestCheckoutPathNamesTheFile(t *testing.T) {
	const line = "Keep handlers small."
	f := newFixture(t)
	f.heldLearned(spec{id: "mx_small1", kind: "rule", scope: "src/**", source: "review", evidence: "review",
		producer: "learn-deeper", oneLine: line})
	f.start("startup")
	f.file("src/a.ts", "export const a = 1\n")
	gitRepo(t, filepath.FromSlash(f.root))
	f.now = time.Now().Add(time.Minute)
	got := mention(t, f, "git checkout src/a.ts")
	if !strings.Contains(got, line) {
		t.Fatalf("git checkout src/a.ts did not count as an edit: %q", got)
	}
}

func TestRestoreToHeadDoesNotTreatCommittedTextAsNew(t *testing.T) {
	const plain = "Keep handlers small."
	const patterned = "Use the structured accessor."
	for _, cmd := range []string{"git checkout src/a.ts", "git checkout -- src/a.ts", "git restore src/a.ts"} {
		f := newFixture(t)
		f.heldLearned(spec{id: "mx_small1", kind: "rule", scope: "src/**", source: "review", evidence: "review",
			producer: "learn-deeper", oneLine: plain})
		f.heldLearned(spec{id: "mx_access", kind: "rule", scope: "src/**", source: "review", evidence: "review",
			producer: "learn-deeper", oneLine: patterned, when: []string{"anti:oldAccessor()"}})
		f.start("startup")
		f.file("src/a.ts", "export const a = 1\noldAccessor()\n")
		gitRepo(t, filepath.FromSlash(f.root))
		f.now = time.Now().Add(time.Minute)
		got := mention(t, f, cmd)
		if strings.Contains(got, patterned) {
			t.Fatalf("%s treated committed text as newly added: %q", cmd, got)
		}
		if !strings.Contains(got, plain) {
			t.Fatalf("%s did not count as an edit of that path: %q", cmd, got)
		}
	}
	dirty := newFixture(t)
	dirty.heldLearned(spec{id: "mx_access", kind: "rule", scope: "src/**", source: "review", evidence: "review",
		producer: "learn-deeper", oneLine: patterned, when: []string{"anti:oldAccessor()"}})
	dirty.start("startup")
	dirty.file("src/a.ts", "export const a = 1\n")
	gitRepo(t, filepath.FromSlash(dirty.root))
	dirty.fresh("src/a.ts", "export const a = 1\noldAccessor()\n")
	if got := mention(t, dirty, "git checkout src/a.ts"); !strings.Contains(got, patterned) {
		t.Fatalf("a checkout that left the pattern in the diff did not mention it: %q", got)
	}
}

func TestRestoreNamesTheFile(t *testing.T) {
	const line = "Keep handlers small."
	for _, cmd := range []string{"git checkout -- src/a.ts", "git restore src/a.ts"} {
		f := newFixture(t)
		f.heldLearned(spec{id: "mx_small1", kind: "rule", scope: "src/**", source: "review", evidence: "review",
			producer: "learn-deeper", oneLine: line})
		f.start("startup")
		f.file("src/a.ts", "export const a = 1\n")
		gitRepo(t, filepath.FromSlash(f.root))
		f.now = time.Now().Add(time.Minute)
		got := mention(t, f, cmd)
		if !strings.Contains(got, line) {
			t.Fatalf("%s did not count as an edit: %q", cmd, got)
		}
	}
}

func TestShellTouchTimingWithGit(t *testing.T) {
	f := newFixture(t)
	f.start("startup")
	f.file("core/a.js", "export {}\n")
	gitRepo(t, filepath.FromSlash(f.root))
	f.now = time.Now().Add(time.Minute)
	var longRead strings.Builder
	longRead.WriteString("echo ")
	for longRead.Len() < 40000 {
		longRead.WriteString("hello ")
	}
	var longWrite strings.Builder
	longWrite.WriteString("cat > core/a.js <<'EOF'\n")
	for longWrite.Len() < 40000 {
		longWrite.WriteString("export const x = 1\n")
	}
	longWrite.WriteString("EOF\n")
	measure := func(kind contract.Kind, command string) (p50, p95 time.Duration) {
		t.Helper()
		var samples []time.Duration
		for i := 0; i < 40; i++ {
			ev := f.event(kind, shell(command, "ok", true))
			start := time.Now()
			if kind == contract.PreTool {
				ev.Tool.Output = nil
				_ = SpeedBump(ev, f.env())
			} else if _, err := Handle(ev, f.env()); err != nil {
				t.Fatal(err)
			}
			if i >= 5 {
				samples = append(samples, time.Since(start))
			}
		}
		sortTimes(samples)
		return samples[len(samples)/2], samples[len(samples)*95/100]
	}
	rp50, rp95 := measure(contract.PreTool, longRead.String())
	pp50, pp95 := measure(contract.PostToolBatch, longRead.String())
	wp50, wp95 := measure(contract.PreTool, longWrite.String())
	op50, op95 := measure(contract.PostToolBatch, longWrite.String())
	f.agent = "codex"
	cp50, cp95 := measure(contract.PostTool, longRead.String())
	dp50, dp95 := measure(contract.PostTool, longWrite.String())
	t.Logf("with git read  pre  p50=%s p95=%s", rp50, rp95)
	t.Logf("with git read  post p50=%s p95=%s", pp50, pp95)
	t.Logf("with git write pre  p50=%s p95=%s", wp50, wp95)
	t.Logf("with git write post p50=%s p95=%s", op50, op95)
	t.Logf("with git codex read  post p50=%s p95=%s", cp50, cp95)
	t.Logf("with git codex write post p50=%s p95=%s", dp50, dp95)
	if rp95 > 500*time.Millisecond || pp95 > 500*time.Millisecond || cp95 > 500*time.Millisecond {
		t.Fatalf("read-only hook started git: pre %s batch %s post %s", rp95, pp95, cp95)
	}
}
