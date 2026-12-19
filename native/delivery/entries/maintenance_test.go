package entries

import (
	"strings"
	"testing"
)

func TestScriptProofCodec(t *testing.T) {
	for _, tc := range []struct {
		name         string
		flag, digest any
		exists       bool
		pointer      string
		valid        bool
	}{
		{"legacy", nil, nil, true, "/scripts/test", true},
		{"pinned", true, "sha256:" + strings.Repeat("a", 64), true, "/scripts/test", true},
		{"empty pointer", true, "sha256:" + strings.Repeat("a", 64), true, "", false},
		{"missing digest", true, nil, true, "/scripts/test", false},
		{"bad digest", true, "abc", true, "/scripts/test", false},
		{"implicit digest", nil, "sha256:" + strings.Repeat("a", 64), true, "/scripts/test", false},
		{"false flag", false, "sha256:" + strings.Repeat("a", 64), true, "/scripts/test", false},
		{"missing script", true, "sha256:" + strings.Repeat("a", 64), false, "/scripts/test", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			target := map[string]any{"run": "npm run test", "file": "package.json", "pointer": tc.pointer}
			saw := map[string]any{"exists": tc.exists}
			if tc.flag != nil {
				target["checkScript"] = tc.flag
			}
			if tc.digest != nil {
				saw["hash"] = tc.digest
			}
			check := map[string]any{"kind": "command", "role": "complete", "target": target, "saw": saw, "files": map[string]any{}}
			if got := validCheck(check); got != tc.valid {
				t.Fatalf("accepted=%v want=%v", got, tc.valid)
			}
		})
	}
}
