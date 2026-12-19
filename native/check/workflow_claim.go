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
	line := e.OneLine
	switch {
	case strings.HasPrefix(line, "CI runs "):
		line, _, _ = strings.Cut(line, ". Locally, run ")
	case strings.HasPrefix(line, "After changes in "):
		if _, ci, ok := strings.Cut(line, " locally. CI runs "); ok {
			line = ci
		} else if !strings.Contains(line, "(CI runs ") {
			return nil
		}
	default:
		return nil
	}
	var claimed []string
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

// When the original entry pins a step, an unrelated job cannot corroborate
// its text. For trigger-only entries look at run scalars, never YAML comments,
// names, arbitrary substrings, or a package script with no invocation.
func (ev *Evaluator) supportsWorkflowClaims(e *Entry, claims []string) bool {
	data, _, ok := ev.readTarget(e.Source.Ref)
	if !ok {
		return false
	}
	doc, err := parseConfig(e.Source.Ref, data)
	if err != nil {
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
		step, _ := resolvePointer(doc, at)
		if run, ok := step.(string); ok {
			for _, line := range strings.Split(run, "\n") {
				runs[strings.TrimSpace(line)] = true
			}
		}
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
