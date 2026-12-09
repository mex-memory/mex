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
			if !inScope(it, rel) || turn.rows[turn.editIndex[id]].ShellPart == -1 || regenerated(ev, rel, id, turn) {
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

// regenerated: a command ran after the file's last hand edit, and the file
// is now newer than that edit or gone. The edit row is written after the
// edit, so a file newer than it was written again later.
func regenerated(ev contract.Event, rel string, editID int64, turn stopTurn) bool {
	if !turn.commandAfter(editID) {
		return false
	}
	info, err := os.Stat(filepath.Join(ev.Checkout, filepath.FromSlash(rel)))
	if os.IsNotExist(err) {
		return true
	}
	at, ok := turn.lastEditAt[rel]
	if ev.Agent != "claude-code" && ev.Agent != "codex" {
		return err == nil && ok && info.ModTime().After(at)
	}
	editIdx := turn.editIndex[editID]
	edit := turn.rows[editIdx]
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
		// The edit row is stamped when the command returns, so a generator
		// later in that same command cannot leave a newer mtime. A generator
		// in a later command still has to show a newer file.
		if writePart > 0 && cmd.covers(writePart, false, generatorCommand) {
			return true
		}
		if err == nil && ok && info.ModTime().After(at) && cmd.covers(writePart, false, generatorCommand) {
			return true
		}
	}
	return false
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
func lockfileFinding(ev contract.Event, env Environment, turn stopTurn) (stopFinding, bool) {
	if !turn.commands || turn.since.IsZero() || env.Home == "" {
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
	if ev.Agent == "claude-code" || ev.Agent == "codex" {
		for _, row := range turn.rows {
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
			if (ev.Agent == "claude-code" || ev.Agent == "codex") && !installers[manager] && !agentWroteLockfile(turn, rel) {
				continue
			}
			info, err := os.Stat(filepath.Join(ev.Checkout, filepath.FromSlash(rel)))
			if err != nil || !info.Mode().IsRegular() || !info.ModTime().After(turn.since) {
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

// agentWroteLockfile is a journal edit of rel that the agent named: a tool
// edit, a patch, or a shell write. A discovered write (ShellPart -1) is a
// file the turn's command did not name, often one the person saved themselves.
func agentWroteLockfile(turn stopTurn, rel string) bool {
	want := cleanRel(rel)
	for _, row := range turn.rows {
		if row.Kind == "edit" && cleanRel(row.Text) == want && row.ShellPart != -1 {
			return true
		}
	}
	return false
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
