package delivery

import (
	"github.com/mex-memory/mex/native/internal/contract"
	"testing"
)

func TestReadDisplayEvidence(t *testing.T) {
	const code = "test('delay', () => {\n\tassert(wait);\n});"
	const display = "7\ttest('delay', () => {\n8\t\tassert(wait);\n9\t});"
	for _, tc := range []struct{ name, raw, want string }{
		{"confirmed", display, code},
		{"plain", code, code},
		{"wrong-offset", "1\ttext\n2\ttext", "1\ttext\n2\ttext"},
		{"skipped", "7\ttext\n9\ttext", "7\ttext\n9\ttext"},
		{"not-tab", "7 text\n8 text", "7 text\n8 text"},
		{"one", "7\tonly", "7\tonly"},
		{"too-long", "7\ta\n8\tb\n9\tc\n10\td", "7\ta\n8\tb\n9\tc\n10\td"},
		{"mixed", "7\ttext\n8\ttext\nsuffix", "7\ttext\n8\ttext\nsuffix"},
	} {
		out := &contract.ToolOutput{OK: true, Text: tc.raw}
		v := toolView{name: contract.ToolRead, start: 7, end: 9, numberedBatch: true, output: out}
		if got := v.sourceText(8192); got != tc.want || out.Text != tc.raw {
			t.Errorf("%s: %q", tc.name, got)
		}
		v.numberedBatch = false
		if v.sourceText(8192) != tc.raw {
			t.Errorf("%s stripped a non-batch", tc.name)
		}
	}
	v := toolView{name: contract.ToolRead, rel: "test.js", numberedBatch: true, start: 7, end: 9, output: &contract.ToolOutput{Text: display, OK: true}}
	if !readsTest(v, "wait") {
		t.Fatal("test declaration lost to a line prefix")
	}
	if v.sourceText(len(display)-4) != "test('delay', () => {\n\tassert(wait);" {
		t.Fatal("truncated numbered line treated as source")
	}
	v.numberedBatch = false
	if readsTest(v, "wait") {
		t.Fatal("inferred numbers on an unmarked read")
	}
}
