package config

import (
	"reflect"
	"testing"

	configv1 "github.com/kagent-dev/kagent/go/api/gen/kagent/config/v1"
)

func openAIModel(baseURL string) *configv1.ADKModelConfig {
	return &configv1.ADKModelConfig{
		Model:    "glm-5.3",
		Provider: &configv1.ADKModelConfig_Openai{Openai: &configv1.ADKOpenAI{BaseUrl: baseURL}},
	}
}

func TestModelFromConfigSupportedProviders(t *testing.T) {
	for _, test := range []struct {
		name     string
		provider string
		cfg      *configv1.ADKModelConfig
		want     Model
	}{
		{
			name:     "openai",
			provider: "kagent-openai",
			cfg:      openAIModel(""),
			want: Model{
				Provider: "kagent-openai",
				ID:       "glm-5.3",
				API:      "openai-completions",
				BaseURL:  "https://api.openai.com/v1",
			},
		},
		{
			name:     "anthropic",
			provider: "kagent-anthropic",
			cfg: &configv1.ADKModelConfig{
				Model:    "glm-5.3",
				Provider: &configv1.ADKModelConfig_Anthropic{Anthropic: &configv1.ADKAnthropic{}},
			},
			want: Model{
				Provider: "kagent-anthropic",
				ID:       "glm-5.3",
				API:      "anthropic-messages",
				BaseURL:  "https://api.anthropic.com",
			},
		},
		{
			name:     "gemini",
			provider: "kagent-gemini",
			cfg: &configv1.ADKModelConfig{
				Model:    "glm-5.3",
				Provider: &configv1.ADKModelConfig_Gemini{Gemini: &configv1.ADKGemini{}},
			},
			want: Model{
				Provider: "kagent-gemini",
				ID:       "glm-5.3",
				API:      "google-generative-ai",
				BaseURL:  "https://generativelanguage.googleapis.com",
			},
		},
	} {
		t.Run(test.name, func(t *testing.T) {
			got, err := ModelFromConfig(test.cfg)
			if err != nil {
				t.Fatalf("ModelFromConfig() error = %v", err)
			}
			if got != test.want {
				t.Errorf("ModelFromConfig() = %+v, want %+v", got, test.want)
			}
			if got.IsZero() {
				t.Error("IsZero() = true for a declared model")
			}
		})
	}
}

func TestModelFromConfigHonorsBaseURL(t *testing.T) {
	const gateway = "https://litellm.internal:4000/v1"
	got, err := ModelFromConfig(openAIModel(gateway))
	if err != nil {
		t.Fatalf("ModelFromConfig() error = %v", err)
	}
	if got.BaseURL != gateway {
		t.Errorf("BaseURL = %q, want the declared gateway %q", got.BaseURL, gateway)
	}
	for _, cfg := range []*configv1.ADKModelConfig{
		{Model: "glm-5.3", Provider: &configv1.ADKModelConfig_Anthropic{Anthropic: &configv1.ADKAnthropic{BaseUrl: gateway}}},
		{Model: "glm-5.3", Provider: &configv1.ADKModelConfig_Gemini{Gemini: &configv1.ADKGemini{BaseUrl: gateway}}},
	} {
		if got, err := ModelFromConfig(cfg); err != nil || got.BaseURL != gateway {
			t.Errorf("ModelFromConfig(%T) = %+v, %v; want BaseURL %q", cfg.Provider, got, err, gateway)
		}
	}
}

func TestModelFromConfigWithoutModel(t *testing.T) {
	for _, test := range []struct {
		name string
		cfg  *configv1.ADKModelConfig
	}{
		{name: "nil config", cfg: nil},
		{name: "empty model, no provider", cfg: &configv1.ADKModelConfig{}},
		{name: "empty model, supported provider", cfg: &configv1.ADKModelConfig{Provider: &configv1.ADKModelConfig_Openai{Openai: &configv1.ADKOpenAI{}}}},
		{name: "empty model, unsupported provider", cfg: &configv1.ADKModelConfig{Provider: &configv1.ADKModelConfig_Bedrock{Bedrock: &configv1.ADKBedrock{}}}},
	} {
		t.Run(test.name, func(t *testing.T) {
			got, err := ModelFromConfig(test.cfg)
			if err != nil {
				t.Fatalf("ModelFromConfig() error = %v, want none", err)
			}
			if !got.IsZero() {
				t.Errorf("ModelFromConfig() = %+v, want the zero Model", got)
			}
		})
	}
}

func TestModelFromConfigRejectsUnsupportedProviders(t *testing.T) {
	for _, test := range []struct {
		name string
		cfg  *configv1.ADKModelConfig
	}{
		{name: "bedrock", cfg: &configv1.ADKModelConfig{Model: "glm-5.3", Provider: &configv1.ADKModelConfig_Bedrock{Bedrock: &configv1.ADKBedrock{}}}},
		{name: "gemini_vertex_ai", cfg: &configv1.ADKModelConfig{Model: "glm-5.3", Provider: &configv1.ADKModelConfig_GeminiVertexAi{GeminiVertexAi: &configv1.ADKGeminiVertexAI{}}}},
		{name: "azure_openai", cfg: &configv1.ADKModelConfig{Model: "glm-5.3", Provider: &configv1.ADKModelConfig_AzureOpenai{AzureOpenai: &configv1.ADKAzureOpenAI{}}}},
		{name: "gemini_anthropic", cfg: &configv1.ADKModelConfig{Model: "glm-5.3", Provider: &configv1.ADKModelConfig_GeminiAnthropic{GeminiAnthropic: &configv1.ADKGeminiAnthropic{}}}},
		{name: "ollama", cfg: &configv1.ADKModelConfig{Model: "glm-5.3", Provider: &configv1.ADKModelConfig_Ollama{Ollama: &configv1.ADKOllama{}}}},
		{name: "sap_ai_core", cfg: &configv1.ADKModelConfig{Model: "glm-5.3", Provider: &configv1.ADKModelConfig_SapAiCore{SapAiCore: &configv1.ADKSAPAICore{}}}},
		{name: "foundry", cfg: &configv1.ADKModelConfig{Model: "glm-5.3", Provider: &configv1.ADKModelConfig_Foundry{Foundry: &configv1.ADKFoundry{}}}},
		{name: "mistral", cfg: &configv1.ADKModelConfig{Model: "glm-5.3", Provider: &configv1.ADKModelConfig_Mistral{Mistral: &configv1.ADKMistral{}}}},
		{name: "no provider at all", cfg: &configv1.ADKModelConfig{Model: "glm-5.3"}},
	} {
		t.Run(test.name, func(t *testing.T) {
			got, err := ModelFromConfig(test.cfg)
			want := `kagent model provider "` + test.name + `" is not supported by the torus harness yet`
			if test.name == "no provider at all" {
				want = `kagent model provider "" is not supported by the torus harness yet`
			}
			if err == nil || err.Error() != want {
				t.Fatalf("ModelFromConfig() error = %v, want exactly %q", err, want)
			}
			if !got.IsZero() {
				t.Errorf("ModelFromConfig() = %+v, want the zero Model alongside the error", got)
			}
		})
	}
}

func TestModelRefPinsAndZero(t *testing.T) {
	model := Model{Provider: "kagent-openai", ID: "glm-5.3", API: "openai-completions", BaseURL: "https://api.openai.com/v1"}
	if got, want := model.Ref(), "kagent-openai/glm-5.3"; got != want {
		t.Errorf("Ref() = %q, want %q", got, want)
	}
	wantPins := []string{"TORUS_TITLE_MODEL=kagent-openai/glm-5.3", "TORUS_PERMISSION_MODEL=kagent-openai/glm-5.3"}
	if got := model.EnvPins(); !reflect.DeepEqual(got, wantPins) {
		t.Errorf("EnvPins() = %q, want %q", got, wantPins)
	}
	zero := Model{}
	if !zero.IsZero() {
		t.Error("Model{}.IsZero() = false")
	}
	if model.IsZero() {
		t.Error("a declared model reports IsZero()")
	}
	var absent *Model
	if !absent.IsZero() {
		t.Error("(*Model)(nil).IsZero() = false, want true")
	}
	if absent.Ref() != "" {
		t.Errorf("(*Model)(nil).Ref() = %q, want empty", absent.Ref())
	}
	if pins := absent.EnvPins(); pins != nil {
		t.Errorf("(*Model)(nil).EnvPins() = %q, want nil", pins)
	}
}
