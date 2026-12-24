//go:build mex_behavior_test

package delivery

import "time"

// A behavior-test build checks what a hook delivers, not how fast: a busy
// machine must not leave team entries out of a start brief. The record's
// own budgets are lifted the same way (record/behavior_budget.go).
func init() {
	startBriefBudget = 5 * time.Second
}
