//go:build unix

// Copied from github.com/kagent-dev/kagent/go/harness/internal/utils (Apache-2.0, v1.0.1).

package osutil

import (
	"os"
	"os/exec"
	"syscall"
)

// ConfigureProcessGroup prepares command for process-group signaling.
func ConfigureProcessGroup(command *exec.Cmd) {
	command.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
}

// TerminateProcessGroup terminates the process group.
func TerminateProcessGroup(process *os.Process) error {
	return syscall.Kill(-process.Pid, syscall.SIGTERM)
}

// KillProcessGroup kills the process group.
func KillProcessGroup(process *os.Process) error {
	return syscall.Kill(-process.Pid, syscall.SIGKILL)
}
