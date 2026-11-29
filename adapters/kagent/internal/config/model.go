package config

import (
	"fmt"
	"strings"

	configv1 "github.com/kagent-dev/kagent/go/api/gen/kagent/config/v1"
)

// Model is the torus model a kagent agent declaration selects: a provider
// entry under chains.providers, the model id inside it, and the engine API
// the entry speaks. The zero value, or a nil *Model, means the agent declares
// no model and the harness runs without a --model argument.
type Model struct {
	// Provider is the torus provider name, "kagent-" plus kagent's provider
	// name, e.g. "kagent-openai".
	Provider string
	// ID is the model string from the agent declaration.
	ID string
	// API is the engine API the provider entry uses.
	API string
	// BaseURL is the provider endpoint: kagent's base_url when set, else the
	// provider's public endpoint.
	BaseURL string
}

// Ref returns "<provider>/<id>", the engine's --model argument and the value
// of the TORUS_TITLE_MODEL and TORUS_PERMISSION_MODEL pins. A nil Model has
// no ref.
func (m *Model) Ref() string {
	if m == nil {
		return ""
	}
	return m.Provider + "/" + m.ID
}

// EnvPins returns the environment entries that keep the ambient title and
// permission calls on the declared model, in the order they are exported. A
// nil Model yields none.
func (m *Model) EnvPins() []string {
	if m == nil {
		return nil
	}
	ref := m.Ref()
	return []string{"TORUS_TITLE_MODEL=" + ref, "TORUS_PERMISSION_MODEL=" + ref}
}

// IsZero reports whether no model is declared: a nil Model, or one without a
// model id, which is the entry's reason to exist.
func (m *Model) IsZero() bool {
	return m == nil || m.ID == ""
}

// torusProvider prefixes kagent's provider name to form the torus provider
// name under chains.providers.
const torusProvider = "kagent-"

// engineAPI maps each supported kagent provider to the engine API its torus
// entry speaks, and the endpoint used when the declaration sets no base_url.
var engineAPI = map[string]struct {
	api     string
	baseURL string
}{
	"openai":    {api: "openai-completions", baseURL: "https://api.openai.com/v1"},
	"anthropic": {api: "anthropic-messages", baseURL: "https://api.anthropic.com"},
	"gemini":    {api: "google-generative-ai", baseURL: "https://generativelanguage.googleapis.com"},
}

// ModelFromConfig projects an agent's model declaration onto the torus model
// the harness declares in its config document. A nil config or an empty model
// string yields the zero Model and no error: the document carries no provider
// entry and the environment carries no pins. A provider the harness cannot
// express yet is an error naming it.
func ModelFromConfig(cfg *configv1.ADKModelConfig) (Model, error) {
	if cfg.GetModel() == "" {
		return Model{}, nil
	}
	name, baseURL := providerName(cfg), ""
	supported, ok := engineAPI[name]
	if !ok {
		return Model{}, fmt.Errorf("kagent model provider %q is not supported by the torus harness yet", name)
	}
	if baseURL = providerBaseURL(cfg); baseURL == "" {
		baseURL = supported.baseURL
	}
	return Model{
		Provider: torusProvider + name,
		ID:       cfg.GetModel(),
		API:      supported.api,
		BaseURL:  baseURL,
	}, nil
}

// providerName returns the schema name of the selected provider (the oneof
// field name as the proto spells it), or "" when none is set.
func providerName(cfg *configv1.ADKModelConfig) string {
	message := cfg.ProtoReflect()
	field := message.WhichOneof(message.Descriptor().Oneofs().ByName("provider"))
	if field == nil {
		return ""
	}
	return string(field.Name())
}

// providerBaseURL returns the base_url of the selected provider; the empty
// string selects the default endpoint.
func providerBaseURL(cfg *configv1.ADKModelConfig) string {
	switch cfg.GetProvider().(type) {
	case *configv1.ADKModelConfig_Openai:
		return strings.TrimSpace(cfg.GetOpenai().GetBaseUrl())
	case *configv1.ADKModelConfig_Anthropic:
		return strings.TrimSpace(cfg.GetAnthropic().GetBaseUrl())
	case *configv1.ADKModelConfig_Gemini:
		return strings.TrimSpace(cfg.GetGemini().GetBaseUrl())
	default:
		return ""
	}
}
