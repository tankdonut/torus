// Package executor builds the torus harness A2A executor on top of kagent's
// shared runtime executor.
package executor

import (
	"context"
	"fmt"
	"io"
	"time"

	"github.com/a2aproject/a2a-go/v2/a2asrv"
	"github.com/google/uuid"

	"github.com/kagent-dev/kagent/go/harness/runtime"
	runtimea2a "github.com/kagent-dev/kagent/go/harness/runtime/a2a"
	"github.com/kagent-dev/kagent/go/harness/runtime/continuation"
	"github.com/kagent-dev/kagent/go/pkg/tracing"
)

// runtimeName labels the continuation state this adapter owns on disk.
const runtimeName = "torus"

// validateTimeout bounds the runner's startup validation.
const validateTimeout = 10 * time.Second

// ExecutorConfig is the input to New.
type ExecutorConfig struct {
	// DataDir is the absolute durable directory; it is created if missing.
	DataDir string
	// Environment is the process environment handed to the torus engine.
	Environment []string
}

// Runner is the engine capability the executor supervises.
type Runner interface {
	// Validate checks that a turn can be run, such as the engine being installed.
	Validate(ctx context.Context) error
	Run(ctx context.Context, turn runtime.Turn, sink runtime.EventSink) (runtime.Outcome, error)
	Close() error
}

// New validates the torus installation, then returns the executor and the
// resource to close on shutdown.
func New(ctx context.Context, cfg ExecutorConfig) (a2asrv.AgentExecutor, io.Closer, error) {
	return newWithRunner(ctx, cfg, stubRunner{})
}

func newWithRunner(ctx context.Context, cfg ExecutorConfig, runner Runner) (a2asrv.AgentExecutor, io.Closer, error) {
	validateCtx, cancel := context.WithTimeout(ctx, validateTimeout)
	defer cancel()
	if err := runner.Validate(validateCtx); err != nil {
		_ = runner.Close()
		return nil, nil, err
	}
	store, err := continuation.New(cfg.DataDir+"/adapter", runtimeName, uuidValidator)
	if err != nil {
		_ = runner.Close()
		return nil, nil, err
	}
	executor, err := runtimea2a.New(runner, store, tracing.RuntimeTelemetry{})
	if err != nil {
		_ = runner.Close()
		return nil, nil, err
	}
	return executor, runner, nil
}

// stubText is the stub's whole answer to a turn.
const stubText = "The torus harness is running on a placeholder runner; no engine answered this turn."

// stubRunner answers every turn with one text delta until the torus engine is
// wired in.
type stubRunner struct{}

func (stubRunner) Validate(context.Context) error { return nil }

func (stubRunner) Run(_ context.Context, _ runtime.Turn, sink runtime.EventSink) (runtime.Outcome, error) {
	if err := sink.TextDelta(runtime.TextDelta{Text: stubText}); err != nil {
		return runtime.Outcome{}, err
	}
	return runtime.Outcome{}, nil
}

func (stubRunner) Close() error { return nil }

// uuidValidator accepts the UUID session id the torus engine assigns to each
// session, which is the continuation id the executor persists.
func uuidValidator(id string) error {
	if err := uuid.Validate(id); err != nil {
		return fmt.Errorf("invalid torus session ID: %w", err)
	}
	return nil
}
