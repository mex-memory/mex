package delivery

import (
	"testing"

	"github.com/mex-memory/mex/native/delivery/entries"
)

func TestRecentDecisionReceiver(t *testing.T) {
	const line = "After a transport timeout, use `packet.wasConsumed`, not `Reader.isBusy(packet)`, to check consumption. Preserve the complete payload across stream readers."
	const label = "Learned, trial. Recent decision. PR #42"
	const ask = "Rename the local header list in decodePacketHeaders. Keep the mapping of raw header pairs unchanged."
	for _, tc := range []struct {
		name, claim, prompt string
		deferRead           bool
	}{
		{"receiver in compound", line, ask, true},
		{"receiver in prose", line, "Rename the local list in the packet header helper. Keep the mapping of raw header pairs unchanged.", true},
		{"no overlap", line, "Rename the local list in the header helper. Keep the mapping of raw header pairs unchanged.", true},
		{"specific receiver and member", line, "Change packet.wasConsumed to handle a partial read.", false},
		{"named API", line, "Fix Reader.isBusy when the process exits unexpectedly.", false},
		{"actual subject", line, "Recover payload after a transport timeout and keep all readers consistent.", false},
		{"condition without receiver", line, "Investigate the timeout when the remote socket closes early.", false},
		{"single member", "After timeout, use `packet.didFlush` before draining the transport.", "Update the flush operation when customers sign out.", false},
		{"prose also names subject", "After packet loss, use `packet.wasConsumed` to recover bytes.", ask, false},
		{"class name", "After timeout, call `Packet.resumeReader()` to restore bytes.", ask, false},
		{"quick prompt", line, "Adjust packet headers.", false},
		{"short condition", "When reviewing outbound communications, use `packet.wasConsumed` to recover bytes.", ask, false},
		{"existing condition", "When processing outbound shipping documents, use `packet.wasConsumed` to recover bytes.", ask, true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			e := &entries.Entry{Kind: "decision", Status: "active", OneLine: tc.claim, Scope: []string{"transport/reader.go"}, Source: entries.Source{Type: "review", Producer: "learn-deeper", Label: label}}
			it := entries.Item{Entry: e, Level: "personal"}
			got := focusNotes(tc.prompt, []entries.Item{it})
			if (len(got) > 0) != tc.deferRead || len(got) > 0 && got[0] != laterRead {
				t.Fatalf("unexpected decision: %v", got)
			}
		})
	}
}
