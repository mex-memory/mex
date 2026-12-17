package delivery

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/crossing"
)

func datesRepo(t *testing.T, agent string) (*fixture, string) {
	t.Helper()
	f := newFixture(t)
	f.agent = agent
	root := filepath.FromSlash(f.root)
	f.file("apps/api/dates.ts", "export {}\n")
	gitCmd(t, root, "init")
	gitCmd(t, root, "add", "apps/api/dates.ts")
	gitCmd(t, root, "commit", "-m", "base")
	const id = "mx_layer1"
	const line = "Dates stay on date-fns."
	f.entry(layerSpec(id, line, "person", "person", "", "complete"))
	f.verdict(id, held)
	f.start("startup")
	return f, root
}

func shellTool(agent, command string) contract.Tool {
	raw := "Bash"
	if agent == "codex" {
		raw = "command_execution"
	}
	return contract.Tool{Name: contract.ToolShell, RawName: raw, Input: contract.ToolInput{Command: command}}
}

func postKind(agent string) contract.Kind {
	if agent == "codex" {
		return contract.PostTool
	}
	return contract.PostToolBatch
}

func TestShellHeredocCrossStaysUntilTheEditIsCommitted(t *testing.T) {
	f, root := datesRepo(t, "claude-code")
	const id = "mx_layer1"
	const line = "Dates stay on date-fns."
	cmd := "cat > apps/api/dates.ts <<'EOF'\nimport m from 'moment'\nexport {}\nEOF\n"
	tool := shellTool(f.agent, cmd)
	if r := preEdit(f, tool); r.Decision != contract.Deny || !strings.Contains(r.Reason, line) {
		t.Fatalf("heredoc not stopped: %+v", r)
	}
	if r := preEdit(f, tool); r.Decision != "" {
		t.Fatalf("heredoc stopped twice: %+v", r)
	}
	if !Deliberate(f.dir, f.event(contract.PreTool, tool), currentEpoch(t, f))[id] {
		t.Fatal("the repeated heredoc is not a knowing cross")
	}
	bad := "import m from 'moment'\nexport {}\n"
	if err := os.WriteFile(filepath.Join(root, "apps", "api", "dates.ts"), []byte(bad), 0o600); err != nil {
		t.Fatal(err)
	}
	if !crossing.Open(f.dir, f.root).Keeps(id) {
		t.Fatal("the heredoc crossing was not recorded from the bytes before the write")
	}
	if got := stageVerdict(t, f, id); got != held {
		t.Fatalf("verdict while the heredoc is uncommitted: %q, want held", got)
	}
	f.journal(editRow("apps/api/dates.ts"))
	stop := stopNow(f)
	if stop.Decision != "" || !strings.Contains(stop.PersonLine, line) || !strings.Contains(stop.PersonLine, "apps/api/dates.ts") || strings.Contains(stop.PersonLine, "\n") {
		t.Fatalf("person line: %+v", stop)
	}
	assertShownToPerson(t, stop, line, false)
	harmless := shellTool(f.agent, "cat > apps/api/dates.ts <<'EOF'\nexport const n = 1\nEOF\n")
	if r := preEdit(f, harmless); r.Decision != "" {
		t.Fatalf("a heredoc that does not add the pattern was stopped: %+v", r)
	}
	gitCmd(t, root, "add", "apps/api/dates.ts")
	gitCmd(t, root, "commit", "-m", "cross")
	if crossing.Open(f.dir, f.root).Keeps(id) {
		t.Fatal("committing the heredoc edit must release the rule")
	}
	if got := stageVerdict(t, f, id); got != broken {
		t.Fatalf("verdict after the heredoc is committed: %q, want broken", got)
	}
}

func TestShellSetContentCrossStaysUntilTheEditIsCommitted(t *testing.T) {
	f, root := datesRepo(t, "codex")
	const id = "mx_layer1"
	const line = "Dates stay on date-fns."
	cmd := "Set-Content -Path apps/api/dates.ts -Value \"import m from 'moment'\""
	tool := shellTool(f.agent, cmd)
	if r := preEdit(f, tool); r.Decision != contract.Deny || !strings.Contains(r.Reason, line) {
		t.Fatalf("Set-Content not stopped: %+v", r)
	}
	if r := preEdit(f, tool); r.Decision != "" {
		t.Fatalf("Set-Content stopped twice: %+v", r)
	}
	if !Deliberate(f.dir, f.event(contract.PreTool, tool), currentEpoch(t, f))[id] {
		t.Fatal("the repeated Set-Content is not a knowing cross")
	}
	if err := os.WriteFile(filepath.Join(root, "apps", "api", "dates.ts"), []byte("import m from 'moment'\nexport {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if got := stageVerdict(t, f, id); got != held {
		t.Fatalf("verdict while Set-Content is uncommitted: %q, want held", got)
	}
	f.journal(editRow("apps/api/dates.ts"))
	stop := stopNow(f)
	if stop.Decision != "" || !strings.Contains(stop.PersonLine, "apps/api/dates.ts") || strings.Contains(stop.PersonLine, "\n") {
		t.Fatalf("person line: %+v", stop)
	}
	assertShownToPerson(t, stop, line, false)
	gitCmd(t, root, "add", "apps/api/dates.ts")
	gitCmd(t, root, "commit", "-m", "cross")
	if got := stageVerdict(t, f, id); got != broken {
		t.Fatalf("verdict after Set-Content is committed: %q, want broken", got)
	}
}

func TestBlindShellWriteHoldsWithoutAKnowingCross(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			f, root := datesRepo(t, agent)
			const id = "mx_layer1"
			cmd := "node -e \"const fs=require('fs');const p='apps/api/dates.ts';fs.writeFileSync(p, src)\""
			tool := shellTool(agent, cmd)
			if r := preEdit(f, tool); r.Decision != "" {
				t.Fatalf("a write whose text is not in the command was stopped: %+v", r)
			}
			if Deliberate(f.dir, f.event(contract.PreTool, tool), currentEpoch(t, f))[id] {
				t.Fatal("a blind write must not be recorded as deliberate")
			}
			if err := os.WriteFile(filepath.Join(root, "apps", "api", "dates.ts"), []byte("import m from 'moment'\nexport {}\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			// The post-tool event occurs after the write, even on slow filesystems.
			f.now = time.Now()
			f.send(f.event(postKind(agent), shell(cmd, "ok", true)))
			if Deliberate(f.dir, f.event(contract.PreTool, tool), currentEpoch(t, f))[id] {
				t.Fatal("the diff must not mark the cross deliberate")
			}
			if !crossing.Open(f.dir, f.root).Keeps(id) {
				t.Fatal("the diff must hold the rule from the bytes saved before the command")
			}
			if got := stageVerdict(t, f, id); got != held {
				t.Fatalf("verdict while the blind write is uncommitted: %q, want held", got)
			}
			f.journal(editRow("apps/api/dates.ts"))
			stop := stopNow(f)
			if strings.Contains(stop.PersonLine, "crossed a rule") || stop.Decision != "" {
				t.Fatalf("a blind write must not be told as a knowing cross: %+v", stop)
			}
			if err := os.WriteFile(filepath.Join(root, "README"), []byte("note\n"), 0o600); err != nil {
				t.Fatal(err)
			}
			gitCmd(t, root, "add", "README")
			gitCmd(t, root, "commit", "-m", "unrelated")
			if got := stageVerdict(t, f, id); got != held {
				t.Fatalf("an unrelated commit released the blind write: %q", got)
			}
			gitCmd(t, root, "add", "apps/api/dates.ts")
			gitCmd(t, root, "commit", "-m", "cross")
			if crossing.Open(f.dir, f.root).Keeps(id) {
				t.Fatal("committing the blind write must release the rule")
			}
			if got := stageVerdict(t, f, id); got != broken {
				t.Fatalf("verdict after the blind write is committed: %q, want broken", got)
			}
		})
	}
}

func TestBlindWriteThatDoesNotBreakTheRuleRecordsNothing(t *testing.T) {
	f, root := datesRepo(t, "claude-code")
	cmd := "node -e \"const fs=require('fs');const p='apps/api/dates.ts';fs.writeFileSync(p, src)\""
	if r := preEdit(f, shellTool(f.agent, cmd)); r.Decision != "" {
		t.Fatalf("stopped: %+v", r)
	}
	if err := os.WriteFile(filepath.Join(root, "apps", "api", "dates.ts"), []byte("export const n = 1\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.send(f.event(contract.PostToolBatch, shell(cmd, "ok", true)))
	if crossing.Open(f.dir, f.root).Keeps("mx_layer1") {
		t.Fatal("a blind write that does not add the pattern must not record a crossing")
	}
	if got := stageVerdict(t, f, "mx_layer1"); got != held {
		t.Fatalf("verdict: %q, want held", got)
	}
}

func TestUnnamedScriptDoesNotRecordACrossing(t *testing.T) {
	f, root := datesRepo(t, "claude-code")
	cmd := "node scripts/fix.js"
	if r := preEdit(f, shellTool(f.agent, cmd)); r.Decision != "" {
		t.Fatalf("an unnamed script was stopped: %+v", r)
	}
	if err := os.WriteFile(filepath.Join(root, "apps", "api", "dates.ts"), []byte("import m from 'moment'\nexport {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.send(f.event(contract.PostToolBatch, shell(cmd, "ok", true)))
	if crossing.Open(f.dir, f.root).Keeps("mx_layer1") {
		t.Fatal("a script that does not name the file has no pre-image and must not record a crossing")
	}
	if Deliberate(f.dir, f.event(contract.PreTool, shellTool(f.agent, cmd)), currentEpoch(t, f))["mx_layer1"] {
		t.Fatal("an unnamed script must not be deliberate")
	}
	f.journal(commandRow(cmd, 0))
	stop := stopNow(f)
	if strings.Contains(stop.PersonLine, "crossed a rule") {
		t.Fatalf("an unnamed script was told as a knowing cross: %+v", stop)
	}
}

func TestStopJoinsTheCrossingLineAndTheSendBack(t *testing.T) {
	f, root := datesRepo(t, "claude-code")
	apiObligation(f)
	const line = "Dates stay on date-fns."
	cmd := "cat > apps/api/dates.ts <<'EOF'\nimport m from 'moment'\nexport {}\nEOF\n"
	tool := shellTool(f.agent, cmd)
	if r := preEdit(f, tool); r.Decision != contract.Deny {
		t.Fatalf("heredoc not stopped: %+v", r)
	}
	if r := preEdit(f, tool); r.Decision != "" {
		t.Fatalf("heredoc stopped twice: %+v", r)
	}
	if err := os.WriteFile(filepath.Join(root, "apps", "api", "dates.ts"), []byte("import m from 'moment'\nexport {}\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	f.file("packages/api/src/x.ts", "export {}\n")
	f.journal(editRow("apps/api/dates.ts"), editRow("packages/api/src/x.ts"))
	stop := stopNow(f)
	if stop.Decision != contract.Deny {
		t.Fatalf("the finish-line check did not send the agent back: %+v", stop)
	}
	if strings.Contains(stop.Reason, "crossed a rule") || strings.Contains(stop.Reason, line) {
		t.Fatalf("the model was given the person line:\n%s", stop.Reason)
	}
	if !strings.Contains(stop.Reason, "npm run -w packages/api test") {
		t.Fatalf("reason lacks the send-back:\n%s", stop.Reason)
	}
	if !strings.Contains(stop.PersonLine, "run npm run -w packages/api test") || !strings.Contains(stop.PersonLine, "crossed a rule") || !strings.Contains(stop.PersonLine, "apps/api/dates.ts") {
		t.Fatalf("person line is not both sentences: %q", stop.PersonLine)
	}
	if strings.Contains(stop.PersonLine, "\n") || strings.Contains(stop.PersonLine, "sending you back") {
		t.Fatalf("person line is more than one line, or the model prompt: %q", stop.PersonLine)
	}
	assertShownToPerson(t, stop, "run npm run -w packages/api test", true)
	assertShownToPerson(t, stop, "crossed a rule", true)
	f.journal(editRow("apps/api/other.ts"))
	again := stopNow(f)
	if strings.Contains(again.PersonLine, "crossed a rule") || again.Decision != "" {
		t.Fatalf("the next stop repeated a line or a send-back: %+v", again)
	}
}
