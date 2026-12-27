package shellparse

import "strings"

// ProvenReadOnly reports that every part of the command only reads, prints
// or changes the shell's own state. A later check can skip git: the command
// cannot have written a repo file. Anything we cannot prove is not read-only.
func ProvenReadOnly(command string) bool {
	// The splitter sees a bounded prefix. A later stage may be missing.
	if len(command) >= maxCommand {
		return false
	}
	if strings.Contains(command, "|") && readSliceOnly(command) {
		return true
	}
	segs := Segments(command)
	if len(segs) == 0 {
		return true
	}
	for _, seg := range segs {
		if !readOnlySegment(seg) {
			return false
		}
	}
	return true
}

// Select-Object with arbitrary arguments can run expressions.
// Trust only the entire two-stage command with a single literal path,
// numeric bounds and a read that the range parser itself recognizes.
func readSliceOnly(command string) bool {
	if strings.Count(command, "|") != 1 || strings.ContainsAny(command, "$`;<>\r\n{}()&@#") {
		return false
	}
	command = strings.TrimSpace(command)
	if !psSelectSlice().MatchString(command) && !psSingleSlice().MatchString(command) {
		return false
	}
	reads, ok := powershellReads(command, "")
	return ok && len(reads) == 1 && (reads[0].Limit > 0 || reads[0].Tail > 0)
}

// TreeMove reports a git command that replaces the worktree from a commit
// or the stash (checkout of a branch, stash pop, merge, reset). The files
// that change are not the agent writing code, so they are not edits. A
// checkout or restore of named paths is the agent putting those files back,
// and is not a tree move. Without a checkout to look at, `git checkout
// <name>` stays a tree move: the name might be a branch. TreeMoveAt checks.
func TreeMove(command string) bool {
	return TreeMoveAt(command, "")
}

// TreeMoveAt is TreeMove with the checkout the command ran in, so a path
// can be told from a branch without running git.
func TreeMoveAt(command, cwd string) bool {
	for _, seg := range Segments(command) {
		words := skipAssign(Words(blankRedirects(seg)))
		if gitTreeMove(words, cwd) {
			return true
		}
	}
	return false
}

func readOnlySegment(seg string) bool {
	if segmentWritesFile(seg) {
		return false
	}
	prog := leadingProgram(seg)
	switch prog {
	case "", "pushd", "popd", "pwd", "true", "false", ":":
		return true
	}
	if isCd(prog) {
		return true
	}
	words := skipAssign(Words(blankRedirects(seg)))
	switch prog {
	case "sed":
		if len(words) == 0 {
			return true
		}
		return !sedInPlace(words[1:])
	case "perl":
		return !perlInPlace(words)
	case "awk":
		return !awkInPlace(words)
	case "git":
		return gitReadOnly(words)
	}
	return readOnlyProgram(prog)
}

func sedInPlace(args []string) bool {
	for _, arg := range args {
		switch {
		case arg == "--":
			return false
		case arg == "--in-place", strings.HasPrefix(arg, "--in-place="), strings.HasPrefix(arg, "-i"):
			return true
		}
	}
	return false
}

func segmentWritesFile(seg string) bool {
	for _, r := range scanRedirects(seg) {
		if !r.literal || isNullTarget(r.target) || badPath(r.target) {
			continue
		}
		if r.fd == 1 || r.both || r.fd == 2 {
			return true
		}
	}
	return false
}

func readOnlyProgram(prog string) bool {
	switch prog {
	case "cat", "type", "get-content", "gc", "head", "tail", "less", "more",
		"grep", "egrep", "fgrep", "rg", "ag", "ack", "findstr", "select-string", "sls",
		"nl", "jq", "ls", "dir", "find", "echo", "printf", "wc", "diff",
		"write-output", "write-host", "basename", "dirname", "realpath", "stat",
		"file", "which", "where", "where.exe", "test", "[", "sleep", "date":
		return true
	}
	return false
}

func perlInPlace(words []string) bool {
	words = skipAssign(words)
	if len(words) == 0 {
		return false
	}
	for _, w := range words[1:] {
		if w == "--" {
			return false
		}
		if w == "-e" || w == "-E" || w == "--expression" {
			continue
		}
		if flagInPlace(w) {
			return true
		}
	}
	return false
}

func flagInPlace(w string) bool {
	if w == "--in-place" || strings.HasPrefix(w, "--in-place=") {
		return true
	}
	if len(w) < 2 || w[0] != '-' || strings.HasPrefix(w, "--") {
		return false
	}
	body := w[1:]
	for i := 0; i < len(body); i++ {
		if body[i] == 'i' {
			return true
		}
		if body[i] == '.' || (body[i] < 'a' || body[i] > 'z') && (body[i] < 'A' || body[i] > 'Z') {
			break
		}
	}
	return false
}

func perlFiles(words []string) []string {
	if !perlInPlace(words) {
		return nil
	}
	var files []string
	skip := false
	for i := 1; i < len(words); i++ {
		w := words[i]
		switch {
		case skip:
			skip = false
		case w == "--":
			return append(files, words[i+1:]...)
		case w == "-e" || w == "-E" || w == "--expression":
			skip = true
		case strings.HasPrefix(w, "-"):
		default:
			files = append(files, w)
		}
	}
	return files
}

func awkInPlace(words []string) bool {
	words = skipAssign(words)
	for i := 1; i < len(words); i++ {
		if words[i] == "-i" && i+1 < len(words) && words[i+1] == "inplace" {
			return true
		}
	}
	return false
}

func awkFiles(words []string) []string {
	if !awkInPlace(words) {
		return nil
	}
	var files []string
	for i := 1; i < len(words); i++ {
		w := words[i]
		switch {
		case w == "--":
			return append(files, words[i+1:]...)
		case w == "-i" || w == "-f" || w == "--file" || w == "-e" || w == "--source" || w == "-v" || w == "--assign" || w == "-F" || w == "--field-separator":
			i++
		case strings.HasPrefix(w, "-"):
		case strings.HasPrefix(w, "{"):
		default:
			files = append(files, w)
		}
	}
	return files
}

func ddOut(words []string) (string, bool) {
	for _, w := range words[1:] {
		if !strings.HasPrefix(w, "of=") {
			continue
		}
		p := strings.Trim(strings.TrimPrefix(w, "of="), `"'`)
		if badPath(p) || !pathLikeFile(p) {
			return "", false
		}
		return p, true
	}
	return "", false
}

func pathLikeFile(p string) bool {
	if oneFile(p) {
		return true
	}
	if p == "" || p == "." || p == ".." || strings.HasSuffix(p, "/") || strings.HasSuffix(p, "\\") {
		return false
	}
	return strings.ContainsAny(p, `/\`)
}

func gitReadOnly(words []string) bool {
	sub, args := gitInvocation(words)
	// Staging a path does not change the worktree, so there is nothing to diff.
	if sub == "restore" && restoreIndexOnly(args) {
		return true
	}
	switch sub {
	case "log", "shortlog", "show", "status", "diff", "grep", "blame", "annotate",
		"ls-files", "ls-tree", "rev-parse", "cat-file", "describe", "reflog",
		"version", "help", "var", "hash-object", "merge-base", "rev-list",
		"name-rev", "symbolic-ref", "check-ignore", "check-attr", "for-each-ref",
		"count-objects", "remote", "fetch", "push", "config", "tag", "branch",
		"diff-tree", "diff-index", "diff-files", "whatchanged", "show-ref", "ls-remote":
		return true
	case "stash":
		return stashIsRead(args)
	}
	return false
}

func gitTreeMove(words []string, cwd string) bool {
	sub, args := gitInvocation(words)
	switch sub {
	case "switch", "reset", "pull", "merge", "rebase", "cherry-pick", "revert", "am", "clean":
		return true
	case "stash":
		return !stashIsRead(args)
	case "checkout":
		// `checkout -- file` puts named files back. A branch checkout
		// replaces the tree. Without `--`, git itself picks: a name that
		// is not a ref, and is a path, restores that path.
		if hasDoubleDash(args) {
			return false
		}
		if checkoutSwitchesBranch(args) {
			return true
		}
		plain := nonOptionArgs(args)
		if len(plain) == 0 {
			return true
		}
		paths, _ := resolveCheckout(cwd, plain)
		return !paths
	}
	return false
}

func stashIsRead(args []string) bool {
	for _, a := range args {
		if a == "--" {
			break
		}
		if strings.HasPrefix(a, "-") {
			continue
		}
		switch a {
		case "list", "show":
			return true
		default:
			return false
		}
	}
	return false
}

func hasDoubleDash(args []string) bool {
	for _, a := range args {
		if a == "--" {
			return true
		}
	}
	return false
}

func gitInvocation(words []string) (sub string, args []string) {
	words = skipAssign(words)
	if len(words) == 0 {
		return "", nil
	}
	prog := strings.TrimSuffix(strings.ToLower(baseName(words[0])), ".exe")
	if prog != "git" {
		return "", nil
	}
	for i := 1; i < len(words); i++ {
		w := words[i]
		if w == "--" {
			return "", nil
		}
		if gitGlobalTakesValue(w) {
			i++
			continue
		}
		if strings.HasPrefix(w, "-") {
			continue
		}
		return strings.ToLower(w), words[i+1:]
	}
	return "", nil
}

func gitGlobalTakesValue(w string) bool {
	switch w {
	case "-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix":
		return true
	}
	return false
}

func gitWorktreeWrites(words []string, cwd string) []Write {
	sub, args := gitInvocation(words)
	var paths []string
	switch sub {
	case "checkout":
		if hasDoubleDash(args) {
			paths = afterDoubleDash(args)
		} else if !checkoutSwitchesBranch(args) {
			if _, files := resolveCheckout(cwd, nonOptionArgs(args)); len(files) > 0 {
				paths = files
			}
		}
	case "restore":
		if restoreIndexOnly(args) {
			return nil
		}
		if hasDoubleDash(args) {
			paths = afterDoubleDash(args)
		} else {
			paths = nonOptionArgs(args)
		}
	default:
		return nil
	}
	var out []Write
	for _, p := range paths {
		if badPath(p) || !pathLikeFile(p) {
			continue
		}
		out = append(out, Write{Path: Resolve(cwd, p)})
	}
	return out
}

func afterDoubleDash(args []string) []string {
	for i, a := range args {
		if a == "--" {
			return args[i+1:]
		}
	}
	return nil
}

func nonOptionArgs(args []string) []string {
	var out []string
	for _, a := range args {
		if a == "--" {
			continue
		}
		if strings.HasPrefix(a, "-") {
			continue
		}
		out = append(out, a)
	}
	return out
}

func restoreIndexOnly(args []string) bool {
	staged, worktree := false, false
	for _, a := range args {
		switch a {
		case "--staged", "--cached":
			staged = true
		case "--worktree":
			worktree = true
		}
	}
	return staged && !worktree
}
