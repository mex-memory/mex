package delivery

// Generator output in a turn. A file a generator wrote is not an edit the
// tests or CI checks at Stop ask about: the agent changed what it is
// generated from, and that edit is the one checked.
//
// Stop does not send the agent back for a hand-edited generated file or for
// a lockfile. Agents were not seen doing either: the generated-file pitfall
// is a hint at the edit (moments.go), and npm, pnpm and yarn keep the
// lockfile right when the agent installs. See docs/design/delivery.md.

import (
	"strings"

	"github.com/mex-memory/mex/native/internal/shellparse"
	"github.com/mex-memory/mex/native/record"
)

func (c stopCommand) generatedAt(edit record.JournalEntry) bool {
	part := edit.ShellPart
	return part > 0 && part <= len(c.parts) &&
		(generatorCommand(c.parts[part-1].Text) || edit.ShellOutput && c.ranInUnit(part, generatorCommand))
}

func generatorCommand(segment string) bool {
	words := commandWords(shellparse.WithoutRedirects(segment))
	if len(words) == 0 {
		return false
	}
	_, script := scriptOf(words)
	if script == "generate" || script == "codegen" || strings.HasPrefix(script, "generate:") || strings.HasPrefix(script, "codegen:") {
		return true
	}
	switch baseName(words[0]) {
	case "go":
		return len(words) > 1 && words[1] == "generate"
	case "make", "gmake", "just", "task":
		return wordsContain(words[1:], "generate") || wordsContain(words[1:], "codegen")
	case "protoc", "buf":
		return baseName(words[0]) == "protoc" || len(words) > 1 && words[1] == "generate"
	}
	return false
}
