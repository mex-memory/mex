package hook

import (
	"bytes"
	"sort"
	"testing"
	"time"
)

// SessionStart and the prompt are the moments a person line can appear.
// The numbers are logged so a change to this path can be compared.
func TestSessionStartAndPromptTiming(t *testing.T) {
	h, env := fakeHome(t, true)
	root := repo(t, t.TempDir())
	register(t, h, root, projectID, "on", "")
	env = withEnv(env, map[string]string{"CLAUDE_CODE_ENTRYPOINT": "cli"})
	measure := func(agent, event string, extra map[string]any) (p50, p95 time.Duration) {
		t.Helper()
		const runs = 200
		samples := make([]time.Duration, 0, runs)
		for i := 0; i < 20; i++ {
			payload := personPayload(t, event, "warm", root, extra)
			Run([]string{agent, event}, bytes.NewReader(payload), bytes.NewBuffer(nil), bytes.NewBuffer(nil), env)
		}
		for i := 0; i < runs; i++ {
			payload := personPayload(t, event, "s", root, extra)
			start := time.Now()
			var out bytes.Buffer
			if code := Run([]string{agent, event}, bytes.NewReader(payload), &out, bytes.NewBuffer(nil), env); code != 0 {
				t.Fatalf("%s %s exit %d", agent, event, code)
			}
			samples = append(samples, time.Since(start))
		}
		sort.Slice(samples, func(i, j int) bool { return samples[i] < samples[j] })
		return samples[len(samples)/2], samples[len(samples)*95/100]
	}
	sp50, sp95 := measure("claude-code", "SessionStart", nil)
	pp50, pp95 := measure("claude-code", "UserPromptSubmit", map[string]any{"prompt": "hello"})
	cp50, cp95 := measure("codex", "SessionStart", nil)
	kp50, kp95 := measure("codex", "UserPromptSubmit", map[string]any{"prompt": "hello"})
	t.Logf("claude SessionStart p50=%s p95=%s", sp50, sp95)
	t.Logf("claude prompt p50=%s p95=%s", pp50, pp95)
	t.Logf("codex SessionStart p50=%s p95=%s", cp50, cp95)
	t.Logf("codex prompt p50=%s p95=%s", kp50, kp95)
}
