package check

import "strings"

// Earlier CI producers described a local package command as the literal
// workflow invocation. Even an unchanged run digest can pin a different
// package manager. Extract only the commands explicitly attributed to CI
// in these generated sentences, never a separate local recommendation.
func workflowClaims(e *Entry) []string {
	if e.Kind != "procedure" || e.Source.Type != "ci" || !strings.HasPrefix(e.Source.Ref, ".github/workflows/") {
		return nil
	}
	// This regression belongs to generated CI procedures. A shared copy
	// may have its producer stripped, but retains its workflow hashes.
	// Learned or manually supplied obligations have different semantics.
	if e.Source.Producer != "code-facts" {
		if e.Source.Producer != "" || e.pinsSymbols() {
			return nil
		}
		observed := false
		for _, c := range e.Checks {
			if str(c.Target, "file") == e.Source.Ref && (c.Files[e.Source.Ref] != "" || c.Target["checkScript"] == true) {
				observed = true
				break
			}
		}
		if !observed {
			return nil
		}
	}
	// A non-nil empty result still requires context checks for runners
	// such as bash, cargo or pytest, even without a package manager.
	claimed := []string{}
	line := e.OneLine
	switch {
	case strings.HasPrefix(line, "CI runs "), strings.HasPrefix(line, "CI can run "):
		line, _, _ = strings.Cut(line, ". Locally, run ")
	case strings.HasPrefix(line, "After changes in "):
		if _, ci, ok := strings.Cut(line, " locally. CI "); ok {
			line = ci
		} else if !strings.Contains(line, "(CI runs ") && !strings.Contains(line, "(CI can run ") {
			return claimed
		}
	default:
		return claimed
	}
	spans := strings.Split(line, "`")
	for i := 1; i+1 < len(spans); i += 2 {
		span := spans[i]
		// Only the code spans that start with a package manager are commands.
		if tool, _, ok := strings.Cut(span, " "); ok && (tool == "npm" || tool == "pnpm" || tool == "yarn" || tool == "bun") {
			claimed = append(claimed, span)
		}
	}
	return claimed
}

// A run digest cannot see a newly introduced working directory, shell,
// condition or branch filter. Only inspect these gaps after workflow drift.
// A paths-only observation covers its trigger only while there are no
// sibling events or filters that the observation cannot account for.
func workflowTriggerCovered(doc any, keys map[string]bool) bool {
	for _, root := range []string{"/on", "/true"} {
		if keys[root] {
			return true
		}
		value, _ := resolvePointer(doc, root)
		events, _ := value.(map[string]any)
		if len(events) != 1 {
			continue
		}
		for name, raw := range events {
			event := root + "/" + name
			filters, _ := raw.(map[string]any)
			if keys[event] || len(filters) == 1 && keys[event+"/paths"] {
				return true
			}
		}
	}
	return false
}

func workflowStepCovered(doc any, runPath string, keys map[string]bool) bool {
	step := strings.TrimSuffix(runPath, "/run")
	job, _, ok := strings.Cut(step, "/steps/")
	if !ok {
		return false
	}
	// Literal commands do not depend on an env or matrix substitution.
	// Dynamic ones cannot be reconstructed from the scalar digest alone.
	run, _ := resolvePointer(doc, runPath)
	body, _ := run.(string)
	if strings.ContainsAny(body, "$`%") {
		return false
	}
	// success() is the implicit condition. A gated dependency can still
	// disable an otherwise unconditional job. Bound fan-out and cycles.
	queue := []string{step, job}
	for i := 0; i < len(queue); i++ {
		if len(queue) > 18 {
			return false
		}
		value, _ := resolvePointer(doc, queue[i])
		node, _ := value.(map[string]any)
		if node == nil || node["container"] != nil || node["services"] != nil {
			return false
		}
		if condition, present := node["if"]; present && condition != true && condition != "success()" && condition != "${{ success() }}" {
			// The ordinary key evaluator checks the exact saved values.
			// An added filter or unobserved dependency remains uncertain.
			if !keys[queue[i]+"/if"] || node["needs"] != nil && !keys[queue[i]+"/needs"] {
				return false
			}
		}
		if needs, present := node["needs"]; present {
			list, ok := needs.([]any)
			if !ok {
				list = []any{needs}
			}
			if len(list) > 16 {
				return false
			}
			for _, dependency := range list {
				name, _ := dependency.(string)
				if name == "" || strings.ContainsAny(name, "/~") {
					return false
				}
				queue = append(queue, "/jobs/"+name)
			}
		}
	}
	// A step can override the observed job default without changing it.
	for _, field := range []string{"/working-directory", "/shell"} {
		for _, scope := range []string{step, job + "/defaults/run", "/defaults/run"} {
			if _, present := resolvePointer(doc, scope+field); present {
				if !keys[scope+field] {
					return false
				}
				break
			}
		}
	}
	return true
}

// When the original entry pins a step, an unrelated job cannot corroborate
// its text. For trigger-only entries look at run scalars, never YAML comments,
// names, arbitrary substrings, or a package script with no invocation.
func (ev *Evaluator) supportsWorkflowClaims(e *Entry, claims []string) bool {
	data, _, ok := ev.readTarget(e.Source.Ref)
	if !ok {
		return false
	}
	// The old file is unavailable. All step digests must refer to this
	// revision before we can rely on its unrecorded execution context.
	file := ev.files.read(e.Source.Ref)
	keys := make(map[string]bool)
	drift := false
	for _, c := range e.Checks {
		if str(c.Target, "file") != e.Source.Ref {
			continue
		}
		if c.Kind == "key" && c.Role == Complete {
			keys[str(c.Target, "pointer")] = true
		}
		if !drift && !file.same(c.Files[e.Source.Ref]) {
			drift = true
		}
	}
	if !drift && len(claims) == 0 {
		return true
	}
	doc, err := parseConfig(e.Source.Ref, data)
	if err != nil || drift && !workflowTriggerCovered(doc, keys) {
		return false
	}
	runs := make(map[string]bool)
	pinned := false
	for _, c := range e.Checks {
		at := str(c.Target, "pointer")
		if c.Kind != "command" || str(c.Target, "file") != e.Source.Ref || !strings.HasPrefix(at, "/jobs/") || !strings.HasSuffix(at, "/run") {
			continue
		}
		pinned = true
		if drift && !workflowStepCovered(doc, at, keys) {
			return false
		}
		if len(claims) == 0 {
			continue
		}
		step, _ := resolvePointer(doc, at)
		if run, ok := step.(string); ok {
			for _, line := range strings.Split(run, "\n") {
				runs[strings.TrimSpace(line)] = true
			}
		}
	}
	if !pinned && drift {
		return false
	}
	if !pinned {
		root, _ := doc.(map[string]any)
		jobs, _ := root["jobs"].(map[string]any)
		for _, raw := range jobs {
			job, _ := raw.(map[string]any)
			steps, _ := job["steps"].([]any)
			for _, item := range steps {
				step, _ := item.(map[string]any)
				if run, ok := step["run"].(string); ok && job["if"] == nil && step["if"] == nil {
					runs[strings.TrimSpace(run)] = true
				}
			}
		}
	}
	for _, command := range claims {
		if !runs[command] {
			return false
		}
	}
	return true
}
