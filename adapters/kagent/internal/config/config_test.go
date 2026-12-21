package config

import (
	"strings"
	"testing"
)

func TestParseMinimalDocument(t *testing.T) {
	cfg, err := Parse([]byte(`{"runtime":{"log_level":"debug"}}`), nil)
	if err != nil {
		t.Fatalf("Parse() error = %v", err)
	}
	if cfg.LogLevel != "debug" {
		t.Errorf("LogLevel = %q, want debug", cfg.LogLevel)
	}
	if cfg.ControlPlaneURL != "" || cfg.MaxContentLength != nil {
		t.Errorf("Parse() = %#v, want no control plane URL or content limit", cfg)
	}
}

func TestParseRuntimeSettings(t *testing.T) {
	document := `{"runtime":{"control_plane_url":"http://controller:8083","max_content_length":4096,"log_level":"warn"}}`
	cfg, err := Parse([]byte(document), nil)
	if err != nil {
		t.Fatalf("Parse() error = %v", err)
	}
	if cfg.ControlPlaneURL != "http://controller:8083" {
		t.Errorf("ControlPlaneURL = %q", cfg.ControlPlaneURL)
	}
	if cfg.MaxContentLength == nil || *cfg.MaxContentLength != 4096 {
		t.Errorf("MaxContentLength = %v, want 4096", cfg.MaxContentLength)
	}
	if cfg.LogLevel != "warn" {
		t.Errorf("LogLevel = %q, want warn", cfg.LogLevel)
	}
}

func TestParseRejectsInvalidDocument(t *testing.T) {
	for _, test := range []struct{ name, document, wantErr string }{
		{name: "malformed", document: `{"runtime":`, wantErr: "failed to parse ADK config"},
		{name: "schema violation", document: `{"runtime":{"log_level":"verbose"}}`, wantErr: "failed to validate ADK config"},
		{name: "unknown field beside a schema violation", document: `{"future_setting":true,"runtime":{"log_level":"verbose"}}`, wantErr: "failed to validate ADK config"},
	} {
		t.Run(test.name, func(t *testing.T) {
			_, err := Parse([]byte(test.document), nil)
			if err == nil || !strings.Contains(err.Error(), test.wantErr) {
				t.Fatalf("Parse() error = %v, want one containing %q", err, test.wantErr)
			}
		})
	}
}

func TestParseIgnoresUnknownFields(t *testing.T) {
	// kagent's contract discards fields it does not define, so a newer
	// controller's additions do not fail an older harness.
	cfg, err := Parse([]byte(`{"future_section":{},"runtime":{"log_level":"debug","future_setting":"30s"}}`), nil)
	if err != nil {
		t.Fatalf("Parse() error = %v", err)
	}
	if cfg.LogLevel != "debug" {
		t.Errorf("LogLevel = %q, want debug", cfg.LogLevel)
	}
}

func TestParseAppliesTelemetryEnvironment(t *testing.T) {
	document := []byte(`{"runtime":{"log_level":"debug"}}`)
	const capture = "OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=SPAN_ONLY"

	plain, err := Parse(document, nil)
	if err != nil {
		t.Fatalf("Parse() error = %v", err)
	}
	if plain.RuntimeTelemetry.CaptureContent {
		t.Fatal("CaptureContent = true without an environment override")
	}
	overridden, err := Parse(document, []string{"PATH=/usr/bin", capture, "HOME=/home/torus"})
	if err != nil {
		t.Fatalf("Parse() error = %v", err)
	}
	if !overridden.RuntimeTelemetry.CaptureContent {
		t.Fatalf("CaptureContent = false with %s in the environment", capture)
	}
	disabled, err := Parse(document, []string{"OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=NO_CONTENT"})
	if err != nil {
		t.Fatalf("Parse() error = %v", err)
	}
	if disabled.RuntimeTelemetry.CaptureContent {
		t.Fatal("CaptureContent = true with NO_CONTENT in the environment")
	}
}

func TestParseSelectsTheAgentModel(t *testing.T) {
	cfg, err := Parse([]byte(`{"runtime":{"log_level":"debug"}}`), nil)
	if err != nil {
		t.Fatalf("Parse() error = %v", err)
	}
	if cfg.Model != nil {
		t.Errorf("Parse() model = %#v, want none for an agent without a declaration", cfg.Model)
	}

	cfg, err = Parse([]byte(`{"agent":{"model":{"model":"glm-5.3","openai":{"base_url":"https://gateway.example/v1"}}}}`), nil)
	if err != nil {
		t.Fatalf("Parse() error = %v", err)
	}
	want := Model{Provider: "kagent-openai", ID: "glm-5.3", API: "openai-completions", BaseURL: "https://gateway.example/v1"}
	if cfg.Model == nil || *cfg.Model != want {
		t.Errorf("Parse() model = %#v, want %#v", cfg.Model, want)
	}

	_, err = Parse([]byte(`{"agent":{"model":{"model":"claude","bedrock":{"region":"us-east-1"}}}}`), nil)
	if err == nil || !strings.Contains(err.Error(), `kagent model provider "bedrock" is not supported`) {
		t.Errorf("Parse() error = %v, want the unsupported provider named", err)
	}
}
