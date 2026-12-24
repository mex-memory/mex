package hook

import (
	"time"

	"github.com/mex-memory/mex/native/internal/rapid"
)

func hookNow() time.Time { return rapid.EventNow() }
