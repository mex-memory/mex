//go:build !windows

// Package prepare coordinates optional hook preparation for the executable.
package prepare

import (
	"time"

	"github.com/mex-memory/mex/native/internal/rapid"
	"github.com/mex-memory/mex/native/internal/startup"
)

// Pending publishes one snapshot when this command started reading early.
var Pending <-chan startup.Snapshot

// Began preserves the start of the bounded read for the deadline guard.
var Began time.Time

// Active transfers a guard and any remaining work to the normal command.
var Active *rapid.Context
