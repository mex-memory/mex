package delivery

// Stop checks on files: a generated file edited by hand, and a lockfile from
// the wrong package manager (plan sheet 42, layer E). Both read only what
// MEX saw: the journal's edit rows and commands, and the files' times on
// disk. Neither runs a command.

import (
	"encoding/json"
	"fmt"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/shellparse"
	"github.com/mex-memory/mex/native/record"
)

const (
	// stopMaxGenerated bounds the generated-file pitfalls one reason names.
	stopMaxGenerated = 3
	// stopLockfileRule is the budget id of the built-in lockfile check.
	stopLockfileRule = "mex:lockfile"
	// stopMaxPackages bounds the package folders the lockfile check stats.
	stopMaxPackages = 64
	// recipesBytes bounds the setup facts file the lockfile check reads.
	recipesBytes = 4 << 20
)

// ── Generated files ──

// generatedFindings: a generated-file pitfall (knowledge-08: .gitattributes,
// a generated header, or history) whose file the turn edited with an edit
// tool or named shell write, and that no later generator rewrote.
func generatedFindings(ev contract.Event, snap *entries.Snapshot, turn stopTurn, state *bumpState, broadLearned func(*entries.Entry) bool, supported func(*entries.Item, string) bool, fullItem func(*entries.Item) *entries.Item) []stopFinding {
	var out []stopFinding
	for i := range snap.Items {
		it := &snap.Items[i]
		e := it.Entry
		if e == nil || e.Kind != "pitfall" || !it.Generated || it.NeedsHintGate || state.Stopped[e.ID] {
			continue
		}
		var edited []string
		for rel, id := range turn.lastEdit {
			// A file a command changed without naming it was not edited by hand.
			if !inScope(it, rel) || turn.rows[turn.editIndex[id]].ShellPart == -1 || generatedEditResolved(ev, rel, id, turn) {
				continue
			}
			edited = append(edited, rel)
		}
		if len(edited) == 0 {
			continue
		}
		sort.Strings(edited)
		if broadLearned(e) || !supported(it, edited[0]) {
			continue
		}
		why := "MEX has it recorded as generated."
		if f := fullItem(it); f != nil && f.Entry.OneLine != "" {
			why = f.Entry.OneLine
		}
		out = append(out, stopFinding{rule: e.ID, files: edited, title: e.OneLine, checkKind: "generated", line: fmt.Sprintf(
			"You edited %s by hand. %s Undo the hand edit, make the change where the file is generated from, and regenerate it. (%s)",
			namedFiles(edited), why, e.ID)})
		if len(out) == stopMaxGenerated {
			break
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].rule < out[j].rule })
	return out
}

// generatedEditResolved is true when the hand edit was removed or the file
// may have been regenerated. The latter is enough to keep Stop quiet.
func generatedEditResolved(ev contract.Event, rel string, editID int64, turn stopTurn) bool {
	if !turn.commandAfter(editID) {
		return false
	}
	info, err := os.Stat(filepath.Join(ev.Checkout, filepath.FromSlash(rel)))
	if os.IsNotExist(err) {
		return true
	}
	editIdx := turn.editIndex[editID]
	edit := turn.rows[editIdx]
	at, timeErr := time.Parse(time.RFC3339Nano, edit.TS)
	newer := err == nil && timeErr == nil && info.ModTime().After(at)
	if ev.Agent != "claude-code" && ev.Agent != "codex" {
		return newer
	}
	for _, row := range turn.rows[editIdx+1:] {
		if row.Kind != "command" {
			continue
		}
		cmd := turn.command(row)
		writePart := 0
		if turn.shellCall[editID] == row.ID {
			writePart = edit.ShellPart
		}
		if writePart > 0 && cmd.generatedAt(edit) {
			return true // the generator's own named output
		}
		mayGenerate := func(part string) bool { return generatorMayWrite(part, rel) }
		// The hook timestamps the entire shell call when it returns. If a
		// later generator in that call has unknown outputs, the final file
		// and command cannot tell whether the hand edit survived.
		if writePart > 0 && cmd.covers(writePart, false, mayGenerate) {
			return true
		}
		if newer && cmd.covers(writePart, false, mayGenerate) {
			return true
		}
	}
	return false
}

func generatorMayWrite(segment, rel string) bool {
	if !generatorCommand(segment) {
		return false
	}
	words := commandWords(segment)
	if baseName(words[0]) != "protoc" {
		return true
	}
	// The descriptor-only invocation has one explicit output. Plugin
	// outputs, response files and shell substitutions can add other paths.
	output := ""
	for _, word := range words[1:] {
		if strings.HasPrefix(word, "--descriptor_set_out=") && output == "" {
			output = strings.TrimPrefix(word, "--descriptor_set_out=")
		} else if !strings.HasSuffix(word, ".proto") || strings.HasPrefix(word, "-") {
			return true
		}
		if strings.ContainsAny(word, "$%*?[]{}<>|&;`") || strings.HasPrefix(word, "@") {
			return true
		}
	}
	// A different basename rules it out even if the tool ran in a
	// subdirectory the Stop payload does not identify.
	return output == "" || strings.EqualFold(path.Base(strings.ReplaceAll(output, "\\", "/")), path.Base(rel))
}

func (c stopCommand) generatedAt(edit record.JournalEntry) bool {
	part := edit.ShellPart
	return part > 0 && part <= len(c.parts) &&
		(generatorCommand(c.parts[part-1].Text) || edit.ShellOutput && c.ranInUnit(part, generatorCommand))
}

func generatorCommand(segment string) bool {
	words := commandWords(shellparse.WithoutRedirects(segment))
	if len(words) == 0 {
		return false
	}
	_, script := scriptOf(words)
	if script == "generate" || script == "codegen" || strings.HasPrefix(script, "generate:") || strings.HasPrefix(script, "codegen:") {
		return true
	}
	switch baseName(words[0]) {
	case "go":
		return len(words) > 1 && words[1] == "generate"
	case "make", "gmake", "just", "task":
		return wordsContain(words[1:], "generate") || wordsContain(words[1:], "codegen")
	case "protoc", "buf":
		return baseName(words[0]) == "protoc" || len(words) > 1 && words[1] == "generate"
	}
	return false
}

// ── Lockfiles ──

// lockfiles maps each package manager's lockfile to its manager.
var lockfiles = map[string]string{
	"package-lock.json":   "npm",
	"npm-shrinkwrap.json": "npm",
	"pnpm-lock.yaml":      "pnpm",
	"yarn.lock":           "yarn",
	"bun.lock":            "bun",
	"bun.lockb":           "bun",
}

// installCommand is the command each manager installs with.
var installCommand = map[string]string{"npm": "npm install", "pnpm": "pnpm install", "yarn": "yarn install", "bun": "bun install"}

// setupRecipes is the part of setup's recipes.json (setup facts contract)
// the lockfile check reads.
type setupRecipes struct {
	Version  int    `json:"version"`
	Manager  string `json:"manager"`
	Packages []struct {
		Path string `json:"path"`
		Kind string `json:"kind"`
	} `json:"packages"`
	Review []struct {
		Kind string `json:"kind"`
	} `json:"review"`
}

// lockfileFinding: a turn that ran a command left a lockfile from another
// package manager than the one setup found, in the root or a Node package
// folder, written since the turn began. Built in: it needs no entry. Silent
// when setup found no manager, or the repo already keeps two lockfiles.
// Claude Code and Codex are blamed only for a lockfile this turn's journal
// shows them writing, or for an install or add of the wrong manager. A file
// the person wrote in their own terminal, including one the journal only
// discovered, stays quiet. Other agents still use the file time alone.
func lockfileFinding(ev contract.Event, env Environment, turn stopTurn, turnStart func() time.Time) (stopFinding, bool) {
	if !turn.commands || env.Home == "" {
		return stopFinding{}, false
	}
	facts, ok := readSetupRecipes(filepath.Join(env.Home, "projects", ev.ProjectID, "recipes.json"))
	if !ok || installCommand[facts.Manager] == "" {
		return stopFinding{}, false
	}
	for _, r := range facts.Review {
		if r.Kind == "two-lockfiles" {
			return stopFinding{}, false
		}
	}
	folders := []string{""}
	for _, p := range facts.Packages {
		if p.Kind == "node" && p.Path != "" && len(folders) < stopMaxPackages {
			folders = append(folders, p.Path)
		}
	}
	names := make([]string, 0, len(lockfiles))
	for name := range lockfiles {
		names = append(names, name)
	}
	sort.Strings(names)
	installers := map[string]bool{}
	namedWrites := map[string]bool{}
	if ev.Agent == "claude-code" || ev.Agent == "codex" {
		for _, row := range turn.rows {
			if row.Kind == "edit" && row.ShellPart != -1 {
				rel := cleanRel(row.Text)
				if lockfiles[path.Base(rel)] != "" {
					namedWrites[rel] = true
				}
			}
			if row.Kind != "command" {
				continue
			}
			cmd := turn.command(row)
			for i, part := range cmd.parts {
				if !cmd.status[i].Ran {
					continue
				}
				words := commandWords(shellparse.WithoutRedirects(part.Text))
				if len(words) < 2 {
					continue
				}
				manager := baseName(words[0])
				if installCommand[manager] != "" && (words[1] == "install" || words[1] == "i" || words[1] == "add") {
					installers[manager] = true
				}
			}
		}
		if len(installers)+len(namedWrites) == 0 {
			return stopFinding{}, false
		}
	}
	since := turnStart()
	if since.IsZero() {
		return stopFinding{}, false
	}
	var found []string
	wrong := ""
	for _, folder := range folders {
		for _, name := range names {
			manager := lockfiles[name]
			if manager == facts.Manager {
				continue
			}
			rel := path.Join(folder, name)
			if (ev.Agent == "claude-code" || ev.Agent == "codex") && !installers[manager] && !namedWrites[cleanRel(rel)] {
				continue
			}
			info, err := os.Stat(filepath.Join(ev.Checkout, filepath.FromSlash(rel)))
			if err != nil || !info.Mode().IsRegular() || !info.ModTime().After(since) {
				continue
			}
			found = append(found, rel)
			if wrong == "" {
				wrong = manager
			}
		}
	}
	if len(found) == 0 {
		return stopFinding{}, false
	}
	return stopFinding{rule: stopLockfileRule, files: found, title: "Lockfile", checkKind: "lockfile", line: fmt.Sprintf(
		"This turn left %s, a lockfile from %s, but this repo uses %s. Delete %s and install with `%s` instead.",
		namedFiles(found), wrong, facts.Manager, pick(len(found), "it", "them"), installCommand[facts.Manager])}, true
}

func readSetupRecipes(file string) (setupRecipes, bool) {
	var r setupRecipes
	info, err := os.Stat(file)
	if err != nil || !info.Mode().IsRegular() || info.Size() > recipesBytes {
		return r, false
	}
	data, err := os.ReadFile(file)
	if err != nil || json.Unmarshal(data, &r) != nil || r.Version != 1 {
		return setupRecipes{}, false
	}
	return r, true
}
