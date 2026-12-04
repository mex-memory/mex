package hook

import (
	"bytes"
	"database/sql"
	"encoding/json"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"testing"

	"github.com/mex-memory/mex/native/index"
	"github.com/mex-memory/mex/native/pattern"
)

func runPatternCheck(t *testing.T, req patternCheckRequest) (int, []pattern.Verdict) {
	t.Helper()
	b, _ := json.Marshal(req)
	var out bytes.Buffer
	code := patternCheck(bytes.NewReader(b), &out)
	var reply struct {
		OK      bool              `json:"ok"`
		Results []pattern.Verdict `json:"results"`
	}
	_ = json.Unmarshal(out.Bytes(), &reply)
	return code, reply.Results
}

func TestPatternCheckReadsTheAreaFromTheIndex(t *testing.T) {
	root, mex := t.TempDir(), t.TempDir()
	files := map[string]string{
		"apps/api/a.ts": "import { format } from 'date-fns'\n",
		"apps/api/b.ts": "export const b = 1\n",
		"apps/api/c.ts": "console.log('debug')\nconsole.log('twice')\n",
		"apps/api/d.ts": "console.log('more')\n",
		"apps/api/f.ts": "console.log('again')\n",
		"apps/web/e.ts": "import moment from 'moment'\n",
	}
	for p, text := range files {
		write(t, filepath.Join(root, filepath.FromSlash(p)), text)
	}
	fakeIndex(t, mex, "p1", root, "apps/api/a.ts", []byte(files["apps/api/a.ts"]), nil)
	db, err := sql.Open("sqlite", filepath.Join(index.Directory(mex, "p1"), "c-1.db"))
	if err != nil {
		t.Fatal(err)
	}
	for p, text := range files {
		if p != "apps/api/a.ts" {
			if _, err := db.Exec("INSERT INTO paths VALUES(?,'h','ts',0,?,'1',NULL,?)", p, len(text), filepath.Base(p)); err != nil {
				t.Fatal(err)
			}
		}
	}
	db.Close()

	req := patternCheckRequest{Checkout: root, ProjectID: "p1", RecordDirectory: mex, Scope: []string{"apps/api/**"}, Candidates: []pattern.Candidate{
		// Not in apps/api (only apps/web has it): kept.
		{Type: "anti", Match: "literal", Pattern: "from 'moment'", Objected: "import m from 'moment'", Fixed: "import { format } from 'date-fns'"},
		// Four occurrences across three files in apps/api.
		{Type: "anti", Match: "structural", Pattern: "console.log($$$)", Objected: "console.log(x)", Fixed: "logger.info(x)"},
	}}
	code, got := runPatternCheck(t, req)
	if code != 0 || len(got) != 2 {
		t.Fatalf("code %d, %+v", code, got)
	}
	if !got[0].Keep || got[0].Common || got[0].Files != 5 || got[0].Matched != 0 || got[0].Occurrences != 0 {
		t.Fatalf("moment: %+v", got[0])
	}
	if got[1].Keep || !got[1].Common || got[1].Matched != 3 || got[1].Occurrences != 4 || !strings.Contains(got[1].Reason, "4 occurrences in 3 of 5 scoped files") {
		t.Fatalf("console.log: %+v", got[1])
	}

	// No index for the project: the share is unknown and anti patterns drop.
	req.ProjectID = "p2"
	if _, got := runPatternCheck(t, req); got[0].Keep || !strings.Contains(got[0].Reason, "unknown") {
		t.Fatalf("no index: %+v", got[0])
	}

	req.ProjectID = "p1"
	write(t, filepath.Join(root, "apps", "api", "b.ts"), strings.Repeat("x", patternCheckFileBytes+1))
	if _, got := runPatternCheck(t, req); got[0].Keep || got[0].Common || !strings.Contains(got[0].Reason, "unknown") {
		t.Fatalf("partial scope: %+v", got[0])
	}
}

func TestPatternCheckRejectsBadRequests(t *testing.T) {
	var out bytes.Buffer
	if code := patternCheck(strings.NewReader("{"), &out); code != 2 {
		t.Fatalf("bad JSON: %d", code)
	}
	many := patternCheckRequest{Checkout: t.TempDir(), Candidates: make([]pattern.Candidate, patternCheckMax+1)}
	if code, _ := runPatternCheck(t, many); code != 2 {
		t.Fatalf("too many candidates: %d", code)
	}
}

func TestPatternCheckPinnedBlobs(t *testing.T) {
	root := t.TempDir()
	git := func(input string, args ...string) string {
		t.Helper()
		cmd := exec.Command("git", args...)
		cmd.Dir = root
		cmd.Stdin = strings.NewReader(input)
		out, err := cmd.CombinedOutput()
		if err != nil {
			t.Fatalf("git %s: %v", args[0], err)
		}
		return strings.TrimSpace(string(out))
	}
	git("", "init", "-q")
	code := git("fallback(x)\r\nsafe_fallback(x)\r\n", "hash-object", "-w", "--stdin")
	binary := git("fallback(x)\x00", "hash-object", "-w", "--stdin")
	blobs := []string{code, code, binary}
	req := patternCheckRequest{Checkout: root, PinnedBlobs: &blobs, Scope: []string{"src/**", "**/*.ts"},
		IndexScopeMasks: []uint16{3, 2, 1}, Candidates: []pattern.Candidate{
			{Type: "anti", Match: "literal", Pattern: "fallback(", Objected: "return fallback(x)", Fixed: "return stable(x)"},
			{Type: "anti", Match: "structural", Pattern: "fallback($$$)", Objected: "return fallback(x)", Fixed: "return stable(x)"},
		}}
	exit, got := runPatternCheck(t, req)
	if exit != 0 || len(got) != 2 {
		t.Fatalf("exit %d, %+v", exit, got)
	}
	for i, v := range got {
		if !v.Common || v.Files != 2 || v.Matched != 2 || v.Occurrences != 2 {
			t.Fatalf("candidate %d: %+v", i, v)
		}
	}
	if !slices.Equal(got[0].IndexCounts, []int{2, 4}) || len(got[1].IndexCounts) != 0 {
		t.Fatalf("index baselines: %+v", got)
	}

	// A failed object read invalidates the observed prefix too.
	blobs[1] = strings.Repeat("0", len(code))
	if _, got := runPatternCheck(t, req); got[0].Keep || got[0].Common || got[0].Files != 0 ||
		!strings.Contains(got[0].Reason, "frequency is unknown") || len(got[0].IndexCounts) != 0 {
		t.Fatalf("missing pinned blob: %+v", got[0])
	}
}

func TestLargePinnedBlobPrefilter(t *testing.T) {
	needle := "fallback("
	prefix := strings.Repeat("x", pinnedReadBuffer-3)
	for _, tc := range []struct {
		text             string
		isText, complete bool
	}{
		{prefix + "safeCall(", true, true},
		{prefix + needle, true, false},
		{prefix + needle + "\x00", false, true},
	} {
		isText, complete := readLargeBlob(strings.NewReader(tc.text), int64(len(tc.text)), [][]byte{[]byte(needle)})
		if isText != tc.isText || complete != tc.complete {
			t.Fatalf("text %t, complete %t, want text %t, complete %t", isText, complete, tc.isText, tc.complete)
		}
	}
}
