package hook

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestCheckRunRecordBatch(t *testing.T) {
	root := t.TempDir()
	if err := os.WriteFile(filepath.Join(root, "package.json"), []byte(`{"scripts":{"test":"vitest run"}}`), 0o644); err != nil {
		t.Fatal(err)
	}
	req := map[string]any{"action": "record-batch", "checkout": root, "items": []map[string]any{
		{"kind": "key", "role": "complete", "target": map[string]any{"file": "package.json", "pointer": "/scripts/test"}},
		{"kind": "command", "role": "supporting", "target": map[string]any{"run": "npm run test", "file": "package.json", "pointer": "/scripts/test"}},
		{"kind": "key", "role": "complete", "target": map[string]any{"file": "package.json", "pointer": "/scripts/lint"}},
	}}
	body, _ := json.Marshal(req)
	var out bytes.Buffer
	if code := checkRun(bytes.NewReader(body), &out); code != 0 {
		t.Fatalf("exit %d: %s", code, out.String())
	}
	var reply struct {
		OK      bool `json:"ok"`
		Results []struct {
			OK    bool            `json:"ok"`
			Check json.RawMessage `json:"check"`
			Error string          `json:"error"`
		} `json:"results"`
	}
	if err := json.Unmarshal(out.Bytes(), &reply); err != nil || !reply.OK || len(reply.Results) != 3 {
		t.Fatalf("reply %s", out.String())
	}
	if !reply.Results[0].OK || !strings.Contains(string(reply.Results[0].Check), `"value":"vitest run"`) {
		t.Fatalf("key result %+v", reply.Results[0])
	}
	if !reply.Results[1].OK || !strings.Contains(string(reply.Results[1].Check), `"exists":true`) {
		t.Fatalf("command result %+v", reply.Results[1])
	}
	if reply.Results[2].OK || !strings.Contains(reply.Results[2].Error, "has no /scripts/lint") {
		t.Fatalf("missing key result %+v", reply.Results[2])
	}
}

func TestCheckRunRecordBatchBound(t *testing.T) {
	items := make([]map[string]any, maxRecordItems+1)
	for i := range items {
		items[i] = map[string]any{"kind": "key", "role": "complete", "target": map[string]any{}}
	}
	body, _ := json.Marshal(map[string]any{"action": "record-batch", "checkout": t.TempDir(), "items": items})
	var out bytes.Buffer
	if code := checkRun(bytes.NewReader(body), &out); code != 2 || !strings.Contains(out.String(), "too many items") {
		t.Fatalf("exit %d: %s", code, out.String())
	}
}

// A stored evaluation creates hooks.db on first use. A store that can't be
// opened still runs the checks and says plainly that nothing was stored.
func TestCheckRunStoredEvaluate(t *testing.T) {
	root, records := t.TempDir(), t.TempDir()
	evaluate := func() (int, string) {
		body, _ := json.Marshal(map[string]any{"action": "evaluate", "checkout": root, "project_id": "p", "mex_home": t.TempDir(), "record_directory": records, "store": true})
		var out bytes.Buffer
		code := checkRun(bytes.NewReader(body), &out)
		return code, out.String()
	}
	if code, out := evaluate(); code != 0 || !strings.Contains(out, `"stored":true`) {
		t.Fatalf("first stored evaluate: exit %d: %s", code, out)
	}
	if _, err := os.Stat(filepath.Join(records, "hooks.db")); err != nil {
		t.Fatal(err)
	}
	records = t.TempDir()
	if err := os.Mkdir(filepath.Join(records, "hooks.db"), 0o700); err != nil {
		t.Fatal(err)
	}
	if code, out := evaluate(); code != 0 || !strings.Contains(out, `"stored":false`) {
		t.Fatalf("unopenable store: exit %d: %s", code, out)
	}
}

func TestCheckRunIncrementalTracksInputsButExplicitChecksAlwaysRun(t *testing.T) {
	root, home, records := t.TempDir(), t.TempDir(), t.TempDir()
	dir := filepath.Join(home, "projects", "p", "notes")
	if err := os.MkdirAll(dir, 0o700); err != nil {
		t.Fatal(err)
	}
	const note = `---
mex: {"id":"mx_config1","kind":"fact","scope":["config.json"],"source":{"type":"docs","ref":"config.json"},"evidence":"docs","one_line":"Use port 3000.","checks":[{"kind":"key","role":"complete","target":{"file":"config.json","pointer":"/port"},"saw":{"value":3000},"files":{}}],"status":"active","created":"2026-11-14"}
---
Use port 3000.
`
	if err := os.WriteFile(filepath.Join(dir, "mx_config1.md"), []byte(note), 0o600); err != nil {
		t.Fatal(err)
	}
	write := func(data string) {
		if err := os.WriteFile(filepath.Join(root, "config.json"), []byte(data), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	run := func(incremental bool, want string, reused int) {
		t.Helper()
		body, _ := json.Marshal(map[string]any{"action": "evaluate", "checkout": root, "project_id": "p", "mex_home": home, "record_directory": records, "store": true, "incremental": incremental})
		var out bytes.Buffer
		var reply struct {
			Stored bool
			Reused int
			Counts map[string]int
		}
		if code := checkRun(bytes.NewReader(body), &out); code != 0 || json.Unmarshal(out.Bytes(), &reply) != nil || !reply.Stored || reply.Reused != reused || reply.Counts[want] != 1 {
			t.Fatalf("incremental=%v, want %s, reused=%d: %s", incremental, want, reused, out.String())
		}
	}
	write(`{"port":3000}`)
	run(true, "held", 0)
	run(true, "held", 1)
	run(false, "held", 0)
	write(`{"port":4000}`)
	run(true, "broken", 0)
}
