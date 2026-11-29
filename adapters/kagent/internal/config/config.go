// Package config reads the bootstrap configuration document kagent hands the
// torus harness at startup.
package config

import (
	adkconfig "github.com/kagent-dev/kagent/go/adk/pkg/config"
	configv1 "github.com/kagent-dev/kagent/go/api/gen/kagent/config/v1"
	coreconfig "github.com/kagent-dev/kagent/go/core/pkg/config"
	"github.com/kagent-dev/kagent/go/pkg/tracing"
)

// Config holds the runtime settings the entrypoint reads from the bootstrap
// configuration document.
type Config struct {
	// MaxContentLength bounds each A2A request body; nil keeps the server default.
	MaxContentLength *int64
	// ControlPlaneURL is the controller API the task store persists through.
	ControlPlaneURL string
	// LogLevel is the structured log level; empty selects info.
	LogLevel string
	// RuntimeTelemetry is the compiled telemetry contract with this process's
	// environment overrides applied.
	RuntimeTelemetry tracing.RuntimeTelemetry
}

// Parse decodes the ADK configuration document and projects its runtime
// settings. environment is the process environment; the standard GenAI
// instrumentation variable in it overrides the compiled content-capture policy.
func Parse(configJSON []byte, environment []string) (Config, error) {
	var adk configv1.ADKConfig
	if err := adkconfig.Unmarshal(configJSON, &adk); err != nil {
		return Config{}, err
	}
	settings := adkconfig.ProcessConfig(&adk)
	return Config{
		MaxContentLength: settings.MaxContentLength,
		ControlPlaneURL:  settings.GetControlPlaneUrl(),
		LogLevel:         settings.GetLogLevel(),
		RuntimeTelemetry: coreconfig.RuntimeTelemetry(settings.GetTelemetry()).WithEnvironment(environment),
	}, nil
}
