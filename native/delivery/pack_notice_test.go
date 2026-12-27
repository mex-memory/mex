package delivery

import "testing"

func TestReadNoticeBeforeCrowdedTrials(t *testing.T) {
	trial := func(id, text string, tokens int) shaped {
		s := scored("mx_deep"+id, tierFolder, "docs", "lib/**", tokens)
		s.item.Entry.Kind, s.item.Entry.Text = "rule", text
		s.item.Entry.Source.Producer = "learn-deeper"
		s.item.Entry.Source.Label = "Learned, trial. Guide"
		s.moment, s.rel, s.verdict = momentAnchor, "lib/src/client.py", held
		return s
	}
	one := trial("a", "Handle connection errors", 75)
	two := trial("b", "Use immutable keys", 75)
	two.item.Entry.Kind = "decision"
	notice := trial("c", "Package guidance · lib/README.md#L3-L7", 42)
	notice.item.Entry.Source.Label = "Learned, trial. Package migration notice"
	rank := bm25Scorer{map[string]float64{one.item.Entry.ID: 3, two.item.Entry.ID: 2}}
	run := func(a, b, c shaped) []planned {
		return pack([]shaped{a, b, c}, nil, rank)
	}
	p := run(one, two, notice)
	if len(p) != 3 || p[0].item != notice.item || p[0].heldBack || p[1].item != one.item || p[1].heldBack ||
		p[2].item != two.item || !p[2].heldBack || p[0].tokens+p[1].tokens > momentTarget || p[0].reserve {
		t.Fatal("expected verified location and highest-ranked sibling within the ordinary target")
	}
	for _, protect := range []func(*shaped){
		func(s *shaped) { s.tier = tierFile },
		func(s *shaped) { s.reserve = true },
		func(s *shaped) { s.rel = "lib/tests/other.py" },
		func(s *shaped) { s.item.Entry.Source.Label = "Confirmed" },
		func(s *shaped) {
			s.item.Entry.Kind = "decision"
			s.item.Entry.Source.Label = "Learned, trial. Recent decision. Keep the old client"
		},
	} {
		b := trial("b", "Use immutable keys", 75)
		protect(&b)
		if q := run(one, b, notice); q[0].item != one.item || q[1].item != b.item {
			t.Fatal("reordered unrelated or stronger evidence")
		}
	}
	notice.action = "withheld"
	if q := run(one, two, notice); q[0].item != one.item || q[1].item != two.item || q[2].action != "withheld" {
		t.Fatal("withheld location changed the plan")
	}
}
