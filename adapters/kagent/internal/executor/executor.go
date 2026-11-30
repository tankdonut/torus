// Package executor builds the torus harness A2A executor on top of kagent's
// shared runtime executor.
package executor

import (
	"context"
	"fmt"
	"io"
	"log/slog"
	"time"

	"github.com/a2aproject/a2a-go/v2/a2asrv"
	"github.com/google/uuid"

	"github.com/kagent-dev/kagent/go/harness/runtime"
	runtimea2a "github.com/kagent-dev/kagent/go/harness/runtime/a2a"
	"github.com/kagent-dev/kagent/go/harness/runtime/continuation"
	"github.com/kagent-dev/kagent/go/pkg/tracing"

	"github.com/tankdonut/torus/adapters/kagent/internal/config"
	"github.com/tankdonut/torus/adapters/kagent/internal/runner"
)

// runtimeName labels the continuation state this adapter owns on disk.
const runtimeName = "torus"

// validateTimeout bounds the runner's startup validation.
const validateTimeout = 10 * time.Second

// ExecutorConfig is the input to New.
type ExecutorConfig struct {
	// DataDir is the absolute durable directory; it is created if missing.
	DataDir string
	// WorkspaceDir is the engine's working directory. Empty means
	// <DataDir>/workspace, the directory the image bakes in.
	WorkspaceDir string
	// Command is the torus launcher's argv. Empty means ["torus"].
	Command []string
	// Environment is the process environment handed to the torus engine.
	Environment []string
	// Model is the model kagent's agent declaration selects; nil runs the
	// engine's own selection.
	Model *config.Model
	// ConfigJSONMerge is KAGENT_TORUS_CONFIG_JSON, merged over the torus
	// config the adapter renders before every turn.
	ConfigJSONMerge string
	// Logger receives the runner's turn log line; nil discards it.
	Logger *slog.Logger
	// Telemetry is the compiled telemetry contract: it supplies the
	// content-capture policy the executor enforces and the identity that
	// names the model when the engine reports none.
	Telemetry tracing.RuntimeTelemetry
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
	engine, err := runner.New(runner.Options{
		DataDir:         cfg.DataDir,
		WorkspaceDir:    cfg.WorkspaceDir,
		Command:         cfg.Command,
		Environment:     cfg.Environment,
		Model:           cfg.Model,
		ConfigJSONMerge: cfg.ConfigJSONMerge,
		Logger:          cfg.Logger,
		// The sandbox boots the engine cold on every restore, and node under
		// gVisor's systrap platform burns tens of CPU-seconds before it accepts
		// its first command; pirpc's 15-second default times that boot out.
		CommandTimeout: 60 * time.Second,
	})
	if err != nil {
		return nil, nil, fmt.Errorf("configure torus Harness: %w", err)
	}
	return newWithRunner(ctx, cfg, engine)
}

func newWithRunner(ctx context.Context, cfg ExecutorConfig, engine Runner) (a2asrv.AgentExecutor, io.Closer, error) {
	validateCtx, cancel := context.WithTimeout(ctx, validateTimeout)
	defer cancel()
	if err := engine.Validate(validateCtx); err != nil {
		_ = engine.Close()
		return nil, nil, err
	}
	store, err := continuation.New(cfg.DataDir+"/adapter", runtimeName, uuidValidator)
	if err != nil {
		_ = engine.Close()
		return nil, nil, err
	}
	executor, err := runtimea2a.New(engine, store, cfg.Telemetry)
	if err != nil {
		_ = engine.Close()
		return nil, nil, err
	}
	return executor, engine, nil
}

// uuidValidator accepts the UUID session id the torus engine assigns to each
// session, which is the continuation id the executor persists.
func uuidValidator(id string) error {
	if err := uuid.Validate(id); err != nil {
		return fmt.Errorf("invalid torus session ID: %w", err)
	}
	return nil
}
