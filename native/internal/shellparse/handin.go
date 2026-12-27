package shellparse

import "strings"

// HandsIn reports a command that hands work in: a commit, a push, or opening
// a pull or merge request. Chained commands and a leading cd count, because
// Segments already splits them. A dry run does not hand anything in.
//
// A script run by bash -lc, sh -c, or pwsh -Command counts too. Codex often
// wraps the real command that way, and the wrapper itself is not a hand-in.
func HandsIn(command string) bool {
	return handsIn(command, 0)
}

func handsIn(command string, depth int) bool {
	if command == "" || depth > 3 {
		return false
	}
	for _, seg := range Segments(command) {
		words := skipAssign(Words(blankRedirects(seg)))
		if len(words) == 0 {
			continue
		}
		if directHandsIn(words) {
			return true
		}
		// One level of shell only reads the script string. It does not run it.
		if script := inlineShell(words); script != "" && handsIn(script, depth+1) {
			return true
		}
	}
	return false
}

func directHandsIn(words []string) bool {
	prog := strings.TrimSuffix(strings.ToLower(baseName(words[0])), ".exe")
	switch prog {
	case "git":
		sub, args := gitInvocation(words)
		if sub != "commit" && sub != "push" {
			return false
		}
		return !gitDryRun(sub, args)
	case "gh":
		return namedCreate(words[1:], "pr", "create")
	case "glab":
		return namedCreate(words[1:], "mr", "create")
	}
	return false
}

// inlineShell is the script a shell will run from -c or -Command.
// A script file (-File, or bash with no -c) is not read.
func inlineShell(words []string) string {
	if len(words) < 2 {
		return ""
	}
	prog := strings.TrimSuffix(strings.ToLower(baseName(words[0])), ".exe")
	switch prog {
	case "bash", "sh", "zsh", "dash":
		return posixInline(words[1:])
	case "pwsh", "powershell":
		return powershellInline(words[1:])
	case "cmd":
		return cmdInline(words[1:])
	}
	return ""
}

// posixInline returns the command string after -c. Combined flags such as
// -lc still take the next word as that string, which is how bash works.
func posixInline(args []string) string {
	for i := 0; i < len(args); i++ {
		a := args[i]
		if a == "--" || a == "-" || !strings.HasPrefix(a, "-") {
			return ""
		}
		if a == "-c" {
			if i+1 < len(args) {
				return args[i+1]
			}
			return ""
		}
		if strings.HasPrefix(a, "--") {
			switch a {
			case "--login", "--noprofile", "--norc", "--posix", "--restricted", "--verbose", "--debug", "--noediting", "--nologin":
				continue
			case "--rcfile", "--init-file":
				i++
				continue
			default:
				return ""
			}
		}
		cluster := a[1:]
		if cluster == "" {
			return ""
		}
		// -o and -O take a value. A cluster that mixes those with -c is ambiguous.
		if strings.ContainsAny(cluster, "oO") {
			if strings.Contains(cluster, "c") {
				return ""
			}
			i++
			continue
		}
		if strings.Contains(cluster, "c") {
			if i+1 < len(args) {
				return args[i+1]
			}
			return ""
		}
	}
	return ""
}

// powershellInline returns the rest of the line after -Command.
// -File and -EncodedCommand are not an inline script we can read.
func powershellInline(args []string) string {
	for i := 0; i < len(args); i++ {
		a := args[i]
		name, value := a, ""
		if eq := strings.IndexByte(a, '='); eq > 1 && strings.HasPrefix(a, "-") {
			name, value = a[:eq], a[eq+1:]
		}
		switch strings.ToLower(name) {
		case "-command", "-c":
			if value != "" {
				return value
			}
			if i+1 >= len(args) || args[i+1] == "-" {
				return ""
			}
			return strings.Join(args[i+1:], " ")
		case "-file", "-f", "-encodedcommand", "-encodedarguments", "-e", "-ec":
			return ""
		case "-inputformat", "-if", "-outputformat", "-of", "-workingdirectory", "-wd",
			"-configurationname", "-psconsolefile", "-version", "-windowstyle", "-executionpolicy":
			if value == "" {
				i++
			}
		default:
			if !strings.HasPrefix(a, "-") {
				return ""
			}
		}
	}
	return ""
}

func cmdInline(args []string) string {
	for i := 0; i < len(args); i++ {
		switch strings.ToLower(args[i]) {
		case "/c", "/k":
			if i+1 < len(args) {
				return strings.Join(args[i+1:], " ")
			}
			return ""
		}
	}
	return ""
}

func gitDryRun(sub string, args []string) bool {
	for _, arg := range args {
		if arg == "--" {
			break
		}
		if arg == "--dry-run" || arg == "--dry-run=true" {
			return true
		}
		// git push -n is a dry run. git commit -n is --no-verify, which still commits.
		if sub == "push" && arg == "-n" {
			return true
		}
	}
	return false
}

// namedCreate matches `gh pr create` or `glab mr create`, skipping flags.
// A flag we know takes a value consumes the next word. --dry-run does not create.
func namedCreate(args []string, group, action string) bool {
	var plain []string
	for i := 0; i < len(args); i++ {
		arg := args[i]
		if arg == "--" {
			break
		}
		if arg == "--dry-run" || arg == "--dry-run=true" {
			return false
		}
		if strings.HasPrefix(arg, "-") {
			if !strings.Contains(arg, "=") && flagTakesValue(arg) && i+1 < len(args) {
				i++
			}
			continue
		}
		plain = append(plain, strings.ToLower(arg))
	}
	return len(plain) >= 2 && plain[0] == group && plain[1] == action
}

func flagTakesValue(flag string) bool {
	switch flag {
	case "-R", "--repo", "-H", "--hostname", "--jq", "--template", "-t", "--title", "-b", "--body",
		"-F", "--body-file", "-a", "--assignee", "-l", "--label", "-p", "--project", "-m", "--milestone",
		"-B", "--base", "--head", "--reviewer", "--source-branch", "--target-branch":
		return true
	}
	return false
}
