package delivery

import (
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/internal/contract"
)

// The recorded Codex PostToolUse-Bash payload has bare CRLF text. A shell
// error can also arrive without a status, so a path alone isn't evidence.
func TestCodexTrialReadWithoutExitStatus(t *testing.T) {
	const source = "export function sum(a, b) {\n  return a + b;\n}\n"
	const title = "When parsing invoice totals, preserve the currency code."
	const file = "billing/ledger.ts"
	const command = "Get-Content " + file
	f := newFixture(t)
	f.agent = "codex"
	f.file(file, source)
	f.heldLearned(spec{id: "mx_invoice1", kind: "rule", level: "personal", scope: file, source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: title})
	read := func(cmd string, out contract.ToolOutput) string {
		tool := contract.Tool{Name: contract.ToolShell, RawName: "Bash", Input: contract.ToolInput{Command: cmd}, Output: &out}
		return f.send(f.event(contract.PostTool, tool))
	}
	f.task("Improve invoice totals for credit transactions.")
	failure := 1
	for _, out := range []contract.ToolOutput{
		{OK: true}, {OK: true, Text: "Get-Content : Access denied"}, {OK: true, Text: source[:28]},
		{OK: true, Text: source + "another file"}, {OK: true, Text: source, Background: true},
		{OK: true, Text: source, Interrupted: true}, {OK: false, Text: source, ExitCode: &failure},
	} {
		mustBeEmpty(t, read(command, out))
	}
	for _, cmd := range []string{"cat billing/ledger.ts other.ts", command + " | Select-String return", command + "; Write-Output x"} {
		mustBeEmpty(t, read(cmd, contract.ToolOutput{OK: true, Text: source}))
	}
	mustHave(t, read(command, contract.ToolOutput{OK: true, Text: strings.ReplaceAll(source, "\n", "\r\n")}), title)
	mustBeEmpty(t, read(command, contract.ToolOutput{OK: true, Text: source}))
}

func TestCodexTrialReadRejectsLinkOutsideCheckout(t *testing.T) {
	f := newFixture(t)
	f.agent = "codex"
	const text = "export const rate = 10\n"
	const file = "ledger.ts"
	target := filepath.Join(t.TempDir(), "outside.ts")
	if err := os.WriteFile(target, []byte(text), 0600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(filepath.FromSlash(f.root), file)); err != nil {
		t.Skip(err)
	}
	f.heldLearned(spec{id: "mx_invoice1", kind: "rule", level: "personal", scope: file, source: "review", evidence: "review", producer: "learn-deeper", label: "Learned, trial. Learned from 1 PR", oneLine: "Preserve the currency code."})
	tool := contract.Tool{Name: contract.ToolShell, RawName: "Bash", Input: contract.ToolInput{Command: "cat " + file}, Output: &contract.ToolOutput{OK: true, Text: text}}
	mustBeEmpty(t, f.send(f.event(contract.PostTool, tool)))
}
