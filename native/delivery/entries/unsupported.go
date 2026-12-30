package entries

import (
	"crypto/sha256"
	"encoding/hex"
)

// CodeFactID is the producer id for a code-facts proposal key: mx_fact plus
// the first 32 lowercase SHA-256 hex digits of the UTF-8 key.
func CodeFactID(key string) string {
	sum := sha256.Sum256([]byte(key))
	return "mx_fact" + hex.EncodeToString(sum[:])[:32]
}

func codeFactID(id string) bool {
	if len(id) != 7+32 || id[:7] != "mx_fact" {
		return false
	}
	for i := 7; i < len(id); i++ {
		c := id[i]
		if c < '0' || (c > '9' && (c < 'a' || c > 'f')) {
			return false
		}
	}
	return true
}

func automaticCodeFact(id, evidence string, source Source) bool {
	if source.Type == "person" || evidence == "person" {
		return false
	}
	if source.Producer != "" && source.Producer != "code-facts" {
		return false
	}
	if source.Producer == "" && !codeFactID(id) {
		return false
	}
	return evidence == "mined"
}

func followMatch(id, kind string, source Source, when []Trigger) bool {
	if kind != "procedure" || source.Type != "docs" || len(when) == 0 {
		return false
	}
	for _, trigger := range when {
		if trigger.Type == "file" && trigger.Pattern != "" && id == CodeFactID("follow\n"+source.Ref+"\n"+trigger.Pattern) {
			return true
		}
	}
	return false
}

func historyMatch(id, kind string, source Source) bool {
	return kind == "pitfall" && source.Type == "mined" && id == CodeFactID("generated\nhistory\n"+source.Ref)
}

// UnsupportedCodeFact reports an old automatic docs follow-up or history-only
// generated pitfall. Identity is the producer id of the original proposal key,
// plus compatible mined evidence, kind, and any matching file trigger. Person
// edits, changeset config, explicit generated markers, and unrelated same-target
// claims stay.
func UnsupportedCodeFact(id, kind, evidence string, source Source, when []Trigger) bool {
	return automaticCodeFact(id, evidence, source) && (followMatch(id, kind, source, when) || historyMatch(id, kind, source))
}

// Unsupported reports whether this entry is an old automatic code-fact
// that delivery, check and retrieval must withhold at read time.
func (e *Entry) Unsupported() bool {
	return e != nil && UnsupportedCodeFact(e.ID, e.Kind, e.Evidence, e.Source, e.When)
}
