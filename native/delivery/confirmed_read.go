package delivery

import (
	"os"
	"path/filepath"
	"strings"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
)

// Codex can send bare stdout for both successful and failed commands.
// Only corroborate a single literal read against its complete checkout file.
// This does not certify the shell command, an edit, or a test result.
func confirmedTrialRead(v toolView, snap *entries.Snapshot) bool {
	out := v.output
	if v.name != contract.ToolRead || v.failed || v.subagent || !v.readFromStart || v.end != 0 ||
		out == nil || !out.OK || out.Background || out.Interrupted || out.ExitCode != nil ||
		len(out.Text) == 0 || len(out.Text) > 192<<10 || !plainDocPath(v.rel) {
		return false
	}
	for i := range snap.Items {
		item := &snap.Items[i]
		if !item.Entry.LearnedTrial() || !inScope(item, v.rel) {
			continue
		}
		root, err := os.OpenRoot(filepath.FromSlash(v.checkout))
		if err != nil {
			return false
		}
		defer root.Close()
		body := readAnchor(root, v.rel)
		if len(body) == 0 || strings.TrimSpace(out.Text) == "" {
			return false
		}
		// PowerShell can translate line endings and append a final newline.
		normalize := func(s string) string {
			return strings.TrimSuffix(strings.ReplaceAll(s, "\r\n", "\n"), "\n")
		}
		return normalize(string(body)) == normalize(out.Text)
	}
	return false
}
