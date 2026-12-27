package check

import (
	"maps"
	"slices"
	"strconv"
	"strings"
)

var packageRun = lazy(`^(npm|pnpm|yarn|bun) run ([a-zA-Z0-9][a-zA-Z0-9:_-]*)$`)
var workflowRunPath = lazy(`^(/jobs/[A-Za-z_][A-Za-z0-9_-]*/steps)/(0|[1-9][0-9]?)/run$`)

// A generated CI procedure can lose its proof just because another check
// was inserted before its step. Recover only the single-command form. A
// second step, directory, filter or other pin needs its own proof.
func (ev *Evaluator) shiftedWorkflow(e *Entry, claims []string) *Entry {
	if len(claims) != 1 || len(e.Checks) != 3 || e.Status != "active" || !setupOwned(e.Source, e.ID, "code-facts", "mx_fact") {
		return e
	}
	trigger, script, step := e.Checks[0], e.Checks[1], e.Checks[2]
	file, run := e.Source.Ref, claims[0]
	digest := step.Files[file]
	if trigger.Kind != "key" || trigger.Role != Complete || str(trigger.Target, "file") != file || str(trigger.Target, "pointer") != "/on" ||
		digest == "" || trigger.Files[file] != digest || script.Role != Supporting || step.Role != Complete {
		return e
	}
	for _, c := range e.Checks[1:] {
		if c.Kind != "command" || str(c.Target, "run") != run || c.Target["checkScript"] != true || c.Saw["exists"] != true || str(c.Saw, "hash") == "" {
			return e
		}
	}
	cmd := packageRun().FindStringSubmatch(run)
	at := workflowRunPath().FindStringSubmatch(str(step.Target, "pointer"))
	if cmd == nil || at == nil || script.Files["package.json"] == "" || str(script.Target, "file") != "package.json" || str(script.Target, "pointer") != "/scripts/"+cmd[2] ||
		str(step.Target, "file") != file || str(step.Saw, "hash") != hashBytes([]byte(run)) {
		return e
	}
	read := ev.files.read(file)
	if read.err != nil || len(read.data) > 64<<10 || read.same(digest) || ev.overdue() {
		return e
	}
	doc, err := parseConfig(file, read.data)
	if err != nil {
		return e
	}
	raw, _ := resolvePointer(doc, at[1])
	steps, _ := raw.([]any)
	i, _ := strconv.Atoi(at[2])
	if i+1 >= len(steps) {
		return e
	}
	extra, _ := steps[i].(map[string]any)
	moved, _ := steps[i+1].(map[string]any)
	inserted := str(extra, "run")
	add := packageRun().FindStringSubmatch(inserted)
	if len(extra) != 1 || add == nil || add[1] != cmd[1] || len(moved) != 1 || str(moved, "run") != run {
		return e
	}
	for j, item := range steps {
		node, _ := item.(map[string]any)
		for _, line := range strings.Split(str(node, "run"), "\n") {
			if j != i+1 && strings.Join(strings.Fields(line), " ") == run {
				return e
			}
		}
	}
	if ev.run(trigger).Status != Pass || !ev.simpleValidation(add[2], cmd[2], str(script.Saw, "hash")) ||
		!originalWorkflow(file, read.data, inserted, digest, at[0], run) {
		return e
	}
	// Keep every saved observation, including the original workflow hash.
	// The ordinary trigger, command, context and setup checks still decide.
	copyEntry := *e
	copyEntry.Checks = slices.Clone(e.Checks)
	copyEntry.Checks[2].Target = maps.Clone(step.Target)
	copyEntry.Checks[2].Target["pointer"] = at[1] + "/" + strconv.Itoa(i+1) + "/run"
	return &copyEntry
}

// A script name like "check" is not evidence of what a step runs. Only
// admit simple validation commands without lifecycle hooks in the same
// manifest already tracked by the supporting check.
func (ev *Evaluator) simpleValidation(name, target, digest string) bool {
	manifest := ev.files.read("package.json")
	if manifest.err != nil || len(manifest.data) > 256<<10 {
		return false
	}
	doc, err := parseConfig("package.json", manifest.data)
	if err != nil {
		return false
	}
	raw, _ := resolvePointer(doc, "/scripts")
	scripts, _ := raw.(map[string]any)
	body := str(scripts, target)
	if strings.TrimSpace(body) == "" || hashBytes([]byte(body)) != digest {
		return false
	}
	for _, task := range []string{name, target} {
		if scripts["pre"+task] != nil || scripts["post"+task] != nil {
			return false
		}
	}
	switch str(scripts, name) {
	case "tsc --noEmit", "eslint .", "prettier --check .":
		return true
	}
	return false
}

// Removing exactly one bare step must reproduce the entire saved file
// (including the original invocation at its original pointer).
func originalWorkflow(file string, data []byte, added, digest, at, run string) bool {
	lines := strings.SplitAfter(string(data), "\n")
	found := -1
	for i, line := range lines {
		if strings.TrimSpace(line) == "- run: "+added {
			if found >= 0 {
				return false
			}
			found = i
		}
	}
	if found < 0 {
		return false
	}
	lines[found] = ""
	old := fileRead{data: []byte(strings.Join(lines, ""))}
	if !old.same(digest) {
		return false
	}
	doc, err := parseConfig(file, old.data)
	if err != nil {
		return false
	}
	before, _ := resolvePointer(doc, at)
	return before == run
}
