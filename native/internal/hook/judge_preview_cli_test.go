package hook

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	localrecord "github.com/mex-memory/mex/native/record"
)

func askPreviews(t *testing.T, env Env, request map[string]any) judgePreviewResponse {
	t.Helper()
	body, _ := json.Marshal(request)
	code, out := run(t, []string{"--judge-preview"}, strings.NewReader(string(body)), env)
	var reply judgePreviewResponse
	if code != 0 || json.Unmarshal([]byte(out), &reply) != nil || !reply.OK {
		t.Fatalf("judge preview: %d %s", code, out)
	}
	return reply
}

func noticeShown(t *testing.T, h home, id string) bool {
	t.Helper()
	hooks, err := localrecord.OpenHooks(hooksLocation(h, h.mex))
	if err != nil {
		t.Fatal(err)
	}
	defer hooks.Close()
	shown, err := hooks.NoticeShown(id)
	if err != nil {
		t.Fatal(err)
	}
	return shown
}

func TestTerminalReviewRecordsOnlyTheExactPreviewShown(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			checkout := judgeRepo(t)
			register(t, h, checkout, projectID, "on", "")
			id, _ := seedJudgeNotice(t, h, checkout, agent)
			listed := askPreviews(t, env, map[string]any{"cwd": checkout})
			if len(listed.Previews) != 1 || listed.Previews[0].ID != id || listed.Previews[0].Agent != agent ||
				!strings.Contains(listed.Previews[0].Text, "-old claim\n+new claim") || listed.Recorded || noticeShown(t, h, id) {
				t.Fatalf("listing must show the diff and record nothing: %+v", listed)
			}
			shown := listed.Previews[0]
			for name, hash := range map[string]string{"changed diff": previewHash(shown.Text + " "), "no hash": ""} {
				if reply := askPreviews(t, env, map[string]any{"cwd": checkout, "record": map[string]string{"id": id, "hash": hash}}); reply.Recorded || noticeShown(t, h, id) {
					t.Fatalf("%s recorded a receipt", name)
				}
			}
			for _, name := range agentShellVariables {
				agentEnv := func(k string) string {
					if k == name {
						return "1"
					}
					return env(k)
				}
				if reply := askPreviews(t, agentEnv, map[string]any{"cwd": checkout, "record": map[string]string{"id": id, "hash": shown.Hash}}); reply.Recorded || noticeShown(t, h, id) {
					t.Fatalf("an agent shell (%s) recorded a receipt", name)
				}
			}
			if reply := askPreviews(t, env, map[string]any{"cwd": checkout, "record": map[string]string{"id": id, "hash": shown.Hash}}); !reply.Recorded || !noticeShown(t, h, id) {
				t.Fatalf("the person's receipt wasn't recorded: %+v", reply)
			}
			if after := askPreviews(t, env, map[string]any{"cwd": checkout}); len(after.Previews) != 0 {
				t.Fatalf("a seen preview is still listed: %+v", after.Previews)
			}
		})
	}
}

func TestWhatSaysARuleUpdateWaitsUntilItsDiffIsSeen(t *testing.T) {
	for _, agent := range []string{"claude-code", "codex"} {
		t.Run(agent, func(t *testing.T) {
			h, env := fakeHome(t, true)
			checkout := judgeRepo(t)
			register(t, h, checkout, projectID, "on", "")
			id, ev := seedJudgeNotice(t, h, checkout, agent)
			terminal := func() string {
				_, out := run(t, []string{"--what"}, strings.NewReader(`{"cwd":`+jsonString(checkout)+`}`), env)
				return out
			}
			if out := terminal(); !strings.Contains(out, "A rule update is waiting for you · run mex review") {
				t.Fatalf("terminal mex what: %s", out)
			}
			if !previewWaiting(ev, h, h.mex) {
				t.Fatal("typed mex what misses the waiting update")
			}
			answer := strings.Join(localrecord.WhatSummary{Session: "s1"}.Answer(localrecord.WhatState{RuleUpdate: true}), "\n")
			if answer != "MEX · A rule update is waiting for you · run mex review in a terminal" {
				t.Fatalf("typed answer: %q", answer)
			}
			other := ev
			other.SessionID = "s2"
			if previewWaiting(other, h, h.mex) {
				t.Fatal("another session was told about this session's update")
			}
			if !markJudgeNotice(ev, h, h.mex, id, time.Now()) {
				t.Fatal("no receipt")
			}
			if out := terminal(); strings.Contains(out, "rule update") || previewWaiting(ev, h, h.mex) {
				t.Fatalf("a seen update still waits: %s", out)
			}
		})
	}
}

func jsonString(s string) string {
	b, _ := json.Marshal(s)
	return string(b)
}

// Agents without managed MEX lines still get the whole diff in the session,
// and showing it there is the receipt.
func TestOtherAgentsStillSeeTheWholePreviewInTheSession(t *testing.T) {
	h, env := fakeHome(t, true)
	checkout := judgeRepo(t)
	register(t, h, checkout, projectID, "on", "")
	id, _ := seedJudgeNotice(t, h, checkout, "gemini")
	payload, _ := json.Marshal(map[string]any{"session_id": "s1", "cwd": checkout, "prompt": "hello", "hook_event_name": "BeforeAgent"})
	_, out := run(t, []string{"gemini", "BeforeAgent"}, strings.NewReader(string(payload)), env)
	if !strings.Contains(out, "-old claim") || !strings.Contains(out, "+new claim") || !noticeShown(t, h, id) {
		t.Fatalf("the session didn't show the diff and record it: %s", out)
	}
	if listed := askPreviews(t, env, map[string]any{"cwd": checkout}); len(listed.Previews) != 0 {
		t.Fatalf("a preview seen in the session waits in review: %+v", listed.Previews)
	}
}
