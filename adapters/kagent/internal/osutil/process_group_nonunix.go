//go:build !unix

// Copied from github.com/kagent-dev/kagent/go/harness/internal/utils (Apache-2.0, v1.0.1).

package osutil

import (
	"os"
	"os/exec"
)

// ConfigureProcessGroup is a no-op on platforms without Unix process groups.
func ConfigureProcessGroup(*exec.Cmd) {}

// TerminateProcessGroup terminates the process.
func TerminateProcessGroup(process *os.Process) error {
	return process.Kill()
}

// KillProcessGroup kills the process.
func KillProcessGroup(process *os.Process) error {
	return process.Kill()
}
