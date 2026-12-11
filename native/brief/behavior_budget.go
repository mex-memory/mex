//go:build mex_behavior_test

package brief

import "time"

// A behavior-test build checks what a brief holds, not how fast it is built.
func init() {
	nativeCheckBudget = 2 * time.Second
}
