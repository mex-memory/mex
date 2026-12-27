//go:build !mex_behavior_test

package record

import (
	"testing"
	"time"
)

func TestDefaultHookBudget(t *testing.T) {
	want := budget{time.Duration(WriterBusyTimeoutMS) * time.Millisecond, WriterOperationTimeout, ReaderOperationTimeout}
	if hookBudget != want {
		t.Fatalf("default hook budget = %+v, want %+v", hookBudget, want)
	}
}
