// Command kagent-torus runs the torus harness runtime adapter for kagent.
//
// The entrypoint flow and the startMetrics interceptor follow kagent's
// go/harness/claude/cmd/main.go (github.com/kagent-dev/kagent, Apache-2.0,
// v1.1.0).
package main

import (
	"cmp"
	"context"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"strings"
	"time"

	a2atype "github.com/a2aproject/a2a-go/v2/a2a"
	"github.com/a2aproject/a2a-go/v2/a2asrv"

	"github.com/kagent-dev/kagent/go/adk/pkg/app"
	"github.com/kagent-dev/kagent/go/adk/pkg/bootstrap"
	"github.com/kagent-dev/kagent/go/pkg/logging"
	"github.com/kagent-dev/kagent/go/pkg/telemetry"

	contract "github.com/kagent-dev/kagent/go/api/bootstrap"

	"github.com/tankdonut/torus/adapters/kagent/internal/config"
	"github.com/tankdonut/torus/adapters/kagent/internal/executor"
)

const (
	dataDir     = "/data"
	privatePort = "80"
)

func main() {
	check := flag.Bool("check", false, "validate configuration and the torus installation, then exit")
	flag.Parse()
	logger, err := logging.New(os.Stderr, "info")
	if err != nil {
		fmt.Fprintln(os.Stderr, err)
		os.Exit(1)
	}
	ctx := logging.IntoContext(context.Background(), logger)
	if err := run(ctx, *check, os.Getenv, os.Environ()); err != nil {
		logger.ErrorContext(ctx, "torus harness stopped", "error", err)
		os.Exit(1)
	}
}

func run(ctx context.Context, check bool, getenv func(string) string, environment []string) error {
	// The bootstrap loader reports an unset descriptor only as a malformed one,
	// so the variable is named here.
	if strings.TrimSpace(getenv(contract.Environment)) == "" {
		return fmt.Errorf("%s is required", contract.Environment)
	}
	bundle, err := bootstrap.FromEnvironment(ctx, getenv)
	if err != nil {
		return err
	}
	configJSON, agentCardJSON := bundle.ConfigJson, bundle.AgentCardJson
	var card a2atype.AgentCard
	if err := json.Unmarshal(agentCardJSON, &card); err != nil {
		return fmt.Errorf("decode agent card: %w", err)
	}
	if strings.TrimSpace(card.Name) == "" {
		return fmt.Errorf("agent card name is required")
	}
	// Telemetry identity and capture policy are compiled into the runtime
	// configuration, so the configuration is read before tracing starts.
	cfg, err := config.Parse(configJSON, environment)
	if err != nil {
		return err
	}
	logger, err := logging.New(os.Stderr, cmp.Or(cfg.LogLevel, "info"), logging.WithOTLP(cfg.RuntimeTelemetry.ExporterConfig().BridgeLogs))
	if err != nil {
		return err
	}
	ctx = logging.IntoContext(ctx, logger)
	providers, err := telemetry.Init(ctx, telemetry.Options{
		Config: cfg.RuntimeTelemetry.ExporterConfig(), Identity: cfg.RuntimeTelemetry.ResourceIdentity(), Defaults: cfg.RuntimeTelemetry.ResourceDefaults(card.Name),
		// Substrate restores every session from one snapshot taken after Init, so metrics started
		// here would give all sessions one identity and their totals would overwrite each other.
		DeferMetrics: true,
	})
	if err != nil {
		logging.FromContext(ctx).ErrorContext(ctx, "failed to initialize harness telemetry", "error", err)
	}
	defer func() {
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := providers.Shutdown(shutdownCtx); err != nil {
			logging.FromContext(ctx).ErrorContext(ctx, "failed to shutdown harness telemetry", "error", err)
		}
	}()

	exec, closer, err := executor.New(ctx, executor.ExecutorConfig{
		DataDir: dataDir, Environment: environment,
		Model: cfg.Model, ConfigJSONMerge: getenv("KAGENT_TORUS_CONFIG_JSON"),
		Logger: logging.FromContext(ctx), Telemetry: cfg.RuntimeTelemetry,
	})
	if err != nil {
		return err
	}
	defer closer.Close()
	if check {
		return nil
	}
	application, err := app.New(app.AppConfig{
		AgentCard: card, Port: privatePort, AppName: card.Name, ControlPlaneURL: cfg.ControlPlaneURL, MaxContentLength: cfg.MaxContentLength,
		Logger: logging.FromContext(ctx), Telemetry: cfg.RuntimeTelemetry, Flush: providers.ForceFlush,
		HandlerOpts: []a2asrv.RequestHandlerOption{a2asrv.WithExecutorContextInterceptor(startMetrics(providers.StartMetrics))},
	}, exec)
	if err != nil {
		return fmt.Errorf("construct private A2A app: %w", err)
	}
	return application.Run()
}

// startMetrics starts metrics on the first execution, which runs after the snapshot restore.
type startMetrics func()

func (start startMetrics) Intercept(ctx context.Context, _ *a2asrv.ExecutorContext) (context.Context, error) {
	start()
	return ctx, nil
}
