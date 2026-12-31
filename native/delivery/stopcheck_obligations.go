package delivery

// CI obligations at Stop. An obligation saved from a workflow can list
// several commands from several jobs. Each command is judged on its own:
// it sends the agent back only for edits it would check, and only when
// nothing that checks those edits as well ran after the last of them.
//
// Relevance. A command that names paths (files, folders, globs) checks
// edits inside them, and source files whose direct tests it names. One
// that names no path checks the edits in the folder it runs in, or, at
// the root, every edit in the obligation's scope. A command of a known
// toolchain (`npm run build`, `cargo test`) checks only files of that
// toolchain: a Go edit doesn't need `npm run build`.
//
// Equivalence. After the edit, the same command counts; so does the same
// runner on a narrower or wider part of what it names. A test command that
// names no path is also met by any test run of its toolchain that covers
// the edited file; a build, compile or typecheck by another of the same
// toolchain; lint and format by the same tool.
//
// Where relevance can't be judged (a chained command, a variable, a path
// outside the checkout), the command stays quiet.

import (
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"os"
	"os/exec"
	"path"
	"path/filepath"
	"slices"
	"sort"
	"strings"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/graph"
	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/internal/contract"
	"github.com/mex-memory/mex/native/internal/scope"
	"github.com/mex-memory/mex/native/internal/shellparse"
)

// obligationFindings: CI path obligations ("after changes in X, run Y")
// whose commands check an edit of this turn and did not run, or anything
// that settles them, after the last such edit.
func obligationFindings(snap *entries.Snapshot, turn stopTurn, state *bumpState, broadLearned func(*entries.Entry) bool,
	supported func(*entries.Item, string) bool, tests *editTests, checkout string) ([]stopFinding, string) {
	var out []stopFinding
	var unavailable string
	for i := range snap.Items {
		it := &snap.Items[i]
		e := it.Entry
		if e == nil || e.Unsupported() || !stopObligation(e) || it.NeedsHintGate || state.Stopped[e.ID] {
			continue
		}
		commands := obligationCommands(e)
		if len(commands) == 0 {
			continue
		}
		var edited []string
		for rel := range turn.proofEdits {
			if inScope(it, rel) {
				edited = append(edited, rel)
			}
		}
		if len(edited) == 0 {
			continue
		}
		sort.Strings(edited)
		var missing, files, failed []string
		var skipped, skippedFile string
		for _, run := range commands {
			c := parseObligationCommand(run, checkout)
			if c.opaque {
				continue
			}
			var lastMissing int64
			for _, rel := range edited {
				if !c.relevant(rel, tests) {
					continue
				}
				id := turn.proofEdits[rel]
				match := func(segment string) bool {
					return c.settledBy(segment, rel, tests) || throughWrapper(segment, func(inner string) bool { return c.settledBy(inner, rel, tests) })
				}
				if turn.commandOutput(id, match) || turn.ranAfter(id, match) {
					continue
				}
				if !contains(missing, run) {
					if manager := turn.missingManager(run); manager != "" {
						skipped, skippedFile = manager, rel
						break
					}
					missing = append(missing, run)
				}
				if !contains(files, rel) {
					files = append(files, rel)
				}
				lastMissing = max(lastMissing, id)
			}
			if e.Source.Type == "ci" && lastMissing > 0 && turn.unsuccessfulAfter(lastMissing, run) {
				failed = append(failed, run)
			}
		}
		if skipped != "" && !broadLearned(e) && supported(it, skippedFile) {
			unavailable = skipped
		}
		if len(missing) == 0 {
			continue
		}
		sort.Strings(files)
		if broadLearned(e) || !supported(it, files[0]) {
			continue
		}
		out = append(out, stopFinding{rule: e.ID, files: files, title: e.OneLine, checkKind: "command", proof: missing, line: obligationLine(e, files, missing, failed, turn.editorOf(files))})
		if len(out) == stopMaxObligations {
			break
		}
	}
	sort.Slice(out, func(i, j int) bool { return out[i].rule < out[j].rule })
	return out, unavailable
}

// Only describe an unsuccessful attempt when a standalone command with the
// same arguments failed after the relevant edits. A failed chain, a narrower
// run, or an uncertain exit tells us nothing about this particular check.
// This changes the reminder only. It never settles the obligation.
func (t stopTurn) unsuccessfulAfter(after int64, run string) bool {
	index, ok := t.editIndex[after]
	if !ok {
		return false
	}
	for _, row := range t.rows[index+1:] {
		if row.Kind != "command" || row.TS == t.rows[index].TS {
			continue
		}
		c := t.command(row)
		if len(c.parts) == 1 && c.status[0].Ran && !c.status[0].CouldPass &&
			strings.TrimSpace(shellparse.WithoutRedirects(c.parts[0].Text)) == run {
			return true
		}
	}
	return false
}

// A missing runner is not a passing check. Avoid a pointless retry only for a
// standalone package command attempted this turn. An installed manager may
// itself return 127 for a missing dependency, so require both signals. Never
// look up a path supplied by the repository or execute the command.
func (t stopTurn) missingManager(run string) string {
	words := shellparse.Words(run)
	if len(words) < 2 || !scriptManagers[words[0]] || os.Getenv("PATH") == "" {
		return ""
	}
	for i := len(t.rows) - 1; i >= 0; i-- {
		row := t.rows[i]
		if row.Kind != "command" || strings.TrimSpace(row.Text) != run {
			continue
		}
		c := t.command(row)
		if !c.exit127 || len(c.parts) != 1 || row.RunnerPart != 0 || row.RunnerParts != "" {
			return ""
		}
		if _, err := exec.LookPath(words[0]); errors.Is(err, exec.ErrNotFound) {
			return words[0]
		}
		break
	}
	return ""
}

// obligationCommands are the commands an obligation's command checks name.
func obligationCommands(e *entries.Entry) []string {
	var out []string
	for _, c := range e.Checks {
		if c.Kind != "command" {
			continue
		}
		if run, ok := c.Target["run"].(string); ok && strings.TrimSpace(run) != "" && !contains(out, strings.TrimSpace(run)) {
			out = append(out, strings.TrimSpace(run))
		}
	}
	return out
}

// stopObligation is a procedure mined from CI or from a finish line in a
// root instruction file. Both name a command the agent was told to run.
func stopObligation(e *entries.Entry) bool {
	return e.Kind == "procedure" && (e.Source.Type == "ci" || e.Source.Type == "rule-file")
}

// Missing proof can mean a failed, interrupted or narrower run. Keep the
// obligation without telling the agent it never tried the command.
func obligationLine(e *entries.Entry, edited, commands, failed []string, by editor) string {
	var run, attempted []string
	for _, c := range commands {
		if contains(failed, c) {
			attempted = append(attempted, "`"+c+"`")
		} else {
			run = append(run, "`"+c+"`")
		}
	}
	if e.Source.Type == "rule-file" {
		file := e.Source.Ref
		if file == "" {
			file = "the repo instructions"
		}
		return fmt.Sprintf("%s %s. `%s` says to run %s before you finish. %s unverified since %s. (%s)",
			by.edited("edited"), namedFiles(edited), file, joinOr(run, "and"), pick(len(run), "It remains", "They remain"), by.lastEdit(), e.ID)
	}
	where := ""
	if e.Source.Ref != "" {
		where = " from `" + e.Source.Ref + "`"
	}
	next := ""
	if len(run) > 0 {
		next = " Run " + joinOr(run, "and") + "."
	}
	if len(attempted) > 0 {
		next += " " + joinOr(attempted, "and") + " did not succeed. Fix the cause and rerun, or report the blocker if it persists."
	}
	return fmt.Sprintf("%s %s. %s%s %s unverified since %s.%s (%s)",
		by.edited("edited"), namedFiles(edited), pick(len(commands), "The local CI check", "The local CI checks"), where, pick(len(commands), "remains", "remain"), by.lastEdit(), next, e.ID)
}

// ── One command ──

// checkCommand is one command, read for what it checks.
type checkCommand struct {
	run string
	// bare is the command without its `cd <folder> &&` prefix.
	bare string
	// dir is the checkout-relative folder it runs in; "" is the root.
	dir    string
	runner string
	kind   string // "test", "build", "lint" or ""
	// tools are the toolchains whose files it checks; none means any.
	tools []string
	// paths are checkout-relative globs the command names.
	paths []string
	// dirPaths marks the paths that are folders (`./...`, `.`), which check
	// only files of the command's toolchain.
	dirPaths []bool
	opaque   bool
	// checkout is where package scripts are read from.
	checkout string
}

// Earlier miners stripped unresolved CI expressions, sometimes leaving a
// selector with no value. Do not enforce that command from an old snapshot.
func missingRunnerSelector(words []string) bool {
	if len(words) >= 3 && pythonTool(baseName(words[0])) && words[1] == "-m" {
		words = words[2:]
	}
	var selectors []string
	switch baseName(words[0]) {
	case "tox":
		selectors = []string{"-e", "--env", "--envlist"}
	case "nox":
		selectors = []string{"-s", "--session", "--sessions", "-k"}
	case "pytest", "py.test":
		selectors = []string{"-k", "-m"}
	default:
		return false
	}
	for i := 1; i < len(words) && words[i] != "--"; i++ {
		flag, operand, assigned := strings.Cut(words[i], "=")
		if !slices.Contains(selectors, flag) {
			continue
		}
		if !assigned && i+1 < len(words) {
			i++
			operand = words[i]
		}
		if strings.TrimSpace(operand) == "" || strings.HasPrefix(operand, "-") {
			return true
		}
	}
	return false
}

// parseObligationCommand reads a saved command. Only a single command,
// optionally after `cd <folder> &&`, can be judged.
func parseObligationCommand(run, checkout string) checkCommand {
	c := checkCommand{run: run, bare: run, checkout: checkout}
	parts := shellparse.OrderedParts(run)
	switch {
	case len(parts) == 2 && parts[1].Before == "&&":
		words := shellparse.Words(parts[0].Text)
		if len(words) != 2 || words[0] != "cd" {
			c.opaque = true
			return c
		}
		dir, ok := checkoutFolder("", words[1])
		if !ok {
			c.opaque = true
			return c
		}
		c.dir, c.bare = dir, parts[1].Text
	case len(parts) != 1:
		c.opaque = true
		return c
	}
	if strings.ContainsAny(c.bare, "$`<>|") {
		c.opaque = true
		return c
	}
	if words := commandWords(c.bare); len(words) > 1 && shellWrapper(words) {
		c.opaque = true
		return c
	}
	shape := readCommand(c.bare, c.dir, checkout, true)
	if shape.opaque {
		c.opaque = true
		return c
	}
	c.runner, c.kind, c.tools, c.paths, c.dirPaths = shape.runner, shape.kind, shape.tools, shape.paths, shape.dirPaths
	if shape.dir != "" {
		c.dir = shape.dir
	}
	return c
}

// relevant reports whether the command checks an edit to rel.
func (c checkCommand) relevant(rel string, tests *editTests) bool {
	if c.buildSkipsTests() && graph.TestPath(rel) {
		return false
	}
	if c.kind == "build" && plainScript(rel) {
		return false
	}
	if len(c.paths) > 0 {
		for i, p := range c.paths {
			if scope.MatchesScope(p, rel) && (!c.dirPaths[i] || c.toolFile(rel)) {
				return true
			}
		}
		if c.kind != "test" || graph.TestPath(rel) || tests == nil {
			return false
		}
		for _, t := range tests.of(rel) {
			for _, p := range c.paths {
				if scope.MatchesScope(p, t) {
					return true
				}
			}
		}
		return false
	}
	if c.dir != "" && !strings.HasPrefix(rel, c.dir+"/") {
		return false
	}
	return c.toolFile(rel)
}

// buildSkipsTests: a build or bundle leaves test files out (tsup, vite, `go
// build`, `cargo build`), so a test edit isn't what it checks. A typecheck
// and go vet do read tests.
func (c checkCommand) buildSkipsTests() bool {
	if c.kind != "build" {
		return false
	}
	switch c.runner {
	case "go build", "go install", "cargo build", "cargo check", "tsup", "vite", "webpack", "rollup", "esbuild":
		return true
	}
	script, ok := strings.CutPrefix(c.runner, "script:")
	return ok && (strings.HasPrefix(script, "build") || strings.HasPrefix(script, "compile"))
}

// plainScript is JavaScript run as it is (scripts/release/cli.mjs): no build
// or typecheck of the package compiles it, so neither is what checks it.
// Whether a bundle pulls a .js file in can't be told from the command.
func plainScript(rel string) bool {
	switch path.Ext(rel) {
	case ".js", ".mjs", ".cjs":
		return true
	}
	return false
}

// toolFile: a command of a known toolchain checks only that toolchain's
// files. A command whose toolchain is unknown checks every file.
func (c checkCommand) toolFile(rel string) bool {
	return len(c.tools) == 0 || slices.Contains(c.tools, fileTool(rel))
}

// settledBy reports whether one shell segment run after the edit to rel
// does what this command would have done for it.
func (c checkCommand) settledBy(segment, rel string, tests *editTests) bool {
	if sameCommand(segment, c.bare) || sameCommand(segment, c.run) {
		// A bare Vitest command matches extra arguments, including "list".
		return c.runner != "vitest" || !vitestList(unwrapRunners(commandWords(segment)))
	}
	s := readCommand(segment, "", c.checkout, false)
	if s.opaque || s.runner == "" {
		return false
	}
	if s.runner == c.runner && c.overlaps(s, rel) {
		return true
	}
	// Without a known toolchain, a run of the same kind counts.
	if !c.folderOnly() || len(c.tools) > 0 && !slices.ContainsFunc(s.tools, func(t string) bool { return slices.Contains(c.tools, t) }) {
		return false
	}
	switch c.kind {
	case "test":
		if s.kind != "test" {
			return false
		}
		// A command scoped to folders: a run on another of them is not this edit's.
		if (c.dir != "" || len(c.paths) > 0) && !c.overlaps(s, rel) {
			return false
		}
		if commandCoversTests(segment, nil) {
			return true
		}
		if graph.TestPath(rel) {
			return namesAny(segment, []string{rel})
		}
		var known []string
		if tests != nil {
			known = tests.of(rel)
		}
		// Without a known direct test, any test run of the toolchain is the
		// best evidence there is.
		return len(known) == 0 || namesAny(segment, known)
	case "build":
		// Go and Rust compile what they test.
		compiled := slices.Contains(s.tools, "go") || slices.Contains(s.tools, "rust")
		return (s.kind == "build" || s.kind == "test" && compiled) && c.overlaps(s, rel)
	case "lint":
		return s.kind == "lint" && (s.runner == c.runner || strings.HasPrefix(s.runner, "script:") || strings.HasPrefix(c.runner, "script:")) && c.overlaps(s, rel)
	}
	return false
}

// folderOnly: the command names no path, or only folders (`./...`).
func (c checkCommand) folderOnly() bool {
	return !slices.Contains(c.dirPaths, false)
}

// overlaps: a run on a part of what the command names, or on more of it.
// The run's paths may be from the root, from the command's folder, or from
// a folder the shell moved to; the journal keeps no shell folder, so any of
// them counts. A part of a folder counts only when it holds the edit: `go
// test ./delivery` doesn't test an edit in `record`. A part of a file list
// or glob counts as it is: one file of the glob.
func (c checkCommand) overlaps(s commandShape, rel string) bool {
	if len(s.paths) == 0 {
		return true
	}
	scopes, folders := c.paths, c.dirPaths
	if len(scopes) == 0 {
		scopes, folders = []string{"**"}, []bool{true}
		if c.dir != "" {
			scopes = []string{c.dir + "/**"}
		}
	}
	for _, sp := range s.paths {
		candidates := []string{sp, joinFolder(c.dir, sp)}
		for i, cp := range scopes {
			if !folders[i] && strings.HasSuffix(cp, "/"+sp) {
				return true
			}
			for _, candidate := range candidates {
				if !globsOverlap(cp, candidate) {
					continue
				}
				if !folders[i] || scope.MatchesScope(candidate, rel) || candidate == rel {
					return true
				}
			}
		}
	}
	return false
}

func joinFolder(dir, p string) string {
	if dir == "" || p == "**" {
		if p == "**" && dir != "" {
			return dir + "/**"
		}
		return p
	}
	return dir + "/" + p
}

// globsOverlap: one names a file the other matches, one is a folder holding
// the other, or both are the same glob.
func globsOverlap(a, b string) bool {
	if a == b || scope.MatchesScope(a, b) || scope.MatchesScope(b, a) {
		return true
	}
	pa, pb := literalPrefix(a), literalPrefix(b)
	return strings.HasSuffix(a, "/**") && strings.HasPrefix(pb+"/", strings.TrimSuffix(a, "**")) ||
		strings.HasSuffix(b, "/**") && strings.HasPrefix(pa+"/", strings.TrimSuffix(b, "**"))
}

func literalPrefix(glob string) string {
	if i := strings.IndexAny(glob, "*?{["); i >= 0 {
		return strings.TrimSuffix(glob[:i], "/")
	}
	return glob
}

// ── Reading a command ──

type commandShape struct {
	runner, kind, tool string
	tools              []string
	paths              []string
	dirPaths           []bool
	// dir is a package folder the command names (`npm run -w packages/api`).
	dir    string
	opaque bool
}

// readCommand names a command's runner, kind, toolchain and the paths it
// names, relative to the checkout. dir is the folder it runs in.
func readCommand(segment, dir, checkout string, strict bool) commandShape {
	words := unwrapRunners(commandWords(segment))
	if len(words) == 0 || isEcho(words[0]) {
		return commandShape{}
	}
	if strict && missingRunnerSelector(words) {
		return commandShape{opaque: true}
	}
	var s commandShape
	b := baseName(words[0])
	args := words[1:]
	if _, script := scriptOf(words); script != "" {
		s.runner = "script:" + script
		s.kind = scriptKind(script)
		pkgDir := dir
		var cover *scriptCover
		if checkout != "" {
			cover = newScriptCover(checkout)
		}
		if pkg := scriptPackage(words); pkg != "" {
			// A workspace named by folder or by package name.
			folder, ok := checkoutFolder(dir, pkg)
			if cover != nil {
				folder, ok = cover.resolvePackage(pkg, pathLikeValue(pkg))
			}
			if !ok {
				return commandShape{opaque: true}
			}
			s.dir, pkgDir = folder, folder
		}
		if cover != nil {
			s.tools = scriptTools(cover, pkgDir, script, 0)
		}
		// `npm test -- src/a.test.ts` names files after the script.
		args = afterScript(words, script)
	} else {
		switch b {
		case "go":
			if len(args) > 2 && args[0] == "-C" {
				// `go -C native test ./...` names packages from native.
				folder, ok := checkoutFolder(dir, args[1])
				if !ok {
					return commandShape{opaque: true}
				}
				dir, args = folder, args[2:]
			}
			sub := firstPlain(args)
			s.tool, s.runner = "go", "go "+sub
			switch sub {
			case "test":
				s.kind = "test"
			case "build", "vet", "install":
				s.kind = "build"
			}
			args = dropWord(args, sub)
		case "gofmt", "goimports", "golangci-lint", "staticcheck":
			s.tool, s.runner, s.kind = "go", b, "lint"
		case "cargo":
			sub := cargoSub(words)
			s.tool, s.runner = "rust", "cargo "+sub
			switch sub {
			case "test", "nextest":
				s.kind = "test"
			case "build", "check":
				s.kind = "build"
			case "clippy", "fmt":
				s.kind = "lint"
			}
			args = dropWord(args, sub)
		case "rustfmt":
			s.tool, s.runner, s.kind = "rust", "cargo fmt", "lint"
		case "tsc", "vue-tsc":
			s.tool, s.runner, s.kind = "node", "tsc", "build"
		case "tsup", "vite", "webpack", "rollup", "esbuild":
			s.tool, s.runner, s.kind = "node", b, "build"
			if b == "vite" && firstPlain(args) != "build" {
				s.kind = ""
			}
		case "eslint", "prettier", "biome", "oxlint", "stylelint":
			s.tool, s.runner, s.kind = "node", b, "lint"
		case "vitest", "jest", "mocha", "ava", "tap", "uvu":
			s.tool, s.runner, s.kind = "node", b, "test"
			if vitestList(words) {
				s.runner, s.kind = "vitest list", ""
				break
			}
			if sub := firstPlain(args); sub == "run" || sub == "watch" || sub == "related" {
				args = dropWord(args, sub)
			}
		case "playwright":
			s.tool, s.runner = "node", "playwright"
			if firstPlain(args) == "test" {
				s.kind = "test"
				args = dropWord(args, "test")
			}
		case "node", "nodejs":
			s.tool = "node"
			if nodeTestMode(words) {
				s.runner, s.kind = "node --test", "test"
			} else if file := scriptFile(words); file != "" {
				s.runner = "node " + file
				args = []string{file}
			} else {
				s.runner = "node"
			}
		case "pytest", "py.test":
			s.tool, s.runner, s.kind = "python", "pytest", "test"
		case "ruff", "black", "flake8", "isort", "mypy", "pylint":
			s.tool, s.runner, s.kind = "python", b, "lint"
		default:
			switch {
			case pythonTool(b) && pythonModule(words):
				s.tool, s.runner, s.kind = "python", "pytest", "test"
			case b == "make" || b == "gmake" || b == "just" || b == "task":
				target := firstPlain(args)
				s.runner = b + ":" + target
				s.kind = scriptKind(target)
				args = nil
			case directTestRunner(words):
				s.runner, s.kind = b, "test"
			default:
				s.runner = b
			}
		}
	}
	for i := 0; i < len(args); i++ {
		w := args[i]
		if w == "--" {
			continue
		}
		if strings.HasPrefix(w, "-") {
			if !strings.Contains(w, "=") && valueFlag[w] {
				i++
			}
			continue
		}
		p, folder, ok := commandPath(dir, w)
		if !ok {
			if strict && (strings.ContainsAny(w, "$%`") || filepath.IsAbs(w) || strings.HasPrefix(w, "..")) {
				// A saved command with a path outside the checkout or one only
				// the shell knows can't be judged. In a run the agent made,
				// such a word (a log file, a variable) names nothing to check.
				return commandShape{opaque: true}
			}
			continue
		}
		s.paths = append(s.paths, p)
		s.dirPaths = append(s.dirPaths, folder)
	}
	if s.tool != "" && s.tools == nil {
		s.tools = []string{s.tool}
	}
	return s
}

// scriptTools reads a package script's body for the toolchains it runs:
// `vitest run && tsc` is node. A script calling another is followed a few
// levels. nil when the body can't be read or runs something MEX can't place.
func scriptTools(cover *scriptCover, dir, script string, depth int) []string {
	if depth > 3 {
		return nil
	}
	data, err := os.ReadFile(filepath.Join(cover.checkout, filepath.FromSlash(dir), "package.json"))
	if err != nil || len(data) > 1<<20 {
		return nil
	}
	var manifest struct {
		Scripts map[string]string `json:"scripts"`
	}
	if json.Unmarshal(data, &manifest) != nil {
		return nil
	}
	body, ok := manifest.Scripts[script]
	if !ok || strings.TrimSpace(body) == "" {
		return nil
	}
	var tools []string
	for _, segment := range shellparse.Segments(body) {
		words := unwrapRunners(commandWords(segment))
		if len(words) == 0 || isEcho(words[0]) || plainShellStep[baseName(words[0])] {
			continue
		}
		var found []string
		if _, inner := scriptOf(words); inner != "" {
			pkgDir := dir
			if pkg := scriptPackage(words); pkg != "" {
				// A workspace named by folder or by package name.
				var ok bool
				if pkgDir, ok = cover.resolvePackage(pkg, pathLikeValue(pkg)); !ok {
					return nil
				}
			}
			found = scriptTools(cover, pkgDir, inner, depth+1)
		} else {
			found = readCommand(segment, dir, "", true).tools
		}
		if len(found) == 0 {
			return nil
		}
		for _, t := range found {
			if !slices.Contains(tools, t) {
				tools = append(tools, t)
			}
		}
	}
	return tools
}

// plainShellStep commands move files around a check; they check nothing.
var plainShellStep = map[string]bool{"rm": true, "rimraf": true, "mkdir": true, "cp": true, "mv": true, "cd": true,
	"true": true, "cross-env": true, "shx": true, "del": true, "touch": true}

// shellWrapper runs a command string MEX would have to parse again.
func shellWrapper(words []string) bool {
	switch baseName(words[0]) {
	case "bash", "sh", "zsh", "dash", "pwsh", "powershell", "cmd", "env", "xargs", "eval", "exec":
		return true
	}
	return false
}

// valueFlag: flags whose next word is a value, not a path the command checks.
var valueFlag = map[string]bool{
	"-o": true, "--output": true, "-c": true, "--config": true, "--reporter": true, "--project": true, "--root": true,
	"-p": true, "-run": true, "-t": true, "-k": true, "--filter": true, "-F": true, "-C": true, "--dir": true, "--prefix": true,
	"--cwd": true, "--manifest-path": true, "-tags": true, "-w": true, "--workspace": true, "--shard": true, "-m": true,
	"--package": true, "--test-name-pattern": true, "--testNamePattern": true, "-g": true, "--grep": true, "--outDir": true,
	"--exclude": true, "-count": true, "-timeout": true, "-coverprofile": true, "--target": true, "--features": true,
}

// commandPath reads one argument as a checkout-relative glob. A word with
// no slash, glob or file extension is not a path (a test name, a target).
func commandPath(dir, w string) (glob string, folder, ok bool) {
	w = strings.ReplaceAll(w, "\\", "/")
	switch {
	case w == "." || w == "./" || w == "./..." || w == "...":
		if dir == "" {
			return "**", true, true
		}
		return dir + "/**", true, true
	case strings.HasSuffix(w, "/..."):
		folder, ok := checkoutFolder(dir, strings.TrimSuffix(w, "/..."))
		if !ok {
			return "", false, false
		}
		return folder + "/**", true, true
	}
	if !strings.ContainsAny(w, "/*") && path.Ext(w) == "" {
		return "", false, false
	}
	if strings.ContainsAny(w, "$%`") || path.IsAbs(w) || filepath.IsAbs(w) {
		return "", false, false
	}
	clean := path.Clean(path.Join(dir, w))
	if clean == ".." || strings.HasPrefix(clean, "../") {
		return "", false, false
	}
	if clean == "." {
		return "**", true, true
	}
	if !strings.ContainsAny(clean, "*?{[") && path.Ext(clean) == "" {
		// A folder: `go test ./record`, `vitest run src/knowledge`.
		return clean + "/**", true, true
	}
	return clean, false, true
}

// checkoutFolder resolves a folder word against dir, inside the checkout.
func checkoutFolder(dir, w string) (string, bool) {
	w = strings.ReplaceAll(w, "\\", "/")
	if w == "" || strings.ContainsAny(w, "$%`*?{[") || path.IsAbs(w) || filepath.IsAbs(w) {
		return "", false
	}
	clean := path.Clean(path.Join(dir, w))
	if clean == ".." || strings.HasPrefix(clean, "../") {
		return "", false
	}
	if clean == "." {
		return "", true
	}
	return clean, true
}

func dropWord(words []string, w string) []string {
	if w == "" {
		return words
	}
	for i, x := range words {
		if x == w {
			return append(append([]string{}, words[:i]...), words[i+1:]...)
		}
	}
	return words
}

// scriptKind reads a package script or make target's name.
func scriptKind(name string) string {
	n := strings.ToLower(name)
	switch {
	case strings.Contains(n, "test") || n == "spec" || n == "e2e":
		return "test"
	case strings.HasPrefix(n, "build") || strings.HasPrefix(n, "compile") || n == "typecheck" || n == "tsc" ||
		strings.HasPrefix(n, "type-check") || strings.HasPrefix(n, "typecheck:") || n == "check-types" || n == "types":
		return "build"
	case strings.HasPrefix(n, "lint") || strings.HasPrefix(n, "format") || strings.HasPrefix(n, "fmt") || n == "prettier" || n == "eslint":
		return "lint"
	}
	return ""
}

// scriptPackage is the workspace folder a script runs in, from -w and the like.
func scriptPackage(words []string) string {
	for i := 1; i+1 < len(words); i++ {
		switch words[i] {
		case "-w", "--workspace", "--filter", "-F", "-C", "--dir", "--prefix", "--cwd":
			return words[i+1]
		}
		if v, ok := strings.CutPrefix(words[i], "--workspace="); ok {
			return v
		}
	}
	return ""
}

// afterScript lists the words after the script's name.
func afterScript(words []string, script string) []string {
	for i, w := range words {
		if i > 0 && w == script {
			return words[i+1:]
		}
	}
	return nil
}

// fileTool names the toolchain that checks a file, or "".
func fileTool(rel string) string {
	base := path.Base(rel)
	switch base {
	case "package.json", "package-lock.json", "npm-shrinkwrap.json", "pnpm-lock.yaml", "yarn.lock", "bun.lockb":
		return "node"
	case "go.mod", "go.sum", "go.work":
		return "go"
	case "Cargo.toml", "Cargo.lock", "rust-toolchain.toml", "rust-toolchain":
		return "rust"
	case "pyproject.toml", "setup.py", "setup.cfg", "requirements.txt":
		return "python"
	}
	if strings.HasPrefix(base, "tsconfig") && strings.HasSuffix(base, ".json") {
		return "node"
	}
	switch path.Ext(rel) {
	case ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", ".vue", ".svelte", ".css", ".scss", ".astro":
		return "node"
	case ".go":
		return "go"
	case ".rs":
		return "rust"
	case ".py", ".pyi":
		return "python"
	}
	return ""
}

// ── Direct tests of edited files ──

// editTests finds an edited source file's direct tests once per stop: the
// code map's calling tests, else the filename convention. It opens the code
// map only when a command's relevance or settlement needs it.
type editTests struct {
	ev      contract.Event
	env     Environment
	turn    stopTurn
	byFile  map[string][]string
	loaded  bool
	allowed bool
}

func newEditTests(ev contract.Event, env Environment, turn stopTurn) *editTests {
	return &editTests{ev: ev, env: env, turn: turn, allowed: ev.Agent == "claude-code" || ev.Agent == "codex"}
}

func (t *editTests) of(rel string) []string {
	if t == nil {
		return nil
	}
	if !t.loaded {
		t.load()
	}
	return t.byFile[rel]
}

func (t *editTests) load() {
	t.loaded = true
	t.byFile = map[string][]string{}
	var sources []string
	changed := ChangedLines{}
	for rel := range t.turn.proofEdits {
		if graph.TestPath(rel) {
			continue
		}
		sources = append(sources, rel)
		if spans := t.turn.changed[rel]; len(spans) > 0 && spans[len(spans)-1].To != math.MaxInt32 {
			changed[rel] = spans
		}
	}
	if len(sources) == 0 || len(sources) > maxChangedFiles {
		return
	}
	sort.Strings(sources)
	if len(changed) > 0 {
		var view graph.View
		var ix *index.Reader
		var done func()
		view, ix, done = graphViewIndex(t.ev, t.env)
		if done != nil {
			symbols := map[string][]graph.Symbol{}
			for _, def := range changedDefinitions(view, ix, changed, true) {
				symbols[def.Path] = append(symbols[def.Path], def)
			}
			for rel, defs := range symbols {
				if files, _ := directTests(view, defs); len(files) > 0 {
					t.byFile[rel] = files
				}
			}
			done()
		}
	}
	if !t.allowed {
		return
	}
	root, err := os.OpenRoot(t.ev.Checkout)
	if err != nil {
		return
	}
	defer root.Close()
	for _, rel := range sources {
		if len(t.byFile[rel]) > 0 || path.Ext(rel) != ".rs" && len(conventionPaths(rel)) == 0 {
			continue
		}
		if found := conventionTests(root, rel, t.turn.changed[rel]); len(found) > 0 {
			t.byFile[rel] = slices.Clone(found)
		}
	}
}
