//go:build mex_behavior_test

package record

import (
	"testing"
	"time"
)

func TestBehaviorHookBudget(t *testing.T) {
	want := budget{time.Duration(WriterBusyTimeoutMS) * time.Millisecond, 5 * time.Second, 2 * time.Second}
	if hookBudget != want {
		t.Fatalf("tagged hook budget = %+v, want %+v", hookBudget, want)
	}
}
