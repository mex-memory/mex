package record

import (
	"context"
	"errors"
	"testing"
	"time"
)

func TestPromptNudgeCommitDeadline(t *testing.T) {
	for _, veto := range []bool{false, true} {
		h, reader := hooksWithDeadline(t, "COMMIT", veto)
		calls := 0
		err := h.UpdateLeverState("codex", "prompt", "", time.Now(), false, true, func(data []byte, _ *OutlineGuard) ([]byte, error) {
			calls++
			return []byte("{}"), nil
		})
		if calls != 1 || (veto && !errors.Is(err, context.DeadlineExceeded)) || (!veto && err != nil) {
			t.Fatalf("veto=%v, calls=%d, err=%v", veto, calls, err)
		}
		var rows int
		if err := reader.QueryRow("SELECT count(*) FROM compact_nudge_state WHERE session_id='prompt'").Scan(&rows); err != nil || rows != map[bool]int{false: 1, true: 0}[veto] {
			t.Fatalf("veto=%v, durable rows=%d, err=%v", veto, rows, err)
		}
	}
}
