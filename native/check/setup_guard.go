package check

import (
	"errors"
	"fmt"
	"io/fs"
	"path"
	"regexp"
	"strings"

	"github.com/mex-memory/mex/native/delivery/entries"
	"github.com/mex-memory/mex/native/index"
	pathscope "github.com/mex-memory/mex/native/internal/scope"
)

// Earlier Setup builds saved some claims that were wrong when written. Their
// hashes still match, so no drift check can find them. These guards compare
// the claim with the typed evidence it was saved with, only for entries Setup
// generated. A person's entry, or one a person edited, is never matched.

// SetupGuarded reports a generated claim its own evidence contradicts. No
// crossing, stored verdict or model confirmation can restore it.
func (r Result) SetupGuarded() bool { return r.setup }

// The stage consults this result for the verdict key, the judge and the
// check itself. Only share it within that one immutable batch.
type setupFinding struct {
	index  int
	reason string
}

// setupProblem returns the check that carries a bad generated claim, and why
// in plain words. Reasons have no backticks: session corrections quote them.
func (ev *Evaluator) setupProblem(e *Entry) (index int, reason string) {
	if ev.setupChecks != nil {
		if saved, ok := ev.setupChecks[e]; ok {
			return saved.index, saved.reason
		}
		defer func() { ev.setupChecks[e] = setupFinding{index, reason} }()
	}
	switch {
	case oldEnvTemplate(e) && !ev.confirmsEnvCopy(e.Source.Ref):
		for i, c := range e.Checks {
			if c.Kind == "source" && c.Role == Complete && str(c.Target, "file") == e.Source.Ref {
				return i, "the example lists variables but does not establish where to copy them"
			}
		}
	case e.Kind == "recipe" && e.Source.Type == "config" && setupOwned(e.Source, e.ID, "setup-recipe", "mx_setup"):
		return ev.recipeProblem(e)
	case e.Kind == "procedure" && e.Source.Type == "ci" && strings.HasPrefix(e.Source.Ref, ".github/workflows/") && setupOwned(e.Source, e.ID, "code-facts", "mx_fact"):
		return ev.workflowProblem(e)
	}
	if i, base := ownerScope(e.Kind, e.ID, e.OneLine, e.Source, e.Checks); base != "" && ev.ownerTarget(base) == "file" {
		return i, fmt.Sprintf("%s names files called %s, not a folder", e.Source.Ref, path.Base(base))
	}
	return 0, ""
}

// Sharing an entry strips its producer but keeps the producer's id.
func setupOwned(source entries.Source, id, producer, prefix string) bool {
	return source.Producer == producer || source.Producer == "" && strings.HasPrefix(id, prefix)
}

// ── Recipes ──

func (ev *Evaluator) recipeProblem(e *Entry) (int, string) {
	for i, c := range e.Checks {
		if c.Kind != "command" || c.Role != Complete {
			continue
		}
		file, at := str(c.Target, "file"), str(c.Target, "pointer")
		if str(c.Target, "run") == "mypy ." && ev.mypyNarrowed(file) {
			return i, "mypy is configured for narrower files than mypy . checks"
		}
		name, script := strings.CutPrefix(at, "/scripts/")
		if !script || path.Base(file) != "package.json" {
			continue
		}
		read := ev.files.read(file)
		if read.err != nil {
			continue
		}
		doc, err := parseConfig(file, read.data)
		if err != nil {
			continue
		}
		body := func(name string) string {
			value, _ := resolvePointer(doc, "/scripts/"+name)
			text, _ := value.(string)
			return strings.TrimSpace(text)
		}
		folder := path.Dir(file)
		if name == "test" && permitsEmptyTests().MatchString(body(name)) {
			return i, "the test script explicitly allows success without tests"
		}
		why := ev.idle(body(name), folder)
		if why == "" {
			continue
		}
		// The manager can run pre and post scripts around an idle one.
		hook := false
		for _, around := range []string{body("pre" + name), body("post" + name)} {
			hook = hook || around != "" && !onlyCleans(around) && ev.idle(around, folder) == ""
		}
		if !hook {
			return i, fmt.Sprintf("the %s script in %s %s", strings.ReplaceAll(strings.ReplaceAll(strings.ReplaceAll(name, "~1", "/"), "~0", "~"), "`", ""), file, why)
		}
	}
	return 0, ""
}

// Keep the lifecycle check in sync with onlyCleans in repo-start/recipes/node.ts.
// Removing old output does not make an idle build or test script useful.
var cleanupCommand = lazy(`^(?:(?:npx\s+)?(?:rimraf|del-cli)|(?:shx\s+)?rm)(?:\s+[\w@./*"'-]+)+$`)

func onlyCleans(body string) bool {
	if len(body) > 4096 {
		return false
	}
	for _, cmd := range strings.Split(body, "&&") {
		if !cleanupCommand().MatchString(strings.TrimSpace(cmd)) {
			return false
		}
	}
	return true
}

var (
	permitsEmptyTests = lazy(`^(?:vitest|jest)\s+(?:run\s+)?--passWithNoTests(?:=true)?$`)
	ifPresent         = lazy(`(?s)^if\s+(?:\[\[?\s+-([def])\s+(\S+)\s+\]\]?|test\s+-([def])\s+(\S+))\s*;\s*then\s+(.+?)\s*;\s*else\s+(.+?)\s*;?\s*fi\s*;?$`)
	andPresent        = lazy(`(?s)^(?:\[\[?\s+-([def])\s+(\S+)\s+\]\]?|test\s+-([def])\s+(\S+))\s*&&\s*(.+?)\s*\|\|\s*(.+)$`)
	// Without an else, a missing path still ends in success.
	ifOnly     = lazy(`(?s)^if\s+(?:\[\[?\s+-([def])\s+(\S+)\s+\]\]?|test\s+-([def])\s+(\S+))\s*;\s*then\s+(.+?)\s*;?\s*fi\s*;?$`)
	nested     = lazy(`(?:^|[;\s])(?:if|elif|else|fi)(?:[;\s]|$)`)
	cmdPresent = lazy(`(?is)^if\s+exist\s+(\S+)\s+\((.+?)\)\s*else\s+\(?(.+?)\)?$`)
)

// idle says why a script does no work in this checkout, or "" when it may. It
// only prints, or it skips because the path it tests for is absent. With the
// path present the other branch is a real command, so the script is kept.
func (ev *Evaluator) idle(script, folder string) string {
	const prints = "only prints a message"
	script = strings.TrimSpace(script)
	if printsOnly(script) {
		return prints
	}
	if at := ev.wrapperNeeds(script, folder); at != "" {
		return "does nothing until " + at + " is available"
	}
	test, target, work := "", "", ""
	if m := ifPresent().FindStringSubmatch(script); m != nil {
		// An elif, or a command between two ifs, may still run.
		if nested().MatchString(m[5]) || !printsOnly(m[6]) {
			return ""
		}
		test, target, work = m[1]+m[3], m[2]+m[4], m[5]
	} else if m = ifOnly().FindStringSubmatch(script); m != nil {
		// Nothing announces this skip, so accept it only for a source tree.
		if at, ok := literalPath(folder, m[2]+m[4]); !ok || !sourceTree(at) || nested().MatchString(m[5]) {
			return ""
		}
		test, target, work = m[1]+m[3], m[2]+m[4], m[5]
	} else if m = andPresent().FindStringSubmatch(script); m != nil {
		// Only what the && joins is skipped. A command after it still runs.
		if strings.ContainsAny(m[5], ";\n") || strings.Contains(m[5], " & ") || !printsOnly(m[6]) {
			return ""
		}
		test, target, work = m[1]+m[3], m[2]+m[4], m[5]
	} else if m = cmdPresent().FindStringSubmatch(script); m != nil {
		if !printsOnly(m[3]) {
			return ""
		}
		test, target, work = "e", m[1], m[2]
	} else {
		return ""
	}
	if printsOnly(work) {
		return prints
	}
	if at, ok := literalPath(folder, target); ok && ev.unavailable(test, at) {
		return "does nothing until " + at + " is available"
	}
	return ""
}

// literalPath resolves a path written in a script. A variable, a glob or a
// path out of the checkout proves nothing.
func literalPath(folder, target string) (string, bool) {
	if n := len(target); n > 1 && (target[0] == '"' || target[0] == '\'') && target[n-1] == target[0] {
		target = target[1 : n-1]
	}
	target = strings.ReplaceAll(target, `\`, "/")
	if target == "" || target[0] == '/' || strings.ContainsAny(target, "$%`*?[]{}~\"'") {
		return "", false
	}
	at := path.Join(folder, target)
	return at, safeRelative(at)
}

// unavailable is true only for a path proven not to be there, or not to be
// what the test asks for. An unreadable path proves nothing. A link is
// followed only inside the checkout, so a source tree that is there counts.
func (ev *Evaluator) unavailable(test, at string) bool {
	if ev.files.root == nil || !safeRelative(at) {
		return false
	}
	info, err := ev.files.root.Stat(at)
	if err != nil {
		return errors.Is(err, fs.ErrNotExist)
	}
	switch test {
	case "d":
		return !info.IsDir()
	case "f":
		return !info.Mode().IsRegular()
	}
	return info.Mode().IsRegular() && ev.linkText(at)
}

// printsOnly reads just enough shell to see that every command prints or
// exits. Substitutions, pipes, redirects to files and groups are real work or
// can't be told apart from it, so they answer false.
func printsOnly(script string) bool {
	var command strings.Builder
	commands, quote := 0, byte(0)
	end := func() bool {
		words := strings.Fields(command.String())
		command.Reset()
		if len(words) == 0 {
			return true
		}
		commands++
		switch words[0] {
		case "echo", "printf", "true", ":", "exit":
			return true
		}
		return false
	}
	for i := 0; i < len(script); i++ {
		c, next := script[i], byte(0)
		if i+1 < len(script) {
			next = script[i+1]
		}
		if quote != 0 {
			switch {
			case c == quote:
				quote = 0
			case quote == '"' && c == '\\':
				i++
			case quote == '"' && (c == '`' || c == '$' && next == '('):
				return false
			}
			continue
		}
		switch c {
		case '"', '\'':
			quote = c
			command.WriteByte('q')
		case '\\':
			i++
			command.WriteByte('q')
		case '`', '<', '(', ')':
			return false
		case '>':
			// Only a move between output streams, such as >&2.
			if next != '&' {
				return false
			}
			i++
		case ';', '\n':
			if !end() {
				return false
			}
		case '&', '|':
			if next != c || !end() {
				return false
			}
			i++
		default:
			command.WriteByte(c)
		}
	}
	return quote == 0 && end() && commands > 0
}

// mypyNarrowed reports that mypy's own configuration selects part of the
// checkout. A path on the command line replaces that selection. mypy reads
// only the first of mypy.ini, .mypy.ini, pyproject.toml and setup.cfg.
func (ev *Evaluator) mypyNarrowed(file string) bool {
	if file != "pyproject.toml" && file != "setup.cfg" {
		return false
	}
	for _, name := range []string{"mypy.ini", ".mypy.ini"} {
		if !errors.Is(ev.files.read(name).err, errMissing) {
			file = name
			break
		}
	}
	read := ev.files.read(file)
	if read.err != nil {
		return false
	}
	doc, err := parseConfig(file, read.data)
	if err != nil {
		return false
	}
	at := "/mypy/files"
	if file == "pyproject.toml" {
		at = "/tool/mypy/files"
	}
	value, _ := resolvePointer(doc, at)
	var targets []string
	switch v := value.(type) {
	case string:
		targets = strings.FieldsFunc(v, func(r rune) bool { return r == ',' || r == '\n' })
	case []any:
		for _, item := range v {
			text, ok := item.(string)
			if !ok {
				return false
			}
			targets = append(targets, text)
		}
	}
	narrow := false
	for _, target := range targets {
		target = strings.TrimSpace(target)
		if target == "" {
			continue
		}
		switch path.Clean(target) {
		case ".", "*", "**", "**/*", "**/*.py", "$MYPY_CONFIG_FILE_DIR":
			return false
		}
		narrow = true
	}
	return narrow
}

// ── CI steps ──

// rawCommand is a command that runs a script file of the repository. Nothing
// in such a command says what it does, unlike a known test runner.
type rawCommand struct{ file, folder, text string }

var (
	assignment = lazy(`^[A-Za-z_][A-Za-z0-9_]*=`)
	expression = lazy(`\$\{\{.*?\}\}`)
	scriptFile = lazy(`(?i)\.(?:[cm]?[jt]s|py|rb|sh|bash|ps1)$`)
)

func commandWords(line string) []string {
	words := strings.Fields(strings.TrimSuffix(strings.TrimSpace(expression().ReplaceAllString(line, "")), `\`))
	for len(words) > 0 && assignment().MatchString(words[0]) {
		words = words[1:]
	}
	return words
}

func parseRawCommand(command string) (rawCommand, bool) {
	folder := ""
	if rest, ok := strings.CutPrefix(command, "cd "); ok {
		if folder, command, ok = strings.Cut(rest, " && "); !ok {
			return rawCommand{}, false
		}
	}
	words := commandWords(command)
	if len(words) == 0 {
		return rawCommand{}, false
	}
	found := func(i int) (rawCommand, bool) {
		file, name := words[i], path.Base(words[i])
		// An installed tool, or a suite runner known by its name.
		if strings.Contains(file, "node_modules/") || name == "runtests.py" || name == "manage.py" && i+1 < len(words) && words[i+1] == "test" {
			return rawCommand{}, false
		}
		return rawCommand{file: file, folder: strings.TrimSpace(folder), text: strings.Join(words, " ")}, true
	}
	tool, shell := strings.TrimSuffix(path.Base(words[0]), ".exe"), false
	switch tool {
	case "bash", "sh", "zsh", "pwsh", "powershell":
		shell = true
	case "node", "nodejs", "tsx", "ts-node", "bun", "deno", "python", "python3", "ruby":
	default:
		if strings.Contains(words[0], "/") && scriptFile().MatchString(words[0]) {
			return found(0)
		}
		return rawCommand{}, false
	}
	for i := 1; i < len(words); i++ {
		word := words[i]
		switch {
		case word == "-c" || strings.EqualFold(word, "-command"):
			return rawCommand{}, false
		case !shell && (word == "-m" || word == "-e" || word == "-p" || word == "--eval" || word == "--print" || word == "--test"):
			return rawCommand{}, false
		case word == "-r" || word == "--require" || word == "--import" || word == "--loader" || word == "--experimental-loader" || word == "-C" || word == "--conditions":
			i++
		case strings.HasPrefix(word, "-") || word == "run" && (tool == "bun" || tool == "deno"):
		case scriptFile().MatchString(word) || strings.Contains(word, "/"):
			return found(i)
		case !shell:
			// `bun test`, `deno test` or a package script.
			return rawCommand{}, false
		}
	}
	return rawCommand{}, false
}

// workflowProblem finds a step saved as a local check that needs what only
// the CI run has: an event payload, credentials, or write permissions. Run on
// a laptop it fails at best, and at worst changes shared resources.
func (ev *Evaluator) workflowProblem(e *Entry) (int, string) {
	type candidate struct {
		check   int
		step    string // "" when the entry predates step pins
		command rawCommand
	}
	var candidates []candidate
	pinned, trigger := false, -1
	for i, c := range e.Checks {
		if str(c.Target, "file") != e.Source.Ref {
			continue
		}
		if trigger < 0 {
			trigger = i
		}
		step, run := strings.CutSuffix(str(c.Target, "pointer"), "/run")
		if c.Kind != "command" || !run || !strings.HasPrefix(step, "/jobs/") || !strings.Contains(step, "/steps/") {
			continue
		}
		pinned = true
		if command, ok := parseRawCommand(str(c.Target, "run")); ok {
			candidates = append(candidates, candidate{i, step, command})
		}
	}
	if !pinned && trigger >= 0 {
		spans := strings.Split(e.OneLine, "`")
		for i := 1; i+1 < len(spans); i += 2 {
			if command, ok := parseRawCommand(spans[i]); ok {
				candidates = append(candidates, candidate{trigger, "", command})
			}
		}
	}
	// Only now is the workflow worth parsing.
	if len(candidates) == 0 {
		return 0, ""
	}
	read := ev.files.read(e.Source.Ref)
	if read.err != nil {
		return 0, ""
	}
	doc, err := parseConfig(e.Source.Ref, read.data)
	if err != nil {
		return 0, ""
	}
	root, _ := doc.(map[string]any)
	jobs, _ := root["jobs"].(map[string]any)
	for _, c := range candidates {
		if c.step != "" {
			at, _, _ := strings.Cut(c.step, "/steps/")
			job, _ := resolvePointer(doc, at)
			step, _ := resolvePointer(doc, c.step)
			if why := ev.needsCI(root, job, step, c.command); why != "" {
				return c.check, c.command.file + " " + why
			}
			continue
		}
		for _, raw := range jobs {
			job, _ := raw.(map[string]any)
			steps, _ := job["steps"].([]any)
			for _, item := range steps {
				step, _ := item.(map[string]any)
				run, _ := step["run"].(string)
				for _, line := range strings.Split(run, "\n") {
					if strings.Join(commandWords(line), " ") != c.command.text {
						continue
					}
					if ev.needsCI(root, raw, item, c.command) != "" {
						// Jobs have no order here, so the reason can't name one.
						return c.check, c.command.file + " needs what only the CI run has"
					}
					break
				}
			}
		}
	}
	return 0, ""
}

var (
	// A draft filter skips work; it doesn't make the step depend on the event.
	draftFilter = lazy(`github\.event\.pull_request\.draft\b`)
	eventUse    = lazy(`\bgithub\.event(?:_name|_path)?\b|\bGITHUB_EVENT_(?:PATH|NAME)\b`)
	credential  = lazy(`\bsecrets\.|\bgithub\.token\b`)
	cloudLogin  = lazy(`^(?:aws-actions/configure-aws-credentials|google-github-actions/auth|azure/login)(?:@|$)`)
	runnerOnly  = lazy(`\bGITHUB_EVENT_PATH\b|\bACTIONS_ID_TOKEN_REQUEST_(?:URL|TOKEN)\b`)
)

func (ev *Evaluator) needsCI(root map[string]any, rawJob, rawStep any, command rawCommand) string {
	job, _ := rawJob.(map[string]any)
	step, _ := rawStep.(map[string]any)
	if job == nil || step == nil {
		return "" // the step's own check already reports it gone
	}
	if job["environment"] != nil {
		return "runs in a deployment environment"
	}
	// A job's permissions replace the workflow's, they don't add to them.
	permissions, own := job["permissions"]
	if !own {
		permissions = root["permissions"]
	}
	if grantsWrite(permissions) {
		return "runs with write permissions in CI"
	}
	for _, node := range []map[string]any{job, step} {
		condition, _ := node["if"].(string)
		if eventUse().MatchString(draftFilter().ReplaceAllString(condition, "")) {
			return "runs only for certain GitHub events"
		}
	}
	steps, _ := job["steps"].([]any)
	for _, item := range steps {
		other, _ := item.(map[string]any)
		if uses, _ := other["uses"].(string); cloudLogin().MatchString(strings.ToLower(uses)) {
			return "runs with cloud credentials in CI"
		}
	}
	texts := []string{}
	if run, ok := step["run"].(string); ok {
		texts = append(texts, run)
	}
	for _, node := range []map[string]any{root, job, step} {
		switch env := node["env"].(type) {
		case string:
			texts = append(texts, env)
		case map[string]any:
			for _, value := range env {
				if text, ok := value.(string); ok {
					texts = append(texts, text)
				}
			}
		}
	}
	for _, uses := range []struct {
		pattern *regexp.Regexp
		why     string
	}{{credential(), "uses CI credentials"}, {eventUse(), "reads the GitHub event"}} {
		for _, text := range texts {
			if uses.pattern.MatchString(text) {
				return uses.why
			}
		}
	}
	folder := command.folder
	if folder == "" {
		for _, at := range []any{step["working-directory"], mapAt(job, "defaults", "run")["working-directory"], mapAt(root, "defaults", "run")["working-directory"]} {
			if text, ok := at.(string); ok {
				folder = text
				break
			}
		}
	}
	if file := path.Join(folder, command.file); safeRelative(file) && runnerOnly().Match(ev.files.read(file).data) {
		return "reads values only a GitHub runner sets"
	}
	return ""
}

func mapAt(node map[string]any, keys ...string) map[string]any {
	for _, key := range keys {
		node, _ = node[key].(map[string]any)
	}
	return node
}

func grantsWrite(permissions any) bool {
	switch p := permissions.(type) {
	case string:
		return p == "write-all"
	case map[string]any:
		for _, level := range p {
			if level == "write" {
				return true
			}
		}
	}
	return false
}

// ── Owners ──

// ownerScope finds the folder scope older builds made from a CODEOWNERS
// pattern without a trailing slash, such as **/Dockerfile/** from
// **/Dockerfile. base is the pattern as written. It is right for a folder and
// wrong for a file. A pattern with a trailing slash is always a folder.
func ownerScope(kind, id, line string, source entries.Source, checks []Check) (int, string) {
	if kind != "fact" || source.Type != "mined" || !setupOwned(source, id, "code-facts", "mx_fact") ||
		source.Ref != ".github/CODEOWNERS" && source.Ref != "CODEOWNERS" && source.Ref != "docs/CODEOWNERS" {
		return 0, ""
	}
	for i, c := range checks {
		words := strings.Fields(str(c.Target, "pattern"))
		if c.Kind != "pattern" || c.Role != Complete || str(c.Target, "scope") != source.Ref || len(words) == 0 {
			continue
		}
		base := strings.TrimPrefix(words[0], "/")
		if base == "" || strings.HasSuffix(base, "/") || strings.ContainsAny(base, `[]{}\!`) || strings.ContainsAny(path.Base(base), "*?") {
			continue
		}
		if !strings.Contains(words[0], "/") {
			base = "**/" + base
		}
		// The saved sentence must make the folder claim.
		if strings.HasPrefix(line, "Changes under `"+base+"/**` ") {
			return i, base
		}
	}
	return 0, ""
}

// ownerTarget says whether the pattern names a "file" or a "folder" here, ""
// when nothing proves either. A folder wins: the scope is right for it.
func (ev *Evaluator) ownerTarget(base string) string {
	if found, ok := ev.owners[base]; ok {
		return found
	}
	found := ""
	if ev.files.root == nil {
		return found
	}
	if pathscope.Literal(base) {
		if safeRelative(base) {
			if info, err := ev.files.root.Stat(base); err == nil && info.IsDir() {
				found = "folder"
			} else if err == nil && info.Mode().IsRegular() {
				found = "file"
			}
		}
	} else if ev.index != nil && !ev.indexBehindHead() {
		// Each indexed path is also checked on disk.
		if ev.rootOwnerFolder(base) || ev.liveIndexedPath(base+"/**/*") {
			found = "folder"
		} else if ev.liveIndexedPath(base) {
			found = "file"
		}
	}
	if ev.owners == nil {
		ev.owners = map[string]string{}
	}
	ev.owners[base] = found
	return found
}

// A leading **/ also matches zero folders. Try that exact prefix first
// when a root folder exists. The unprefixed query otherwise scans the
// entire index for a single match. The directory alone is insufficient:
// require the same live, indexed child as the general search.
func (ev *Evaluator) rootOwnerFolder(base string) bool {
	folder, ok := strings.CutPrefix(base, "**/")
	if !ok || !pathscope.Literal(folder) || !safeRelative(folder) {
		return false
	}
	info, err := ev.files.root.Stat(folder)
	return err == nil && info.IsDir() && ev.liveIndexedPath(folder+"/**/*")
}

// SetupOwnerScope identifies a generated owners fact that may carry the old
// folder scope for a file.
func SetupOwnerScope(e *entries.Entry) bool {
	_, base := deliveredOwnerScope(e)
	return base != ""
}

func deliveredOwnerScope(e *entries.Entry) (int, string) {
	if e.Kind != "fact" {
		return 0, ""
	}
	checks := make([]Check, 0, len(e.Checks))
	for _, c := range e.Checks {
		checks = append(checks, Check(c))
	}
	return ownerScope(e.Kind, e.ID, e.OneLine, e.Source, checks)
}

// OwnerScopeMismatch checks such a fact during delivery. The file in play
// usually settles it without the index, which is opened only if it doesn't.
func (ev *Evaluator) OwnerScopeMismatch(e *entries.Entry, rel string, open func() *index.Reader) bool {
	_, base := deliveredOwnerScope(e)
	if base == "" {
		return false
	}
	if ev.overdue() {
		return true
	}
	if rel != "" && ev.liveFile(rel) {
		if file, err := pathscope.CompileGlob(base); err == nil && file.MatchString(rel) {
			return true
		}
		if inside, err := pathscope.CompileGlob(base + "/**/*"); err == nil && inside.MatchString(rel) {
			return false
		}
	}
	local := *ev
	local.owners, local.behind = nil, 0
	if !pathscope.Literal(base) {
		if ix := open(); ix != nil {
			local.index = ix
		}
	}
	return local.ownerTarget(base) == "file" || ev.overdue()
}
