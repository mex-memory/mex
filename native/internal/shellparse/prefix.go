package shellparse

import "strings"

// ReadPrefix checks the sole result of Reads. Offset zero alone cannot
// identify a file prefix: searches and filtered pipelines use it too.
func ReadPrefix(command string, r Read) bool {
	if len(command) >= maxCommand || r.Tail != 0 || (r.Offset != 0 && r.Offset != 1) {
		return false
	}
	command = strings.TrimSpace(command)
	if strings.Contains(command, "|") {
		if readSliceOnly(command) {
			return r.Offset == 1
		}
		// Only cat preserves the text. nl prepends line numbers.
		m := numberedSlice().FindStringSubmatch(command)
		return m != nil && strings.HasPrefix(command, "cat") && m[2] == "1" &&
			!strings.ContainsAny(m[1], ";|&<>(){}") && !strings.HasPrefix(unquote(m[1]), "-") && psLiteralPath(unquote(m[1]))
	}
	command = strings.TrimSuffix(strings.TrimSuffix(command, " 2>/dev/null"), " 2>$null")
	if m := psIndexed().FindStringSubmatch(command); m != nil && r.Offset == 1 {
		command = m[1]
	}
	if strings.ContainsAny(command, "$`;<>(){}&\r\n") {
		return false
	}
	words := Words(command)
	if len(words) < 2 {
		return false
	}
	prog, args := words[0], words[1:]
	// Reads already validated the supported counts and ranges. Require
	// one literal path, without extra options that can project the output.
	if psReader().MatchString(prog) && psReadVerb(command) {
		var file string
		for i := 0; i < len(args); i++ {
			arg := args[i]
			switch {
			case psPath().MatchString(arg), strings.EqualFold(arg, "-Raw"):
				continue
			case psCount().MatchString(arg), strings.EqualFold(arg, "-Encoding"):
				i++
			default:
				if file != "" || strings.Contains(arg, ",") || strings.HasPrefix(arg, "@") || strings.HasPrefix(arg, "-") {
					return false
				}
				file = arg
			}
		}
		return psLiteralPath(file)
	}
	switch prog {
	case "cat", "more", "less":
	case "head":
		if len(args) >= 2 && args[0] == "-n" {
			args = args[2:]
		} else if dashNumber().MatchString(args[0]) || strings.HasPrefix(args[0], "--lines=") {
			args = args[1:]
		}
	case "sed":
		if len(args) < 3 || args[0] != "-n" || r.Offset != 1 {
			return false
		}
		args = args[2:]
	default:
		return false
	}
	if len(args) == 2 && args[0] == "--" {
		args = args[1:]
	}
	return len(args) == 1 && !strings.HasPrefix(args[0], "-") && psLiteralPath(args[0])
}
