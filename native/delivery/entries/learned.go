package entries

import "strings"

// LearnedID identifies older learned entries and their judge rewrites.
func LearnedID(id string) bool {
	return strings.HasPrefix(id, "mx_deep")
}

func (e *Entry) Learned() bool {
	return e.Source.Producer == "learn-deeper" || LearnedID(e.ID)
}

// ReviewQualifier distinguishes historical review guidance from a
// behavioral check. Keep this in the rendered text, not the saved claim.
func (e *Entry) ReviewQualifier() string {
	if !e.Learned() || e.Source.Type != "review" || e.RecentDecision() {
		return ""
	}
	scope := false
	for _, c := range e.Checks {
		switch c.Kind {
		case "scope":
			scope = true
		case "pattern":
			if c.Role != "supporting" || c.Target["match"] != "literal" || c.Target["expect"] != "exact" {
				return ""
			}
		case "source":
			if url, _ := c.Target["url"].(string); url == "" {
				return ""
			}
		default:
			return ""
		}
	}
	if !scope {
		return ""
	}
	return "Review guidance (behavior unverified): "
}

func (e *Entry) LearnedTrial() bool {
	return e.Learned() && strings.HasPrefix(e.Source.Label, "Learned, trial. ")
}

// PackageNotice remains a locator when a user confirms the trial.
func (e *Entry) PackageNotice() bool {
	return e.Kind == "rule" && e.Source.PackageNotice(e.ID)
}

// Match the reserved label in knowledge/folder-mirror.ts. A general
// co-change rule does not imply a one-to-one mapping between two files.
func (e *Entry) FolderMirror() bool {
	return e.Kind == "rule" && e.Source.Producer == "learn-deeper" && e.Source.Type == "mined" &&
		strings.HasPrefix(strings.TrimPrefix(e.Source.Label, "Learned, trial. "), "Mined folder mirrors ") &&
		len(e.Scope) == 2
}

func (s Source) PackageNotice(id string) bool {
	return s.Type == "docs" && s.Model == nil && s.Learned(id) &&
		strings.TrimPrefix(s.Label, "Learned, trial. ") == "Package migration notice"
}
