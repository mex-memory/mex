package record

import "testing"

// A next step says where to type the command: in the agent for what MEX
// answers there, in a terminal for everything else.
func TestNextStepSaysWhereToTypeIt(t *testing.T) {
	for in, want := range map[string]string{
		"":                            "type mex what to see more",
		"mex what":                    "type mex what to see more",
		"`mex what`":                  "type mex what to see more",
		"mex resume":                  "type mex resume to turn MEX back on",
		"mex pause":                   "type mex pause to pause MEX here",
		`mex note "x"`:                "type mex note to save a note",
		"mex doctor":                  "run mex doctor in a terminal",
		"`mex doctor`":                "run mex doctor in a terminal",
		"mex status":                  "run mex status in a terminal",
		"mex on":                      "run mex on in a terminal",
		"mex on --all":                "run mex on --all in a terminal",
		"mex upgrade":                 "run mex upgrade in a terminal",
		"mex":                         "run mex in a terminal to turn it on",
		"/clear or /compact":          "type /clear or /compact",
		"run mex brief in a terminal": "run mex brief in a terminal",
	} {
		if got := NextStep(in); got != want {
			t.Errorf("%q: got %q, want %q", in, got, want)
		}
	}
	if PersonTextBudget < 60 {
		t.Fatalf("the usual step leaves only %d bytes for the title", PersonTextBudget)
	}
}
