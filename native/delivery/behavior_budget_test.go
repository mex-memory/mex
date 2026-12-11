//go:build mex_behavior_test

package delivery

import (
	"testing"
	"time"
)

func TestBehaviorStartBriefBudget(t *testing.T) {
	if startBriefBudget != 5*time.Second {
		t.Fatalf("tagged start brief budget = %v", startBriefBudget)
	}
}
