package delivery

import (
	"encoding/json"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"github.com/mex-memory/mex/native/internal/shellparse"
	"go.yaml.in/yaml/v3"
)

// directTestRunner reports a command whose first word is a test runner.
// `echo`, a comment, and an argument do not count. `make check` is not a
// runner: the target's recipe is.
func directTestRunner(words []string) bool {
	if len(words) == 0 {
		return false
	}
	b := baseName(words[0])
	switch b {
	case "go":
		// `go -C native test` runs in another folder; the subcommand follows.
		if len(words) > 3 && words[1] == "-C" {
			words = append([]string{words[0]}, words[3:]...)
		}
		return len(words) > 1 && words[1] == "test" && !wordsContain(words, "-c") && !goListsTests(words)
	case "richgo":
		return len(words) > 1 && words[1] == "test"
	case "gotestsum":
		return true
	case "cargo":
		sub := cargoSub(words)
		return (sub == "test" || sub == "nextest") && !wordsContain(words, "--no-run")
	case "dotnet":
		return len(words) > 1 && words[1] == "test" && !wordsContain(words, "--list-tests") && !wordsContain(words, "-t")
	case "deno", "vp", "bun":
		return len(words) > 1 && words[1] == "test"
	case "pytest", "py.test":
		return !wordsContain(words, "--collect-only") && !wordsContain(words, "--co")
	case "vitest":
		return !vitestList(words)
	case "tox", "nox", "jest", "mocha", "rspec", "ava", "tap", "uvu":
		return true
	case "playwright":
		return len(words) > 1 && words[1] == "test"
	case "ctest":
		// -N lists tests and does not run them.
		return !wordsContain(words, "-N") && !wordsContain(words, "--show-only")
	case "node", "nodejs":
		return nodeTestMode(words)
	case "rake":
		task := firstPlain(words[1:])
		return task == "spec" || task == "test"
	case "php":
		return argsHave(words[1:], "phpunit")
	}
	if b == "phpunit" || strings.HasSuffix(b, "phpunit") {
		return true
	}
	if b == "gradle" || b == "gradlew" {
		return gradleRunsTests(words)
	}
	if b == "mvn" || b == "mvnw" {
		return mavenRunsTests(words)
	}
	if pythonTool(b) && pythonModule(words) {
		return true
	}
	if (b == "pnpm" || b == "yarn" || b == "npm") && execRunner(words) {
		return true
	}
	return false
}

// Only the list subcommand discovers tests. In "vitest run list", list is a filter.
func vitestList(words []string) bool {
	return len(words) > 1 && words[1] == "list" && baseName(words[0]) == "vitest"
}

func scriptNamedTest(words []string) bool {
	_, script := scriptOf(words)
	return script == "test" || script == "tests"
}

// commandNarrowed reports a test command that names files, directories, or a
// name filter, so it is not the whole suite. A package selector is not a file.
func commandNarrowed(words []string) bool {
	if len(words) == 0 {
		return false
	}
	for i := 1; i < len(words); i++ {
		w := words[i]
		switch {
		case w == "-t" || w == "-k" || w == "-run" || w == "--grep" || w == "-g" ||
			strings.HasPrefix(w, "--testNamePattern") || strings.HasPrefix(w, "-testNamePattern") ||
			strings.HasPrefix(w, "--test-name-pattern") ||
			strings.HasPrefix(w, "--run=") || strings.HasPrefix(w, "-run=") ||
			strings.HasPrefix(w, "-Dtest=") || strings.HasPrefix(w, "-Dtest "):
			return true
		case w == "--config" || w == "-c" || w == "--project" || w == "--root" || w == "--dir" || w == "--reporter" || w == "-p" ||
			w == "--filter" || w == "-F" || w == "--workspace" || w == "-w" || w == "--prefix" || w == "--cwd" || w == "-C":
			i++
		case strings.HasPrefix(w, "--filter=") || strings.HasPrefix(w, "--workspace="):
		case i == 2 && words[1] == "workspace":
		case strings.HasPrefix(w, "-"):
		case w == "." || w == "./..." || w == "..." || w == "./":
		case strings.Contains(w, "/") || path.Ext(w) != "":
			return true
		}
	}
	return false
}

func (c *scriptCover) follow(words []string, depth int) (covers, known bool) {
	if len(words) == 0 {
		return false, false
	}
	if depth > 2 {
		return false, true
	}
	words = unwrapRunners(words)
	if len(words) == 0 {
		return false, false
	}
	b := baseName(words[0])
	if _, script := scriptOfCover(words); script != "" {
		return c.followScript(words, script, depth)
	}
	switch b {
	case "make", "gmake":
		return c.followMake(words, depth)
	case "just":
		return c.followJust(words, depth)
	case "task":
		return c.followTask(words, depth)
	case "composer":
		return c.followComposer(words, depth)
	case "rake":
		return c.followRake(words, depth)
	case "cargo":
		return c.followCargo(words, depth)
	case "turbo":
		return c.followTurbo(words, depth)
	case "nx":
		return c.followNx(words, depth)
	}
	if file := scriptFile(words); file != "" {
		return c.fileCovers(file, depth)
	}
	return false, false
}

func (c *scriptCover) followScript(words []string, script string, depth int) (bool, bool) {
	if value, pathLike, filtered := selector(words); filtered {
		dir, found := c.resolvePackage(value, pathLike)
		if !found {
			return false, true
		}
		return c.scriptBody(dir, script, depth)
	}
	dir := scriptWorkspace(words)
	if !c.manifestExists(dir) {
		return false, false
	}
	return c.scriptBody(dir, script, depth)
}

func (c *scriptCover) scriptBody(dir, name string, depth int) (bool, bool) {
	if depth > 2 || name == "" || strings.HasPrefix(name, "-") {
		return false, true
	}
	key := "script\n" + dir + "\n" + name
	if m, ok := c.memo[key]; ok {
		if !m.done {
			return false, true
		}
		return m.covers, true
	}
	c.memo[key] = coverMemo{}
	body := strings.TrimSpace(c.scriptsOf(dir)[name])
	covers := body != "" && c.textCovers(body, dir, depth)
	c.memo[key] = coverMemo{done: true, covers: covers}
	return covers, true
}

func (c *scriptCover) fileCovers(rel string, depth int) (bool, bool) {
	rel = cleanRel(rel)
	if rel == "" || depth > 2 {
		return false, true
	}
	key := "file\n" + rel
	if m, ok := c.memo[key]; ok {
		if !m.done {
			return false, true
		}
		return m.covers, true
	}
	c.memo[key] = coverMemo{}
	text, ok := c.read(rel, 64<<10)
	if !ok {
		c.memo[key] = coverMemo{done: true}
		return false, true
	}
	covers := false
	if strings.HasSuffix(rel, ".py") && pythonImportsTests(text) {
		covers = true
	} else {
		covers = c.textCovers(text, directoryOf(rel), depth)
	}
	c.memo[key] = coverMemo{done: true, covers: covers}
	return covers, true
}

func (c *scriptCover) textCovers(text, dir string, depth int) bool {
	if len(text) > 1<<16 {
		text = text[:1<<16]
	}
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") || strings.HasPrefix(line, "//") || strings.HasPrefix(line, "*") {
			continue
		}
		if spawnRunsTests(line) {
			return true
		}
		for _, seg := range shellparse.Segments(line) {
			words := unwrapRunners(commandWords(seg))
			if len(words) == 0 || isEcho(words[0]) || strings.HasPrefix(words[0], "#") {
				continue
			}
			if directTestRunner(words) {
				return true
			}
			if covers, known := c.follow(words, depth+1); known && covers {
				return true
			}
			if file := scriptFile(words); file != "" {
				rel := file
				if dir != "" && !strings.Contains(file, "/") {
					rel = slashJoin(dir, file)
				}
				if covers, known := c.fileCovers(rel, depth+1); known && covers {
					return true
				}
			}
		}
	}
	return false
}

func spawnRunsTests(line string) bool {
	if !spawnCall().MatchString(line) {
		return false
	}
	return invokedTest().MatchString(line) || quotedRunner().MatchString(line)
}

var (
	spawnCall    = lazy(`(?i)\b(?:execFileSync|execSync|spawnSync|spawn|Popen|os\.system)\s*\(`)
	quotedRunner = lazy(`['"](?:vitest|jest|mocha|pytest|phpunit|ctest)['"]`)
	pythonImport = lazy(`^(?:from|import)\s+(?:django\.test|unittest|pytest)\b|\bpytest\.main\s*\(|\bunittest\.main\s*\(|\bget_runner\s*\(`)
)

func pythonImportsTests(text string) bool {
	for _, raw := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		line := strings.TrimSpace(raw)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if pythonImport().MatchString(line) {
			return true
		}
	}
	return false
}

// ── make, just, task ──

type makeRule struct {
	prereqs []string
	recipes []string
}

func (c *scriptCover) followMake(words []string, depth int) (bool, bool) {
	file := c.makefile(words)
	if file == "" {
		return false, true
	}
	text, ok := c.read(file, 64<<10)
	if !ok {
		return false, true
	}
	rules, first := parseMake(text)
	target := makeTarget(words)
	if target == "" {
		target = first
	}
	if target == "" || rules[target] == nil {
		return false, true
	}
	return c.makeTarget(rules, file, target, depth, map[string]bool{}), true
}

func (c *scriptCover) makeTarget(rules map[string]*makeRule, file, target string, depth int, seen map[string]bool) bool {
	if depth > 2 || seen[file+"\n"+target] {
		return false
	}
	seen[file+"\n"+target] = true
	rule := rules[target]
	if rule == nil {
		return false
	}
	dir := directoryOf(file)
	for _, pre := range rule.prereqs {
		if rules[pre] != nil && c.makeTarget(rules, file, pre, depth+1, seen) {
			return true
		}
	}
	return c.recipesCover(rule.recipes, dir, depth)
}

func (c *scriptCover) recipesCover(recipes []string, dir string, depth int) bool {
	for _, recipe := range recipes {
		words := unwrapRunners(commandWords(recipe))
		if len(words) == 0 || isEcho(words[0]) {
			continue
		}
		if directTestRunner(words) {
			return true
		}
		if covers, known := c.follow(words, depth+1); known && covers {
			return true
		}
	}
	return false
}

func parseMake(text string) (map[string]*makeRule, string) {
	rules := map[string]*makeRule{}
	vars := map[string]string{}
	lines := strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n")
	var current *makeRule
	var first string
	for i := 0; i < len(lines); i++ {
		line := lines[i]
		if strings.HasPrefix(line, "#") {
			current = nil
			continue
		}
		for strings.HasSuffix(line, "\\") && i+1 < len(lines) {
			i++
			line = strings.TrimSuffix(line, "\\") + " " + strings.TrimSpace(lines[i])
		}
		if strings.HasPrefix(line, "\t") {
			recipe := strings.TrimSpace(strings.TrimLeft(expandMake(line[1:], vars), "@"))
			if current != nil && recipe != "" && !strings.HasPrefix(recipe, "#") {
				current.recipes = append(current.recipes, recipe)
			}
			continue
		}
		current = nil
		if name, value, ok := makeAssign(line); ok {
			vars[name] = value
			continue
		}
		names, prereqs, ok := makeRuleLine(line)
		if !ok {
			continue
		}
		rule := &makeRule{prereqs: prereqs}
		for _, name := range names {
			rules[name] = rule
			if first == "" && !strings.HasPrefix(name, ".") {
				first = name
			}
		}
		current = rule
	}
	return rules, first
}

func makeAssign(line string) (string, string, bool) {
	if _, _, ok := makeRuleLine(line); ok {
		return "", "", false
	}
	m := assignRE().FindStringSubmatch(line)
	if m == nil {
		return "", "", false
	}
	return m[1], strings.TrimSpace(m[2]), true
}

var (
	assignRE = lazy(`^([A-Za-z_][A-Za-z0-9_]*)\s*[:?+]?=\s*(.*)$`)
	// The colon is not consumed past itself: `ci:test` keeps `test` as a prerequisite.
	makeRuleRE = lazy(`^([A-Za-z0-9_.%/-]+(?:\s+[A-Za-z0-9_.%/-]+)*)\s*(:+)`)
)

func makeRuleLine(line string) ([]string, []string, bool) {
	m := makeRuleRE().FindStringSubmatch(line)
	if m == nil {
		return nil, nil, false
	}
	rest := line[len(m[0]):]
	if strings.HasPrefix(rest, "=") {
		return nil, nil, false
	}
	names := strings.Fields(m[1])
	rest = strings.TrimSpace(rest)
	if cut := strings.Index(rest, "|"); cut >= 0 {
		rest = rest[:cut]
	}
	if cut := strings.Index(rest, "#"); cut >= 0 {
		rest = rest[:cut]
	}
	var pre []string
	for _, part := range strings.Fields(rest) {
		if part != "" {
			pre = append(pre, part)
		}
	}
	return names, pre, true
}

func expandMake(line string, vars map[string]string) string {
	return makeVar().ReplaceAllStringFunc(line, func(all string) string {
		name := all[2 : len(all)-1]
		if name == "MAKE" {
			return "make"
		}
		if simpleName().MatchString(name) {
			return vars[name]
		}
		return ""
	})
}

var (
	makeVar    = lazy(`\$\(([^)]+)\)|\$\{([^}]+)\}`)
	simpleName = lazy(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

func (c *scriptCover) makefile(words []string) string {
	file := "Makefile"
	dir := ""
	for i := 1; i < len(words); i++ {
		switch words[i] {
		case "-f", "--file", "--makefile":
			if i+1 < len(words) {
				i++
				file = words[i]
			}
		case "-C":
			if i+1 < len(words) {
				i++
				dir = slashJoin(dir, cleanRel(words[i]))
			}
		}
	}
	rel := slashJoin(dir, file)
	if _, ok := c.statFile(rel); ok {
		return rel
	}
	for _, name := range []string{"makefile", "GNUmakefile"} {
		alt := slashJoin(dir, name)
		if _, ok := c.statFile(alt); ok {
			return alt
		}
	}
	return ""
}

func makeTarget(words []string) string {
	for i := 1; i < len(words); i++ {
		w := words[i]
		switch {
		case w == "-C" || w == "-f" || w == "--file" || w == "--makefile" || w == "-o" || w == "-j":
			i++
		case strings.HasPrefix(w, "-") || strings.Contains(w, "="):
		default:
			return w
		}
	}
	return ""
}

func (c *scriptCover) followJust(words []string, depth int) (bool, bool) {
	var file string
	for _, name := range []string{"justfile", "Justfile", ".justfile"} {
		if _, ok := c.statFile(name); ok {
			file = name
			break
		}
	}
	if file == "" {
		return false, true
	}
	text, ok := c.read(file, 64<<10)
	if !ok {
		return false, true
	}
	target := firstPlain(words[1:])
	recipes, found := justRecipe(text, target)
	if target == "" {
		target = firstJust(text)
		recipes, found = justRecipe(text, target)
	}
	if !found {
		return false, true
	}
	return c.recipesCover(recipes, "", depth), true
}

func justRecipe(text, target string) ([]string, bool) {
	if target == "" {
		return nil, false
	}
	var recipes []string
	on, found := false, false
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		if !strings.HasPrefix(line, " ") && !strings.HasPrefix(line, "\t") {
			if on {
				break
			}
			name := justName(line)
			if name == target {
				on, found = true, true
			}
			continue
		}
		if on {
			recipes = append(recipes, strings.TrimSpace(line))
		}
	}
	return recipes, found
}

func firstJust(text string) string {
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		if name := justName(line); name != "" && !strings.HasPrefix(line, "set ") {
			return name
		}
	}
	return ""
}

var justHeader = lazy(`^([A-Za-z0-9_-]+)\s*(?: .*)?:`)

func justName(line string) string {
	m := justHeader().FindStringSubmatch(line)
	if m == nil {
		return ""
	}
	return m[1]
}

func (c *scriptCover) followTask(words []string, depth int) (bool, bool) {
	var file string
	for _, name := range []string{"Taskfile.yml", "Taskfile.yaml", "taskfile.yml"} {
		if _, ok := c.statFile(name); ok {
			file = name
			break
		}
	}
	if file == "" {
		return false, true
	}
	text, ok := c.read(file, 1<<20)
	if !ok {
		return false, true
	}
	target := taskWord(words)
	if target == "" {
		target = "default"
	}
	body, found := taskCommands(text, target)
	if !found {
		return false, true
	}
	return c.textCovers(body, "", depth), true
}

func taskWord(words []string) string {
	for i := 1; i < len(words); i++ {
		w := words[i]
		if w == "--" {
			continue
		}
		if w == "-t" || w == "--task" {
			if i+1 < len(words) {
				return words[i+1]
			}
			return ""
		}
		if strings.HasPrefix(w, "-") {
			continue
		}
		return w
	}
	return ""
}

func taskCommands(text, target string) (string, bool) {
	var doc map[string]any
	if yaml.Unmarshal([]byte(text), &doc) != nil {
		return "", false
	}
	lines, ok := taskLines(doc, target, map[string]bool{})
	if !ok {
		return "", false
	}
	return strings.Join(lines, "\n"), true
}

func taskLines(doc map[string]any, target string, seen map[string]bool) ([]string, bool) {
	if seen[target] {
		return nil, true
	}
	tasks, _ := doc["tasks"].(map[string]any)
	if tasks == nil {
		return nil, false
	}
	raw, ok := tasks[target]
	if !ok {
		return nil, false
	}
	task, _ := raw.(map[string]any)
	if task == nil {
		return nil, false
	}
	seen[target] = true
	var lines []string
	add := func(value any) {
		switch v := value.(type) {
		case string:
			lines = append(lines, v)
		case map[string]any:
			if cmd, ok := v["cmd"].(string); ok {
				lines = append(lines, cmd)
			}
			if name, ok := v["task"].(string); ok {
				if nested, ok := taskLines(doc, name, seen); ok {
					lines = append(lines, nested...)
				}
			}
		}
	}
	switch cmds := task["cmds"].(type) {
	case []any:
		for _, cmd := range cmds {
			add(cmd)
		}
	default:
		add(cmds)
	}
	if deps, ok := task["deps"].([]any); ok {
		for _, dep := range deps {
			if name, ok := dep.(string); ok {
				add(map[string]any{"task": name})
				continue
			}
			add(dep)
		}
	}
	return lines, true
}

// ── composer, rake, cargo ──

func (c *scriptCover) followComposer(words []string, depth int) (bool, bool) {
	name := composerScript(words)
	if name == "" {
		return false, false
	}
	text, ok := c.read("composer.json", 1<<20)
	if !ok {
		return false, true
	}
	var doc struct {
		Scripts map[string]json.RawMessage `json:"scripts"`
	}
	if json.Unmarshal([]byte(text), &doc) != nil {
		return false, true
	}
	raw, ok := doc.Scripts[name]
	if !ok {
		return false, true
	}
	return c.textCovers(composerText(raw), "", depth), true
}

func composerScript(words []string) string {
	args := plainArgs(words[1:])
	name := ""
	if len(args) > 0 {
		name = args[0]
	}
	if name == "run" || name == "run-script" {
		if len(args) < 2 {
			return ""
		}
		name = args[1]
	}
	switch name {
	case "", "install", "update", "require", "remove", "dump-autoload", "validate", "outdated":
		return ""
	}
	return name
}

func composerText(raw json.RawMessage) string {
	var text string
	if json.Unmarshal(raw, &text) == nil {
		return text
	}
	var list []string
	if json.Unmarshal(raw, &list) == nil {
		for i, item := range list {
			list[i] = strings.TrimPrefix(item, "@")
		}
		return strings.Join(list, "\n")
	}
	return ""
}

func (c *scriptCover) followRake(words []string, depth int) (bool, bool) {
	task := firstPlain(words[1:])
	var file string
	for _, name := range []string{"Rakefile", "rakefile"} {
		if _, ok := c.statFile(name); ok {
			file = name
			break
		}
	}
	if file == "" {
		return false, true
	}
	text, ok := c.read(file, 64<<10)
	if !ok {
		return false, true
	}
	if task == "" {
		task = rakeDefault(text)
	}
	if task == "test" && rakeHelper().MatchString(text) && (strings.Contains(text, "Minitest::TestTask.create") || strings.Contains(text, "Rake::TestTask.new")) {
		return true, true
	}
	if task == "spec" && strings.Contains(text, "RSpec::Core::RakeTask.new") {
		return true, true
	}
	return false, true
}

var rakeDefaultRE = lazy(`task\s+:?default\s*(?::|=>)\s*:?([A-Za-z0-9_]+)`)
var rakeHelper = lazy(`Minitest::TestTask\.create|Rake::TestTask\.new`)

func rakeDefault(text string) string {
	if m := rakeDefaultRE().FindStringSubmatch(text); m != nil {
		return m[1]
	}
	if rakeHelper().MatchString(text) {
		return "test"
	}
	return ""
}

func (c *scriptCover) followCargo(words []string, depth int) (bool, bool) {
	sub := cargoSub(words)
	task := ""
	plain := plainArgs(words[1:])
	if len(plain) >= 2 {
		task = plain[1]
	}
	switch sub {
	case "make":
		if task == "" {
			return false, true
		}
		text, ok := c.read("Makefile.toml", 64<<10)
		if !ok {
			return false, true
		}
		return cargoMakeCovers(text, task, 0), true
	case "xtask":
		if _, ok := c.statFile("xtask/Cargo.toml"); !ok && !c.cargoAlias() {
			return false, true
		}
		text, ok := c.read("xtask/src/main.rs", 64<<10)
		if !ok {
			return false, true
		}
		return xtaskRunsTests(text), true
	default:
		return false, false
	}
}

func cargoMakeCovers(text, task string, depth int) bool {
	if depth > 2 {
		return false
	}
	section := sectionAfter(text, "[tasks."+task+"]")
	if section == "" {
		return false
	}
	if strings.Contains(section, "cargo test") || strings.Contains(section, `run_task = "test"`) || strings.Contains(section, `run_task="test"`) {
		return true
	}
	// cargo-make splits the runner and the argument: command = "cargo", args = ["test"].
	if (strings.Contains(section, `command = "cargo"`) || strings.Contains(section, `command="cargo"`)) && strings.Contains(section, `"test"`) {
		return true
	}
	dep := cargoDeps().FindStringSubmatch(section)
	if dep == nil {
		return false
	}
	for _, name := range strings.Split(dep[1], ",") {
		name = strings.Trim(name, " \"")
		if name != "" && cargoMakeCovers(text, name, depth+1) {
			return true
		}
	}
	return false
}

var cargoDeps = lazy(`dependencies\s*=\s*\[([^\]]*)\]`)

func (c *scriptCover) cargoAlias() bool {
	for _, name := range []string{".cargo/config.toml", ".cargo/config"} {
		text, ok := c.read(name, 64<<10)
		if ok && cargoAliasXT().MatchString(text) {
			return true
		}
	}
	return false
}

var cargoAliasXT = lazy(`(?m)^\s*xtask\s*=`)

func xtaskRunsTests(text string) bool {
	var b strings.Builder
	for _, line := range strings.Split(strings.ReplaceAll(text, "\r\n", "\n"), "\n") {
		if !strings.HasPrefix(strings.TrimSpace(line), "//") {
			b.WriteString(line)
			b.WriteByte('\n')
		}
	}
	code := b.String()
	if strings.Contains(code, "cargo test") {
		return true
	}
	return xtaskCargo().MatchString(code)
}

var xtaskCargo = lazy(`"cargo"[\s\S]{0,200}"test"`)

func sectionAfter(text, header string) string {
	at := strings.Index(text, header)
	if at < 0 {
		return ""
	}
	rest := text[at+len(header):]
	if next := sectionHeader().FindStringIndex(rest); next != nil {
		rest = rest[:next[0]]
	}
	return rest
}

var sectionHeader = lazy(`(?m)^\[`)

// ── turbo and nx ──

func (c *scriptCover) followTurbo(words []string, depth int) (bool, bool) {
	task := turboTask(words)
	if task == "" {
		return false, false
	}
	if value, pathLike, filtered := selector(words); filtered {
		dir, found := c.resolvePackage(value, pathLike)
		if !found {
			return false, true
		}
		return c.scriptBody(dir, task, depth)
	}
	covers, known := c.scriptBody("", task, depth)
	if covers {
		return true, true
	}
	seen := 0
	for _, dir := range c.workspaceDirs() {
		if seen == 4 {
			break
		}
		seen++
		if more, ok := c.scriptBody(dir, task, depth); ok && more {
			return true, true
		}
	}
	if known || seen > 0 {
		return false, true
	}
	return false, false
}

func turboTask(words []string) string {
	for i, w := range words {
		if w == "run" && i+1 < len(words) && !strings.HasPrefix(words[i+1], "-") {
			return words[i+1]
		}
	}
	return ""
}

func (c *scriptCover) followNx(words []string, depth int) (bool, bool) {
	project, task, many := nxTask(words)
	if task == "" {
		return false, false
	}
	if project != "" {
		return c.nxProject(project, task, depth)
	}
	if !many {
		return false, false
	}
	seen := 0
	for _, dir := range c.workspaceDirs() {
		if seen == 4 {
			break
		}
		seen++
		if covers, ok := c.scriptBody(dir, task, depth); ok && covers {
			return true, true
		}
	}
	return false, seen > 0
}

func nxTask(words []string) (project, task string, many bool) {
	args := words[1:]
	for i := 0; i < len(args); i++ {
		w := args[i]
		switch {
		case w == "run-many":
			many = true
		case w == "-t" || w == "--target":
			if i+1 < len(args) {
				task = args[i+1]
			}
		case w == "run" || w == "--" || strings.HasPrefix(w, "-"):
		case task == "" && (w == "test" || w == "tests"):
			task = w
			if i+1 < len(args) && !strings.HasPrefix(args[i+1], "-") {
				project = args[i+1]
			}
		default:
			if cut := strings.LastIndex(w, ":"); cut > 0 {
				project, task = w[:cut], w[cut+1:]
			} else if project == "" {
				project = w
			}
		}
	}
	return project, task, many
}

func (c *scriptCover) nxProject(project, task string, depth int) (bool, bool) {
	dirs := []string{project, "apps/" + project, "packages/" + project, "libs/" + project}
	for _, dir := range dirs {
		if text, ok := c.read(dir+"/project.json", 64<<10); ok && nxTargetRuns(text, task) {
			return true, true
		}
		if c.manifestExists(dir) {
			return c.scriptBody(dir, task, depth)
		}
	}
	return false, true
}

func nxTargetRuns(text, task string) bool {
	var doc map[string]any
	if json.Unmarshal([]byte(text), &doc) != nil {
		return false
	}
	targets, _ := doc["targets"].(map[string]any)
	raw, _ := targets[task].(map[string]any)
	if raw == nil {
		return false
	}
	blob := ""
	if cmd, ok := raw["command"].(string); ok {
		blob = cmd
	}
	if options, ok := raw["options"].(map[string]any); ok {
		if cmd, ok := options["command"].(string); ok {
			blob += "\n" + cmd
		}
	}
	if exec, ok := raw["executor"].(string); ok {
		blob += "\n" + exec
	}
	return directTestRunner(commandWords(blob)) || strings.Contains(blob, "jest") || strings.Contains(blob, "vitest") || strings.Contains(blob, "pytest")
}

// ── packages ──

func (c *scriptCover) resolvePackage(value string, pathLike bool) (string, bool) {
	value = strings.TrimSuffix(strings.TrimSpace(value), "...")
	if value == "" || strings.ContainsAny(value, "*?[") {
		return "", false
	}
	if pathLike {
		dir := cleanRel(value)
		if dir != "" && c.manifestExists(dir) {
			return dir, true
		}
		return "", false
	}
	if c.packageName("") == value && value != "" {
		return "", true
	}
	for _, dir := range c.workspaceDirs() {
		if c.packageName(dir) == value {
			return dir, true
		}
	}
	return "", false
}

func (c *scriptCover) packageName(dir string) string {
	rel := "package.json"
	if dir != "" {
		rel = dir + "/package.json"
	}
	text, ok := c.read(rel, 1<<20)
	if !ok {
		return ""
	}
	var doc struct {
		Name string `json:"name"`
	}
	if json.Unmarshal([]byte(text), &doc) != nil {
		return ""
	}
	return doc.Name
}

func (c *scriptCover) workspaceDirs() []string {
	if c.wsListed {
		return c.ws
	}
	c.wsListed = true
	var globs []string
	if text, ok := c.read("package.json", 1<<20); ok {
		var doc struct {
			Workspaces json.RawMessage `json:"workspaces"`
		}
		if json.Unmarshal([]byte(text), &doc) == nil && len(doc.Workspaces) > 0 {
			var list []string
			if json.Unmarshal(doc.Workspaces, &list) != nil {
				var obj struct {
					Packages []string `json:"packages"`
				}
				_ = json.Unmarshal(doc.Workspaces, &obj)
				list = obj.Packages
			}
			globs = append(globs, list...)
		}
	}
	if text, ok := c.read("pnpm-workspace.yaml", 64<<10); ok {
		var doc struct {
			Packages []string `yaml:"packages"`
		}
		if yaml.Unmarshal([]byte(text), &doc) == nil {
			globs = append(globs, doc.Packages...)
		}
	}
	var dirs []string
	for _, pattern := range globs {
		for _, dir := range c.expandGlob(pattern) {
			dirs = append(dirs, dir)
			if len(dirs) >= 32 {
				c.ws = dirs
				return dirs
			}
		}
	}
	c.ws = dirs
	return dirs
}

func (c *scriptCover) expandGlob(pattern string) []string {
	pattern = strings.TrimPrefix(strings.ReplaceAll(pattern, "\\", "/"), "./")
	pattern = strings.Trim(pattern, "/")
	if pattern != "" && !strings.ContainsAny(pattern, "*?[{!") {
		// A workspace listed by its folder (`"workspaces": ["packages/api"]`).
		if c.manifestExists(pattern) {
			return []string{pattern}
		}
		return nil
	}
	if strings.Contains(pattern, "**") || strings.Count(pattern, "*") != 1 || !strings.HasSuffix(pattern, "/*") {
		return nil
	}
	parent := strings.TrimSuffix(pattern, "/*")
	var out []string
	for _, dir := range c.listDirs(parent) {
		out = append(out, dir)
		if len(out) >= 32 {
			break
		}
	}
	return out
}

func (c *scriptCover) listDirs(rel string) []string {
	full := c.checkout
	if rel != "" {
		full = filepath.Join(c.checkout, filepath.FromSlash(rel))
	}
	entries, err := os.ReadDir(full)
	if err != nil {
		return nil
	}
	var out []string
	for _, entry := range entries {
		if entry.Type()&os.ModeSymlink != 0 || !entry.IsDir() {
			continue
		}
		name := entry.Name()
		if name == "" || name == "node_modules" || name == ".git" || strings.HasPrefix(name, ".") {
			continue
		}
		if rel == "" {
			out = append(out, name)
		} else {
			out = append(out, rel+"/"+name)
		}
	}
	sort.Strings(out)
	return out
}

// statFile reports a regular file without spending a content read.
func (c *scriptCover) statFile(rel string) (os.FileInfo, bool) {
	rel = cleanRel(rel)
	if rel == "" {
		return nil, false
	}
	full := filepath.Join(c.checkout, filepath.FromSlash(rel))
	back, err := filepath.Rel(c.checkout, full)
	if err != nil || strings.HasPrefix(back, "..") {
		return nil, false
	}
	info, err := os.Lstat(full)
	if err != nil || info.Mode()&os.ModeSymlink != 0 || !info.Mode().IsRegular() {
		return nil, false
	}
	return info, true
}

// ── words ──

func unwrapRunners(words []string) []string {
	for len(words) > 0 {
		b := baseName(words[0])
		switch {
		case (b == "node" || b == "nodejs") && nodeEntryRunner(words) != nil:
			words = nodeEntryRunner(words)
		case b == "bundle" && len(words) > 1 && words[1] == "exec":
			words = words[2:]
		case (b == "uv" || b == "poetry" || b == "pipenv") && len(words) > 1 && words[1] == "run":
			words = words[2:]
		case b == "command":
			words = words[1:]
		case b == "npx":
			words = words[1:]
		case (b == "pnpm" || b == "yarn") && len(words) > 1 && (words[1] == "exec" || words[1] == "dlx"):
			words = words[2:]
		default:
			return words
		}
	}
	return words
}

// nodeEntryRunner reads `node node_modules/vitest/vitest.mjs run …` and
// `node node_modules/.bin/jest …` as the runner they start, followed by its
// arguments. Node's own flags before the entry are skipped.
func nodeEntryRunner(words []string) []string {
	for i := 1; i < len(words); i++ {
		w := words[i]
		if strings.HasPrefix(w, "-") {
			continue
		}
		if runner := nodeModulesRunner(w); runner != "" {
			return append([]string{runner}, words[i+1:]...)
		}
		return nil
	}
	return nil
}

// nodeModulesRunner names the test runner a node_modules path starts, or "".
func nodeModulesRunner(p string) string {
	p = strings.ReplaceAll(p, "\\", "/")
	at := strings.LastIndex(p, "node_modules/")
	if at < 0 {
		return ""
	}
	rest := p[at+len("node_modules/"):]
	if bin, ok := strings.CutPrefix(rest, ".bin/"); ok {
		name := baseName(bin)
		name = strings.TrimSuffix(strings.TrimSuffix(strings.TrimSuffix(name, ".js"), ".mjs"), ".cjs")
		if testRunnerPackages[name] != "" && !strings.Contains(bin, "/") {
			return testRunnerPackages[name]
		}
		return ""
	}
	pkg, entry, ok := strings.Cut(rest, "/")
	if strings.HasPrefix(pkg, "@") && ok {
		var name string
		name, entry, ok = strings.Cut(entry, "/")
		pkg += "/" + name
	}
	if !ok || entry == "" {
		return ""
	}
	return testRunnerPackages[pkg]
}

// testRunnerPackages maps a package, or its bin name, to the runner it is.
var testRunnerPackages = map[string]string{
	"vitest": "vitest", "jest": "jest", "jest-cli": "jest", "mocha": "mocha", "_mocha": "mocha",
	"@playwright/test": "playwright", "playwright": "playwright", "ava": "ava", "tap": "tap", "uvu": "uvu",
}

func scriptOfCover(words []string) (string, string) {
	if len(words) == 0 {
		return "", ""
	}
	b := baseName(words[0])
	if b == "bun" && len(words) > 1 && words[1] == "test" {
		return "", ""
	}
	if (b == "pnpm" || b == "yarn" || b == "npm") && len(words) > 1 && (words[1] == "exec" || words[1] == "dlx") {
		return "", ""
	}
	return scriptOf(words)
}

func baseName(word string) string {
	b := strings.ToLower(path.Base(strings.ReplaceAll(word, "\\", "/")))
	b = strings.TrimPrefix(b, "./")
	for _, ext := range []string{".exe", ".bat", ".cmd"} {
		b = strings.TrimSuffix(b, ext)
	}
	return b
}

func isEcho(word string) bool {
	b := baseName(word)
	return b == "echo" || b == "printf"
}

func pythonTool(b string) bool {
	return b == "python" || b == "python3" || b == "py" || strings.HasPrefix(b, "python3.")
}

func pythonModule(words []string) bool {
	for i, w := range words {
		if w == "-m" && i+1 < len(words) {
			return words[i+1] == "pytest" || words[i+1] == "unittest"
		}
	}
	return false
}

func nodeTestMode(words []string) bool {
	b := baseName(words[0])
	if b != "node" && b != "nodejs" {
		return false
	}
	for _, w := range words[1:] {
		switch {
		case w == "--":
			return false
		case w == "--test":
			return true
		case strings.HasPrefix(w, "-"):
		default:
			return false
		}
	}
	return false
}

func gradleRunsTests(words []string) bool {
	skip := false
	var tasks []string
	for i := 1; i < len(words); i++ {
		w := words[i]
		switch {
		case w == "-x" || w == "--exclude-task":
			if i+1 < len(words) && taskLeaf(words[i+1]) == "test" {
				skip = true
			}
			i++
		case strings.HasPrefix(w, "-x="):
			if taskLeaf(strings.TrimPrefix(w, "-x=")) == "test" {
				skip = true
			}
		case strings.HasPrefix(w, "-"):
		default:
			tasks = append(tasks, taskLeaf(w))
		}
	}
	if skip {
		return false
	}
	for _, task := range tasks {
		if task == "check" || task == "build" || task == "test" {
			return true
		}
	}
	return false
}

func mavenRunsTests(words []string) bool {
	if mavenSkips(words) {
		return false
	}
	for _, goal := range plainArgs(words[1:]) {
		if cut := strings.LastIndex(goal, ":"); cut >= 0 {
			goal = goal[cut+1:]
		}
		if goal == "verify" || goal == "install" || goal == "package" || goal == "test" {
			return true
		}
	}
	return false
}

func mavenSkips(words []string) bool {
	for _, w := range words {
		if w == "-DskipTests" || w == "-Dmaven.test.skip" {
			return true
		}
		if strings.HasPrefix(w, "-DskipTests=") || strings.HasPrefix(w, "-Dmaven.test.skip=") {
			value := w[strings.Index(w, "=")+1:]
			if !strings.EqualFold(value, "false") {
				return true
			}
		}
	}
	return false
}

func cargoSub(words []string) string {
	for i := 1; i < len(words); i++ {
		w := words[i]
		switch {
		case strings.HasPrefix(w, "+"):
		case w == "--manifest-path" || w == "-p" || w == "--package":
			i++
		case strings.HasPrefix(w, "-"):
		default:
			return w
		}
	}
	return ""
}

func execRunner(words []string) bool {
	rest := words[1:]
	if len(rest) > 0 && (rest[0] == "exec" || rest[0] == "dlx") {
		rest = rest[1:]
	}
	for len(rest) > 0 && (rest[0] == "" || strings.HasPrefix(rest[0], "-")) {
		rest = rest[1:]
	}
	if len(rest) == 0 || vitestList(rest) {
		return false
	}
	switch baseName(rest[0]) {
	case "vitest", "jest", "mocha", "pytest", "phpunit":
		return true
	}
	return false
}

func scriptFile(words []string) string {
	if len(words) == 0 {
		return ""
	}
	b := baseName(words[0])
	switch {
	case b == "node" || b == "nodejs":
		if nodeTestMode(words) {
			return ""
		}
		return nodeScriptFile(words)
	case pythonTool(b):
		if pythonModule(words) {
			return ""
		}
		return firstFile(words[1:])
	case b == "bash" || b == "sh" || b == "dash":
		if len(words) > 1 && words[1] == "-c" {
			return ""
		}
		return firstFile(words[1:])
	default:
		if (strings.HasPrefix(words[0], "./") || strings.Contains(words[0], "/")) && path.Ext(words[0]) != "" {
			return cleanRel(words[0])
		}
	}
	return ""
}

func firstFile(words []string) string {
	for _, w := range words {
		if w == "--" || strings.HasPrefix(w, "-") {
			continue
		}
		rel := cleanRel(w)
		if rel == "" || path.Ext(rel) == "" {
			return ""
		}
		return rel
	}
	return ""
}

func firstPlain(words []string) string {
	for _, w := range words {
		if w != "" && !strings.HasPrefix(w, "-") {
			return w
		}
	}
	return ""
}

func plainArgs(words []string) []string {
	var out []string
	for _, w := range words {
		if w != "" && !strings.HasPrefix(w, "-") {
			out = append(out, w)
		}
	}
	return out
}

func selector(words []string) (value string, pathLike, ok bool) {
	if len(words) == 0 {
		return "", false, false
	}
	b := baseName(words[0])
	for i := 1; i < len(words); i++ {
		w := words[i]
		switch {
		case w == "--filter" || w == "-F" || w == "-w" || w == "--workspace" || w == "--prefix" || w == "--dir" || w == "-C" || w == "--cwd":
			if i+1 >= len(words) {
				return "", false, false
			}
			v := strings.TrimSuffix(words[i+1], "...")
			forced := w == "--prefix" || w == "--dir" || w == "-C" || w == "--cwd"
			return v, forced || pathLikeValue(v), true
		case strings.HasPrefix(w, "--filter=") || strings.HasPrefix(w, "--workspace="):
			v := strings.TrimSuffix(w[strings.Index(w, "=")+1:], "...")
			return v, pathLikeValue(v), true
		case w == "workspace" && b == "yarn":
			if i+1 >= len(words) {
				return "", false, false
			}
			return words[i+1], pathLikeValue(words[i+1]), true
		}
	}
	return "", false, false
}

func pathLikeValue(v string) bool {
	if strings.HasPrefix(v, "@") && !strings.HasPrefix(v, "./") && !strings.HasPrefix(v, "@/") {
		return false
	}
	return strings.Contains(v, "/") || strings.HasPrefix(v, ".")
}

func taskLeaf(task string) string {
	task = strings.ToLower(task)
	if cut := strings.LastIndex(task, ":"); cut >= 0 {
		return task[cut+1:]
	}
	return task
}

func argsHave(words []string, name string) bool {
	for _, w := range words {
		if strings.HasSuffix(baseName(w), name) {
			return true
		}
	}
	return false
}

// goListsTests: -list prints matching test names without running them.
func goListsTests(words []string) bool {
	for _, w := range words {
		flag := strings.TrimPrefix(strings.TrimPrefix(w, "-"), "-")
		if flag != w && (flag == "list" || strings.HasPrefix(flag, "list=")) {
			return true
		}
	}
	return false
}

func wordsContain(words []string, want string) bool {
	for _, w := range words {
		if w == want {
			return true
		}
	}
	return false
}

func directoryOf(file string) string {
	if cut := strings.LastIndex(file, "/"); cut >= 0 {
		return file[:cut]
	}
	return ""
}

func cleanRel(file string) string {
	file = strings.TrimPrefix(path.Clean(strings.ReplaceAll(file, "\\", "/")), "./")
	if file == "" || file == "." || strings.HasPrefix(file, "../") || strings.Contains(file, "..") || path.IsAbs(file) {
		return ""
	}
	return file
}
