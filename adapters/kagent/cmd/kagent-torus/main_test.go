package main

import (
	"strings"
	"testing"
)

func TestRunRequiresBootstrap(t *testing.T) {
	for _, value := range []string{"", "   "} {
		err := run(t.Context(), true, func(string) string { return value }, nil)
		if err == nil || !strings.Contains(err.Error(), "KAGENT_BOOTSTRAP_JSON") {
			t.Errorf("run() with descriptor %q error = %v, want one naming KAGENT_BOOTSTRAP_JSON", value, err)
		}
	}
}
