package record

import "strings"

// NextStep is the end of a line a person reads: what to do, and where. A
// person line used to end in a bare command, and people didn't know where to
// type it. The commands MEX answers inside the agent (mex what, mex pause,
// mex resume, mex note) and the agent's own slash commands are typed there;
// every other command runs in a terminal. A step that already says what to do
// is kept.
func NextStep(next string) string {
	cmd := strings.Join(strings.Fields(strings.ReplaceAll(next, "`", "")), " ")
	switch {
	case cmd == "" || cmd == "mex what":
		return "type mex what to see more"
	case cmd == "mex resume":
		return "type mex resume to turn MEX back on"
	case cmd == "mex pause":
		return "type mex pause to pause MEX here"
	case cmd == "mex note" || strings.HasPrefix(cmd, "mex note "):
		return "type mex note to save a note"
	case cmd == "mex":
		return "run mex in a terminal to turn it on"
	case strings.HasPrefix(cmd, "type ") || strings.HasPrefix(cmd, "run "):
		return cmd
	case strings.HasPrefix(cmd, "/"):
		return "type " + cmd
	}
	return RunInTerminal(cmd)
}

// RunInTerminal is the step for a command a person runs in a terminal, also
// one they could type in the agent (mex what in a terminal lists more).
func RunInTerminal(cmd string) string { return "run " + cmd + " in a terminal" }

// PersonTextBudget is the room, in bytes, a person line ending in the usual
// next step leaves for what happened: the row stays under 120 bytes.
var PersonTextBudget = 119 - len("MEX · ") - len(" · ") - len(NextStep(""))
