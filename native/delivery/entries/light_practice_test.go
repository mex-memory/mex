package entries

import "testing"

func TestLightSnapshotRetainsPracticePresence(t *testing.T) {
	for _, practice := range []*Practice{nil, {Verdict: "unknown"}} {
		it := lighten(Item{Entry: &Entry{Practice: practice}})
		b := encodeLight(lightFile{Version: lightVersion, Items: []Item{it}})
		result, err := decodeLight(b)
		if err != nil || len(result.Items) != 1 || result.Items[0].HasPractice != (practice != nil) {
			t.Fatalf("practice lost in light snapshot: %v %+v", err, result.Items)
		}
	}
}
