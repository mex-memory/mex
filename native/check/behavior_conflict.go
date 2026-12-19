package check

import (
	"bytes"
	"errors"
	"slices"
	"strconv"
	"strings"
)

// Some reviewed advice agrees with the code it came from and is still wrong,
// or is contradicted by automation outside its scope. Only report a conflict
// backed by a concrete counterexample. Anything not understood is no evidence.
func (ev *Evaluator) behaviorConflict(e *Entry) counterEvidence {
	if e.Source.Type != "review" {
		return counterEvidence{}
	}
	if recommendsCommaSplit(e.OneLine) {
		return ev.quotedListConflict(e)
	}
	if kind := optInTestKind(e.OneLine); kind != "" {
		return ev.automaticTestConflict(e, kind)
	}
	return counterEvidence{}
}

// behaviorTouched reports whether a changed path can alter behaviorConflict.
// These inputs are not all named by the entry's checks.
func behaviorTouched(e *Entry, changed map[string]bool) bool {
	if len(changed) == 0 || e.Source.Type != "review" {
		return false
	}
	if recommendsCommaSplit(e.OneLine) {
		for file := range changed {
			if lang := languageOf(file); lang != langJS && lang != langPython {
				continue
			}
			for _, c := range e.Checks {
				if c.Kind == "scope" && matchScope(str(c.Target, "glob"), file) {
					return true
				}
			}
		}
		return false
	}
	if optInTestKind(e.OneLine) == "" {
		return false
	}
	for file := range changed {
		if slices.Contains(toxConfigs, file) || strings.HasPrefix(file, workflowDirectory+"/") {
			return true
		}
	}
	return false
}

// An entity tag is a quoted string that may contain a comma (RFC 9110,
// section 8.8.3), so these lists cannot be split on every comma.
var entityTagFields = []string{"if-match", "if-none-match"}

var splitAndTrim = lazy("(?i)\\bsplit (?:(?:it|them|the (?:header|list|value|field)(?: (?:list|value))?) )?(?:on|by|at) (?:(?:the|a) )?(?:literal )?(?:[`'\"],[`'\"]|commas?)(?: delimiters?| separators?)?,? (?:and then|and|then) (?:(?:call|use|apply|invoke) )?[`.]{0,2}trim")
var splitCaveat = lazy(`(?i)quot|outside|except|unless|wrong|incorrect|break|fail|naive|\bbugs?\b|unsafe|cannot`)
var entityTagList = lazy(`(?i)\b(?:etags?|entity[- ]tags?)\b`)
var headerList = lazy(`(?i)\bheader (?:lists?|values?|fields?)\b|\b(?:etags?|entity[- ]tags?) lists?\b`)
var otherListField = lazy(`(?i)\b(?:vary|connection|accept(?:-[a-z]+)?|allow|via|trailer|upgrade|cache-control|transfer-encoding|content-[a-z]+|x-[a-z-]+|access-control-[a-z-]+|sec-[a-z-]+)\b`)

// recommendsCommaSplit recognizes a positive instruction to parse a list of
// entity tags by splitting on every comma and trimming the pieces.
func recommendsCommaSplit(claim string) bool {
	lower := strings.ToLower(claim)
	if !strings.Contains(lower, "split") || !strings.Contains(lower, "trim") {
		return false
	}
	at := splitAndTrim().FindStringIndex(claim)
	if at == nil || negativeInvocation().MatchString(claim[:at[0]]) || splitCaveat().MatchString(claim) || otherListField().MatchString(claim) {
		return false
	}
	return len(namedTagFields(claim)) > 0 || entityTagList().MatchString(claim) && headerList().MatchString(claim)
}

func namedTagFields(claim string) []string {
	var fields []string
	lower := strings.ToLower(claim)
	for _, field := range entityTagFields {
		if strings.Contains(lower, field) {
			fields = append(fields, field)
		}
	}
	return fields
}

// The counterexample applies only if the scoped code reads such a list. When
// the claim names just the general subject, the list read from that header
// must also be the only one the code splits on commas.
func (ev *Evaluator) quotedListConflict(e *Entry) counterEvidence {
	scope := ""
	for _, c := range e.Checks {
		if c.Kind != "scope" {
			continue
		}
		if scope != "" {
			return counterEvidence{}
		}
		scope = str(c.Target, "glob")
	}
	named := namedTagFields(e.OneLine)
	var read, split counterEvidence
	splits := 0
	for _, file := range ev.implementationFiles(scope) {
		if ev.overdue() {
			return counterEvidence{}
		}
		r := ev.boundedEvidence(file)
		if r.err != nil {
			return counterEvidence{}
		}
		lang := languageOf(file)
		tokens := tokenize(r.data, lang)
		found := counterEvidence{file, r.hash, `splitting on every comma breaks a quoted entity tag such as "a,b" in the header read by ` + file}
		for i := range tokens {
			if field := tagFieldRead(tokens, i); field != "" && (len(named) == 0 || slices.Contains(named, field)) && read.file == "" {
				read = found
			}
			if !commaSplit(tokens, i) {
				continue
			}
			splits++
			if split.file == "" && splitsTagField(tokens, i, lang) && trimsItems(tokens, i, lang) {
				split = found
			}
		}
	}
	switch {
	case read.file == "":
		return counterEvidence{}
	case len(named) > 0:
		return read
	case splits == 1:
		return split
	}
	return counterEvidence{}
}

// tagFieldRead returns the entity tag header read by the string at i. A name
// in a constant, a comment or a write is not a read.
func tagFieldRead(tokens []token, i int) string {
	if i < 2 || tokens[i].kind != tString {
		return ""
	}
	field := strings.ToLower(tokens[i].text)
	if !slices.Contains(entityTagFields, field) {
		return ""
	}
	before := tokens[i-2]
	if isPunct(tokens, i-1, "(") && before.kind == tIdent && (isPunct(tokens, i+1, ")") || isPunct(tokens, i+1, ",")) {
		switch before.text {
		case "header", "get", "getHeader":
			return field
		}
	}
	if isPunct(tokens, i-1, "[") && (before.kind == tIdent || isPunct(tokens, i-2, ")")) && isPunct(tokens, i+1, "]") {
		if !isPunct(tokens, i+2, "=") || isPunct(tokens, i+3, "=") {
			return field
		}
	}
	return ""
}

func commaSplit(tokens []token, i int) bool {
	return tokens[i].kind == tIdent && tokens[i].text == "split" && isPunct(tokens, i-1, ".") && isPunct(tokens, i+1, "(") &&
		i+2 < len(tokens) && tokens[i+2].kind == tString && tokens[i+2].text == "," && isPunct(tokens, i+3, ")")
}

// splitsTagField links the receiver of a split to an entity tag header: the
// read itself, a variable named after the header, or one assigned from it
// earlier in the same block.
func splitsTagField(tokens []token, at int, lang language) bool {
	j := at - 2
	for isPunct(tokens, j, "?") || isPunct(tokens, j, "!") {
		j--
	}
	if j < 0 {
		return false
	}
	if isPunct(tokens, j, ")") {
		depth := 0
		for k := j; k >= max(0, j-12); k-- {
			if tagFieldRead(tokens, k) != "" {
				return true
			}
			if isPunct(tokens, k, ")") {
				depth++
			} else if isPunct(tokens, k, "(") {
				depth--
			}
			// The receiver ends where its own parentheses do.
			if depth <= 0 || isPunct(tokens, k, ";") || isPunct(tokens, k, "{") || isPunct(tokens, k, "}") {
				return false
			}
		}
		return false
	}
	if tokens[j].kind != tIdent {
		return false
	}
	name := tokens[j].text
	plain := strings.ToLower(strings.Trim(strings.ReplaceAll(name, "_", ""), "$"))
	if strings.HasPrefix(plain, "ifnonematch") || strings.HasPrefix(plain, "ifmatch") {
		return true
	}
	if j > 0 && isPunct(tokens, j-1, ".") {
		return false
	}
	depth := 0
	for k := j - 1; k >= 0; k-- {
		switch {
		case isPunct(tokens, k, "}"):
			depth++
		case isPunct(tokens, k, "{"):
			if depth == 0 {
				return false // a parameter of this block may shadow the name
			}
			depth--
		case lang == langPython && tokens[k].kind == tIdent && tokens[k].text == "def":
			return false
		case depth == 0 && tokens[k].kind == tIdent && tokens[k].text == name && isPunct(tokens, k+1, "=") && !isPunct(tokens, k+2, "="):
			if isPunct(tokens, k+2, ">") {
				return false // an arrow function's parameter
			}
			// The nearest assignment decides.
			for n := k + 2; n < min(len(tokens), k+16); n++ {
				if isPunct(tokens, n, ";") || isPunct(tokens, n, "=") || isPunct(tokens, n, "{") {
					return false
				}
				if tagFieldRead(tokens, n) != "" {
					return true
				}
			}
			return false
		}
	}
	return false
}

// trimsItems reports whether the statement that splits also trims the pieces.
func trimsItems(tokens []token, at int, lang language) bool {
	if lang == langPython {
		// [item.strip() for item in value.split(",")]
		loop := false
		for k := at - 1; k >= max(0, at-24); k-- {
			if isPunct(tokens, k, "=") {
				return false
			}
			if tokens[k].kind != tIdent {
				continue
			}
			loop = loop || tokens[k].text == "for"
			if loop && tokens[k].text == "strip" && isPunct(tokens, k+1, "(") {
				return true
			}
		}
		return false
	}
	depth := 0
	for k := at + 4; k < min(len(tokens), at+64); k++ {
		t := tokens[k]
		if depth == 0 && t.line > tokens[k-1].line && !isPunct(tokens, k, ".") && !isPunct(tokens, k, "?") {
			return false
		}
		if t.kind == tIdent && t.text == "trim" && isPunct(tokens, k-1, ".") && isPunct(tokens, k+1, "(") {
			return true
		}
		if t.kind != tPunct {
			continue
		}
		switch t.text {
		case "(", "[", "{":
			depth++
		case ")", "]", "}":
			depth--
		}
		if depth < 0 || depth == 0 && (t.text == ";" || t.text == ",") {
			return false
		}
	}
	return false
}

const (
	workflowDirectory = ".github/workflows"
	workflowFileLimit = 64
	workflowByteLimit = 512 << 10
)

var toxConfigs = []string{"tox.ini", "pyproject.toml", "tox.toml"}

var testKinds = lazy(`(?i)\b(random|fuzz|stress)(?:i[sz]ed|ing)?\b[^.;]{0,40}\b(?:tests|testing|test (?:runs?|suites?|jobs?|orders?)|suites?|runs?)\b`)
var optInTests = lazy(`(?i)\bopt-in\b|\b(?:off|disabled) by default\b|\b(?:not|never) (?:be )?(?:run|enabled|executed) (?:by default|automatically)\b|\b(?:do not|don't|never|avoid) (?:run|running|enable|enabling) [^.;]{1,60} (?:by default|automatically)\b`)
var continuousIntegration = lazy(`\bCI\b|\b[Cc]ontinuous [Ii]ntegration\b`)
var optInCaveat = lazy(`(?i)\b(?:nightly|schedules?|scheduled|cron|except|unless|but|while|whereas|although|pull requests?|push(?:es)?|run (?:them|it) (?:always )?in)\b`)

// optInTestKind names the kind of test a claim says CI must not run on its
// own. A claim that already allows some automatic run has no conflict here.
func optInTestKind(claim string) string {
	lower := strings.ToLower(claim)
	if !strings.Contains(lower, "random") && !strings.Contains(lower, "fuzz") && !strings.Contains(lower, "stress") {
		return ""
	}
	if optInCaveat().MatchString(claim) {
		return ""
	}
	for _, clause := range strings.Split(strings.ReplaceAll(claim, "; ", ". "), ". ") {
		kind := testKinds().FindStringSubmatch(clause)
		at := optInTests().FindStringIndex(clause)
		if kind == nil || at == nil || !continuousIntegration().MatchString(clause) || negativeInvocation().MatchString(clause[:at[0]]) {
			continue
		}
		return strings.ToLower(kind[1])
	}
	return ""
}

// A workflow at the root says nothing about a nested project's own tests.
func repositoryWideScope(e *Entry) bool {
	for _, c := range e.Checks {
		if c.Kind != "scope" {
			continue
		}
		if glob := str(c.Target, "glob"); strings.Count(glob, "/") > 1 && !strings.HasPrefix(glob, ".github/") {
			return false
		}
	}
	return true
}

// automaticTestConflict looks for a workflow that starts this kind of test
// without anyone asking. It reads the workflow and the tox environment it
// selects, and never runs either.
func (ev *Evaluator) automaticTestConflict(e *Entry, kind string) counterEvidence {
	if ev.files.root == nil || !repositoryWideScope(e) {
		return counterEvidence{}
	}
	dir, err := ev.files.root.Open(workflowDirectory)
	if err != nil {
		return counterEvidence{}
	}
	listed, err := dir.ReadDir(workflowFileLimit + 1)
	_ = dir.Close()
	if err != nil || len(listed) > workflowFileLimit {
		return counterEvidence{}
	}
	var names []string
	for _, item := range listed {
		name := item.Name()
		if item.Type().IsRegular() && (strings.HasSuffix(name, ".yml") || strings.HasSuffix(name, ".yaml")) {
			names = append(names, name)
		}
	}
	slices.Sort(names)
	total := 0
	for _, name := range names {
		if ev.overdue() {
			return counterEvidence{}
		}
		file := workflowDirectory + "/" + name
		r := ev.boundedEvidence(file)
		if r.err != nil {
			continue
		}
		if total += len(r.data); total > workflowByteLimit {
			return counterEvidence{}
		}
		if !bytes.Contains(bytes.ToLower(r.data), []byte(kind)) {
			continue
		}
		doc, err := parseConfig(file, r.data)
		if err != nil {
			continue
		}
		for _, env := range automaticToxEnvs(doc) {
			factor := testFactor(env, kind)
			if factor == "" {
				continue
			}
			if hash, ok := ev.toxRunsTests(env, factor); ok {
				return counterEvidence{file, hashBytes([]byte(r.hash + " " + hash)), "CI automatically runs the " + env + " test environment in " + file}
			}
		}
	}
	return counterEvidence{}
}

// testFactor returns the part of a tox environment name that selects this
// kind of test, as in "random" or "py3.14-randomized".
func testFactor(env, kind string) string {
	found := ""
	for _, factor := range strings.FieldsFunc(env, func(r rune) bool { return r == '-' || r == '_' }) {
		lower := strings.ToLower(factor)
		if lower == "no" || lower == "not" || lower == "non" || lower == "without" {
			return ""
		}
		if rest, ok := strings.CutPrefix(lower, kind); ok {
			switch rest {
			case "", "ized", "ised", "ly", "ing":
				found = factor
			}
		}
	}
	return found
}

// automaticToxEnvs lists the tox environments an unattended run selects.
func automaticToxEnvs(doc any) []string {
	root, _ := doc.(map[string]any)
	on, present := root["on"]
	if !present {
		on = root["true"] // YAML 1.1 reads a bare "on" as a boolean
	}
	automatic, scheduled := automaticTriggers(on)
	if !automatic || runsElsewhere(root) {
		return nil
	}
	jobs, _ := root["jobs"].(map[string]any)
	var envs []string
	for name := range jobs {
		job, _ := jobs[name].(map[string]any)
		if runsElsewhere(job) || !jobStarts(jobs, name, scheduled, map[string]bool{}) {
			continue
		}
		steps, _ := job["steps"].([]any)
		if checksOutElsewhere(steps) {
			continue
		}
		for _, raw := range steps {
			step, _ := raw.(map[string]any)
			run, _ := step["run"].(string)
			if run == "" || step["working-directory"] != nil || !alwaysStarts(step, scheduled) {
				continue
			}
			for _, selected := range toxSelections(run) {
				if selected == "" {
					selected = toxVariable(step, job, root)
				}
				envs = append(envs, selectedValues(selected, job)...)
			}
		}
	}
	slices.Sort(envs)
	return slices.Compact(envs)
}

// A schedule needs a cron line. Push and pull request events count only
// without filters, since a filter can itself be the way to opt in.
func automaticTriggers(on any) (automatic, scheduled bool) {
	switch events := on.(type) {
	case string:
		return events == "push" || events == "pull_request", false
	case []any:
		return slices.Contains(events, any("push")) || slices.Contains(events, any("pull_request")), false
	case map[string]any:
		for _, name := range []string{"push", "pull_request"} {
			if filters, present := events[name]; present && filters == nil {
				automatic = true
			}
		}
		crons, _ := events["schedule"].([]any)
		for _, raw := range crons {
			item, _ := raw.(map[string]any)
			if cron, _ := item["cron"].(string); strings.TrimSpace(cron) != "" {
				return true, true
			}
		}
	}
	return automatic, false
}

func alwaysStarts(node map[string]any, scheduled bool) bool {
	raw, present := node["if"]
	if !present || raw == true {
		return true
	}
	condition, _ := raw.(string)
	condition = strings.TrimSpace(condition)
	if inner, ok := strings.CutPrefix(condition, "${{"); ok {
		condition = strings.TrimSpace(strings.TrimSuffix(inner, "}}"))
	}
	switch condition {
	case "success()", "always()", "!cancelled()":
		return true
	case "github.event_name == 'schedule'":
		return scheduled
	}
	return false
}

// jobStarts also follows needs, because a skipped dependency skips the job.
func jobStarts(jobs map[string]any, name string, scheduled bool, seen map[string]bool) bool {
	if seen[name] {
		return true
	}
	seen[name] = true
	job, _ := jobs[name].(map[string]any)
	if job == nil || !alwaysStarts(job, scheduled) {
		return false
	}
	needs, present := job["needs"]
	if !present {
		return true
	}
	list, ok := needs.([]any)
	if !ok {
		list = []any{needs}
	}
	for _, raw := range list {
		dependency, _ := raw.(string)
		if !jobStarts(jobs, dependency, scheduled, seen) {
			return false
		}
	}
	return true
}

// runsElsewhere reports a default working directory, where another tox
// configuration could apply.
func runsElsewhere(node map[string]any) bool {
	defaults, _ := node["defaults"].(map[string]any)
	run, _ := defaults["run"].(map[string]any)
	return run["working-directory"] != nil
}

func checksOutElsewhere(steps []any) bool {
	for _, raw := range steps {
		step, _ := raw.(map[string]any)
		uses, _ := step["uses"].(string)
		with, _ := step["with"].(map[string]any)
		if strings.HasPrefix(uses, "actions/checkout@") && (with["repository"] != nil || with["path"] != nil) {
			return true
		}
	}
	return false
}

var workflowExpression = lazy(`\$\{\{.*?\}\}`)

// toxSelections returns the -e value of each tox run in a simple script, or
// "" where the environment variable decides. A script with any control flow
// may never reach the command, so it selects nothing.
func toxSelections(run string) []string {
	expressions := map[string]string{}
	script := workflowExpression().ReplaceAllStringFunc(run, func(text string) string {
		key := "@" + strconv.Itoa(len(expressions)) + "@"
		expressions[key] = text
		return key
	})
	script = strings.ReplaceAll(script, "\r\n", "\n")
	var selections []string
	for _, line := range strings.Split(strings.ReplaceAll(script, "\\\n", " "), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		words := strings.Fields(line)
		if strings.ContainsAny(line, "|&;<>$`()") {
			return nil
		}
		switch words[0] {
		case "if", "for", "while", "until", "case", "exit", "return", "function", "exec":
			return nil
		}
		for i := range words {
			words[i] = strings.Trim(words[i], `"'`)
		}
		if selected, ok := toxRun(words); ok {
			if expression := expressions[selected]; expression != "" {
				selected = expression
			}
			selections = append(selections, selected)
		}
	}
	return selections
}

// toxRun recognizes a command that runs tox environments, directly or
// through a common launcher, rather than one which installs or lists them.
func toxRun(words []string) (selected string, ok bool) {
	at := slices.Index(words, "tox")
	if at < 0 {
		return "", false
	}
	if at > 0 {
		switch launcher := words[0]; launcher {
		case "uv", "pipx", "poetry", "pdm", "hatch":
			if words[1] != "run" {
				return "", false
			}
		case "uvx":
		case "python", "python3":
			if words[at-1] != "-m" {
				return "", false
			}
		default:
			return "", false
		}
		for _, word := range words[1:at] {
			switch word {
			case "install", "add", "echo", "pip", "pytest":
				return "", false
			}
		}
		if words[at-1] == "--with" {
			return "", false
		}
	}
	rest := words[at+1:]
	if len(rest) > 0 && !strings.HasPrefix(rest[0], "-") {
		switch rest[0] {
		case "run", "r", "run-parallel", "p", "legacy", "le":
		default:
			return "", false
		}
	}
	for i, word := range rest {
		if word == "--" {
			break
		}
		name, _, _ := strings.Cut(word, "=")
		switch name {
		case "-c", "--conf", "--root", "--notest", "-n", "--pkg-only", "-b", "--showconfig", "--listenvs", "-l", "-a", "-h", "--help", "--version":
			return "", false
		case "-e":
			if i+1 == len(rest) {
				return "", false
			}
			selected = rest[i+1]
		default:
			if strings.HasPrefix(word, "-e") {
				selected = word[2:]
			}
		}
	}
	return selected, true
}

// toxVariable reads the variables tox itself consults, nearest scope first.
func toxVariable(scopes ...map[string]any) string {
	for _, scope := range scopes {
		env, _ := scope["env"].(map[string]any)
		for _, name := range []string{"TOX_ENV", "TOXENV"} {
			if value, present := env[name]; present {
				text, _ := value.(string)
				return text
			}
		}
	}
	return ""
}

var matrixReference = lazy(`^\$\{\{\s*matrix((?:\.[A-Za-z0-9_-]+)+)\s*(?:\|\|.*)?\}\}$`)

// selectedValues resolves a literal selection or a reference to a literal
// matrix. Other expressions are unknown.
func selectedValues(selected string, job map[string]any) []string {
	values := []string{selected}
	if strings.Contains(selected, "${{") {
		m := matrixReference().FindStringSubmatch(strings.TrimSpace(selected))
		if m == nil {
			return nil
		}
		values = matrixValues(job, strings.Split(m[1][1:], "."))
	}
	var envs []string
	for _, value := range values {
		for _, env := range strings.Split(value, ",") {
			if env = strings.TrimSpace(env); env != "" && !strings.ContainsAny(env, "${}@") {
				envs = append(envs, env)
			}
		}
	}
	return envs
}

func matrixValues(job map[string]any, path []string) []string {
	strategy, _ := job["strategy"].(map[string]any)
	matrix, _ := strategy["matrix"].(map[string]any)
	if matrix["exclude"] != nil {
		return nil // an excluded case never starts
	}
	var values []string
	add := func(value any, path []string) {
		for _, key := range path {
			node, _ := value.(map[string]any)
			value = node[key]
		}
		if text, _ := value.(string); text != "" {
			values = append(values, text)
		}
	}
	for axis, raw := range matrix {
		items, _ := raw.([]any)
		if len(items) == 0 {
			return nil // an axis computed at run time may be empty
		}
		for _, item := range items {
			if axis == "include" {
				add(item, path)
			} else if axis == path[0] {
				add(item, path[1:])
			}
		}
	}
	return values
}

// toxRunsTests confirms that the selected environment is defined in the root
// tox configuration and runs a test runner, not a similarly named chore.
func (ev *Evaluator) toxRunsTests(env, factor string) (hash string, ok bool) {
	for _, file := range toxConfigs {
		r := ev.boundedEvidence(file)
		if errors.Is(r.err, errMissing) {
			continue
		}
		if r.err != nil {
			return "", false
		}
		doc, err := parseConfig(file, r.data)
		if err != nil {
			return "", false
		}
		root, _ := doc.(map[string]any)
		envs, prefix, shared := root, "testenv:", "testenv"
		if file != "tox.ini" {
			if file == "pyproject.toml" {
				tool, _ := root["tool"].(map[string]any)
				root, _ = tool["tox"].(map[string]any)
				if root == nil {
					continue
				}
			}
			envs, _ = root["env"].(map[string]any)
			prefix, shared = "", "env_run_base"
		}
		definition, _ := envs[prefix+env].(map[string]any)
		if definition == nil {
			definition, _ = envs[prefix+factor].(map[string]any)
		}
		if definition == nil {
			return "", false
		}
		commands, present := definition["commands"]
		if !present {
			base, _ := root[shared].(map[string]any)
			commands = base["commands"]
		}
		return r.hash, startsTestRunner(commands)
	}
	return "", false
}

func startsTestRunner(commands any) bool {
	var lines [][]string
	switch value := commands.(type) {
	case string:
		for _, line := range strings.Split(value, "\n") {
			lines = append(lines, strings.Fields(line))
		}
	case []any:
		for _, item := range value {
			switch command := item.(type) {
			case string:
				lines = append(lines, strings.Fields(command))
			case []any:
				var words []string
				for _, raw := range command {
					if word, ok := raw.(string); ok {
						words = append(words, word)
					}
				}
				lines = append(lines, words)
			}
		}
	}
	for _, words := range lines {
		if len(words) > 0 && words[0] == "-" {
			words = words[1:] // tox ignores this command's exit status
		}
		if len(words) == 0 || slices.Contains(words, "--collect-only") || slices.Contains(words, "--help") || slices.Contains(words, "--version") {
			continue
		}
		switch words[0] {
		case "pytest", "py.test", "nose2", "stestr", "ward":
			return true
		case "python", "python3", "{envpython}", "{env_python}", "coverage":
			if i := slices.Index(words, "-m"); i >= 0 && i+1 < len(words) && (words[i+1] == "pytest" || words[i+1] == "unittest") {
				return true
			}
		}
	}
	return false
}
