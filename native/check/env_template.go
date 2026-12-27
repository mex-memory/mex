package check

import (
	"path"
	"strings"
)

// oldEnvTemplate recognizes the line Setup used to write for a tracked env
// template: that it is copied to a sibling .env which local runs read. The
// template never proved either, and its unchanged hash cannot confirm them.
// Only that exact generated line matches, never a person's note or an edit.
func oldEnvTemplate(e *Entry) bool {
	if e.Kind != "recipe" || e.Source.Type != "mined" ||
		e.Source.Producer != "code-facts" && (e.Source.Producer != "" || !strings.HasPrefix(e.ID, "mx_fact")) {
		return false
	}
	file := e.Source.Ref
	dir, name := path.Split(file)
	if name != ".env.example" && name != ".env.sample" {
		return false
	}
	prefix := "Copy `" + file + "` to `" + dir + ".env`; local runs read "
	if !strings.HasPrefix(e.OneLine, prefix) {
		return false
	}
	count, rest, _ := strings.Cut(e.OneLine[len(prefix):], " ")
	if count == "1" {
		return rest == "variable from it."
	}
	return count != "" && strings.Trim(count, "0123456789,") == "" && rest == "variables from it."
}

// An older destination can be retained if the package's own instructions
// explicitly prescribe it. Never open the destination or evaluate a shell.
// A conventional name, prose example or a different package isn't evidence.
func (ev *Evaluator) confirmsEnvCopy(file string) bool {
	dir, name := path.Split(file)
	doc := ev.boundedEvidence(dir + "README.md")
	if doc.err != nil {
		return false
	}
	found := false
	for _, line := range strings.Split(string(doc.data), "\n") {
		line = strings.TrimSpace(line)
		inline := false
		if i, rest, ok := strings.Cut(line, ". "); ok && i != "" && strings.Trim(i, "0123456789") == "" {
			line = rest
		}
		if strings.HasPrefix(line, "`") {
			command, _, closed := strings.Cut(line[1:], "`")
			if !closed {
				continue
			}
			line, inline = command, true
		}
		fields := strings.Fields(line)
		if len(fields) < 3 || fields[0] != "cp" || (fields[1] != file && fields[1] != name) {
			continue
		}
		if len(fields) > 3 && (inline || !strings.HasPrefix(fields[3], "#")) {
			return false
		}
		if fields[1] == name && fields[2] == ".env" || fields[1] == file && fields[2] == dir+".env" {
			found = true
		} else {
			return false
		}
	}
	return found
}
