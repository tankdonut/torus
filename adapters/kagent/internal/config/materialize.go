package config

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"path/filepath"
	"strings"

	jsonpatch "github.com/evanphx/json-patch/v5"

	"github.com/tankdonut/torus/adapters/kagent/internal/osutil"
)

// torusConfig is the torus config document. Fields marshal in declaration
// order, so the rendered bytes are stable.
type torusConfig struct {
	Chains torusChains `json:"chains"`
}

type torusChains struct {
	Providers map[string]torusProviderEntry `json:"providers"`
}

type torusProviderEntry struct {
	BaseURL string          `json:"baseUrl"`
	API     string          `json:"api"`
	Models  []torusModelRef `json:"models"`
}

type torusModelRef struct {
	ID   string `json:"id"`
	Name string `json:"name"`
}

// emptyDocument is the render of a harness whose agent declares no model.
var emptyDocument = []byte("{}\n")

// Render produces the torus config document that declares model's provider
// entry under chains.providers. The entry carries no apiKey: torus falls back
// to the provider name as a dummy literal, and the egress gateway swaps the
// header for the real credential by origin. A nil or zero model renders `{}`.
func Render(model *Model) ([]byte, error) {
	if model == nil || model.IsZero() {
		return bytes.Clone(emptyDocument), nil
	}
	document := torusConfig{
		Chains: torusChains{
			Providers: map[string]torusProviderEntry{
				model.Provider: {
					BaseURL: model.BaseURL,
					API:     model.API,
					Models:  []torusModelRef{{ID: model.ID, Name: model.ID}},
				},
			},
		},
	}
	rendered, err := json.MarshalIndent(document, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("render torus config: %w", err)
	}
	return append(rendered, '\n'), nil
}

// MaterializeConfig writes the torus config document to <dir>/config.json,
// the file the engine reads from its TORUS_HOME. merge is the value of
// KAGENT_TORUS_CONFIG_JSON: an RFC 7386 merge patch over the rendered
// document, where objects merge recursively, arrays and scalars replace, and
// null deletes. A blank merge leaves the rendered document as is. Nothing is
// written, and nil is returned, when the agent declares no model and the
// merge is blank.
func MaterializeConfig(dir string, model *Model, merge string) error {
	rendered, err := Render(model)
	if err != nil {
		return err
	}
	document := rendered
	if patch := strings.TrimSpace(merge); patch != "" {
		document, err = mergePatch(rendered, []byte(patch))
		if err != nil {
			return err
		}
	} else if model.IsZero() {
		return nil
	}
	return osutil.ReplacePrivateFile(filepath.Join(dir, "config.json"), document)
}

// mergePatch applies an RFC 7386 merge patch to the rendered document and
// re-indents the result, since the patch library returns compact JSON. The
// result must stay a JSON object: a torus config is an object, and a patch
// that is an array, a scalar, or null would replace the document wholesale.
func mergePatch(rendered, patch []byte) ([]byte, error) {
	if !json.Valid(patch) {
		return nil, errors.New("KAGENT_TORUS_CONFIG_JSON is not valid JSON")
	}
	merged, err := jsonpatch.MergePatch(rendered, patch)
	if err != nil {
		return nil, fmt.Errorf("KAGENT_TORUS_CONFIG_JSON: %w", err)
	}
	return reindent(merged)
}

// reindent decodes a compact JSON document and re-encodes it with two-space
// indentation and a trailing newline, keeping numbers as written. A document
// that is not a JSON object is rejected.
func reindent(document []byte) ([]byte, error) {
	decoder := json.NewDecoder(bytes.NewReader(document))
	decoder.UseNumber()
	var value any
	if err := decoder.Decode(&value); err != nil {
		return nil, fmt.Errorf("KAGENT_TORUS_CONFIG_JSON produced an unreadable document: %w", err)
	}
	if _, ok := value.(map[string]any); !ok {
		return nil, fmt.Errorf("KAGENT_TORUS_CONFIG_JSON must merge an object over the torus config, not %s", jsonKind(value))
	}
	var buf bytes.Buffer
	encoder := json.NewEncoder(&buf)
	encoder.SetIndent("", "  ")
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(value); err != nil {
		return nil, fmt.Errorf("KAGENT_TORUS_CONFIG_JSON: %w", err)
	}
	return buf.Bytes(), nil
}

// jsonKind names the JSON type of a decoded value for an error message.
func jsonKind(value any) string {
	switch value.(type) {
	case nil:
		return "null"
	case bool, json.Number:
		return "a scalar"
	case []any:
		return "an array"
	default:
		return "an object"
	}
}
