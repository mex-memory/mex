package shellparse

import "strings"

// Pipeline reports whether a part starts with a pipe from the previous part.
func (p Part) Pipeline() bool { return p.Before == "|" || p.Before == "|&" }

const (
	canPass = 1 << iota
	canFail
	unknownStatus = canPass | canFail
)

// PartStatus records what is possible given the shell result and the
// command's operators. A skipped check does not count as a passing check.
type PartStatus struct {
	Unit      int
	Ran       bool
	CouldPass bool
}

// PartStatuses tracks the possible last statuses through an AND/OR list. A
// pipeline is one unit: its aggregate status alone can't tell which stage
// failed. A runner verdict, when attributable, describes just its stage.
// runner is the signed, one-based index of the part (+ pass, - fail).
func PartStatuses(parts []Part, exit *int, runners ...int) []PartStatus {
	verdicts := make(map[int]int, len(runners))
	for _, runner := range runners {
		if runner > 0 {
			verdicts[runner-1] = canPass
		} else if runner < 0 {
			verdicts[-(runner + 1)] = canFail
		}
	}
	type unit struct {
		start, end int
		run, skip  int
		status     int
	}
	var units []unit
	for i, p := range parts {
		if p.Pipeline() && len(units) != 0 {
			u := &units[len(units)-1]
			u.end, u.status = i+1, unknownStatus
			if verdicts[i] != 0 {
				u.skip = 0
			}
			continue
		}
		u := unit{start: i, end: i + 1, run: unknownStatus, status: unknownStatus}
		switch p.Before {
		case "&&":
			u.run, u.skip = canPass, canFail
		case "||":
			u.run, u.skip = canFail, canPass
		}
		switch {
		case verdicts[i] == canPass, p.Text == "true", p.Text == ":":
			u.status = canPass
		case verdicts[i] == canFail, p.Text == "false":
			u.status = canFail
		}
		if verdicts[i] != 0 {
			u.skip = 0
		}
		units = append(units, u)
	}
	possible := make([]int, len(units)+1)
	possible[0] = unknownStatus
	for i, u := range units {
		input := possible[i]
		possible[i+1] = input & u.skip
		if input&u.run != 0 {
			possible[i+1] |= u.status
		}
	}
	want := unknownStatus
	if exit != nil {
		want = canPass
		if *exit != 0 {
			want = canFail
		}
	}
	// If runner evidence disagrees with a host result, preserve the runner
	// status and treat the host result as unknown.
	if possible[len(units)]&want == 0 {
		want = unknownStatus
	}
	result := make([]PartStatus, len(parts))
	for i := len(units) - 1; i >= 0; i-- {
		u := units[i]
		ran := want&u.status != 0 && possible[i]&u.run != 0
		for j := u.start; j < u.end; j++ {
			pass := ran && verdicts[j] != canFail
			if u.end-u.start == 1 {
				pass = pass && want&u.status&canPass != 0
			}
			result[j] = PartStatus{Unit: i, Ran: ran, CouldPass: pass}
		}
		prev := want & u.skip
		if ran {
			prev |= u.run
		}
		want = prev
	}
	return result
}

// CheckLike identifies common check invocations whose redirected output is a
// transcript of the check. This only classifies capture, never CI coverage.
func CheckLike(text string) bool {
	words := InvocationWords(text)
	for len(words) > 1 {
		switch strings.ToLower(baseName(words[0])) {
		case "npx", "command":
			words = words[1:]
		case "bundle":
			if words[1] != "exec" {
				return false
			}
			words = words[2:]
		default:
			goto program
		}
	}
program:
	if len(words) == 0 {
		return false
	}
	switch strings.TrimSuffix(strings.ToLower(baseName(words[0])), ".exe") {
	case "vitest", "jest", "pytest", "rspec", "phpunit", "tsc", "eslint":
		return true
	case "npm", "pnpm", "yarn", "bun", "go", "cargo", "dotnet", "make", "mvn", "mvnw", "gradle", "gradlew", "composer", "rake", "node":
		for _, w := range words[1:] {
			switch w {
			case "test", "tests", "check", "typecheck", "lint", "verify", "--test":
				return true
			}
		}
	}
	return false
}

// InvocationWords returns the program and arguments without shell assignments
// or output redirections.
func InvocationWords(text string) []string {
	return skipAssign(Words(WithoutRedirects(text)))
}
