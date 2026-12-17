package entries

import "testing"

func TestInspectionPracticeCache(t *testing.T) {
	for _, tc := range []struct {
		p         *Practice
		unchecked bool
	}{
		{nil, false},
		{&Practice{Verdict: "unchecked"}, true},
		{&Practice{Verdict: "unchecked", Form: "co-change"}, false},
		{&Practice{Verdict: "unchecked", Check: map[string]any{}}, false},
		{&Practice{Verdict: "unchecked", Changed: &PracticeChange{}}, false},
		{&Practice{Verdict: "followed"}, false},
	} {
		full := Item{Entry: &Entry{ID: "mx_scope001", Practice: tc.p}}
		if full.OnlyUncheckedPractice() != tc.unchecked {
			t.Fatalf("full practice %+v", tc.p)
		}
		b := encodeLight(lightFile{Version: lightVersion, Items: []Item{lighten(full)}})
		decoded, err := decodeLight(b)
		if err != nil || len(decoded.Items) != 1 {
			t.Fatalf("decode light: %v", err)
		}
		it := decoded.Items[0]
		if it.OnlyUncheckedPractice() != tc.unchecked || it.HasPractice != (tc.p != nil) || it.Entry.Practice != nil {
			t.Fatalf("cached practice %+v: %+v", tc.p, it)
		}
	}
	// A v6 cache cannot distinguish which practice a positive bit denotes.
	if _, err := decodeLight(encodeLight(lightFile{Version: 6})); err == nil {
		t.Fatal("old light cache accepted")
	}
}
