package config

import (
	"bytes"
	"encoding/json"
	"flag"
	"os"
	"path/filepath"
	"strings"
	"testing"

	configv1 "github.com/kagent-dev/kagent/go/api/gen/kagent/config/v1"
)

var updateGoldens = flag.Bool("update-goldens", false, "rewrite the testdata golden files with the current output")

// goldenModel is the declaration the golden files render: model glm-5.3 on
// the named provider with no base_url.
func goldenModel(provider string) *configv1.ADKModelConfig {
	cfg := &configv1.ADKModelConfig{Model: "glm-5.3"}
	switch provider {
	case "openai":
		cfg.Provider = &configv1.ADKModelConfig_Openai{Openai: &configv1.ADKOpenAI{}}
	case "anthropic":
		cfg.Provider = &configv1.ADKModelConfig_Anthropic{Anthropic: &configv1.ADKAnthropic{}}
	case "gemini":
		cfg.Provider = &configv1.ADKModelConfig_Gemini{Gemini: &configv1.ADKGemini{}}
	}
	return cfg
}

func TestRenderMatchesGoldens(t *testing.T) {
	for _, provider := range []string{"openai", "anthropic", "gemini"} {
		t.Run(provider, func(t *testing.T) {
			model, err := ModelFromConfig(goldenModel(provider))
			if err != nil {
				t.Fatalf("ModelFromConfig() error = %v", err)
			}
			got, err := Render(&model)
			if err != nil {
				t.Fatalf("Render() error = %v", err)
			}
			assertGolden(t, filepath.Join("testdata", "model-"+provider+".json"), got)
		})
	}
}

func TestRenderEmptyModel(t *testing.T) {
	for _, model := range []*Model{nil, {}, {Provider: "kagent-openai"}} {
		got, err := Render(model)
		if err != nil {
			t.Fatalf("Render(%+v) error = %v", model, err)
		}
		if !bytes.Equal(got, []byte("{}\n")) {
			t.Errorf("Render(%+v) = %q, want \"{}\\n\"", model, got)
		}
	}
}

func TestRenderBaseURLOverride(t *testing.T) {
	model, err := ModelFromConfig(openAIModel("https://litellm.internal:4000/v1"))
	if err != nil {
		t.Fatalf("ModelFromConfig() error = %v", err)
	}
	got, err := Render(&model)
	if err != nil {
		t.Fatalf("Render() error = %v", err)
	}
	want := `{
  "chains": {
    "providers": {
      "kagent-openai": {
        "baseUrl": "https://litellm.internal:4000/v1",
        "api": "openai-completions",
        "models": [
          {
            "id": "glm-5.3",
            "name": "glm-5.3"
          }
        ]
      }
    }
  }
}
`
	if string(got) != want {
		t.Errorf("Render() with a base_url override =\n%s\nwant\n%s", got, want)
	}
	if bytes.Contains(got, []byte("apiKey")) {
		t.Error("Render() must not emit apiKey: the egress gateway replaces the header by origin")
	}
}

// mergeCase is one row of testdata/merge.json.
type mergeCase struct {
	// Name labels the case.
	Name string `json:"name"`
	// Model is the kagent provider the declaration names, or "" for none.
	Model string `json:"model"`
	// Merge is the KAGENT_TORUS_CONFIG_JSON value.
	Merge string `json:"merge"`
	// Want is the exact document expected on disk; omitted for error cases.
	Want string `json:"want"`
	// WantError reports that MaterializeConfig must fail.
	WantError bool `json:"wantError"`
	// WantNoFile reports that nothing is written.
	WantNoFile bool `json:"wantNoFile"`
}

func TestMaterializeConfigMergeTable(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("testdata", "merge.json"))
	if err != nil {
		t.Fatalf("read merge table: %v", err)
	}
	var table struct {
		Cases []mergeCase `json:"cases"`
	}
	if err := json.Unmarshal(raw, &table); err != nil {
		t.Fatalf("parse merge table: %v", err)
	}
	if len(table.Cases) == 0 {
		t.Fatal("merge table has no cases")
	}
	for _, test := range table.Cases {
		t.Run(test.Name, func(t *testing.T) {
			var model *Model
			if test.Model != "" {
				derived, err := ModelFromConfig(goldenModel(test.Model))
				if err != nil {
					t.Fatalf("ModelFromConfig() error = %v", err)
				}
				model = &derived
			}
			dir := t.TempDir()
			err := MaterializeConfig(dir, model, test.Merge)
			path := filepath.Join(dir, "config.json")
			if test.WantError {
				if err == nil {
					t.Fatalf("MaterializeConfig() error = nil, want one naming KAGENT_TORUS_CONFIG_JSON")
				}
				if !strings.Contains(err.Error(), "KAGENT_TORUS_CONFIG_JSON") {
					t.Errorf("MaterializeConfig() error = %q, want it to name KAGENT_TORUS_CONFIG_JSON", err)
				}
				if _, statErr := os.Stat(path); statErr == nil {
					t.Error("MaterializeConfig() wrote config.json despite the error")
				}
				return
			}
			if err != nil {
				t.Fatalf("MaterializeConfig() error = %v", err)
			}
			if test.WantNoFile {
				if _, statErr := os.Stat(path); !os.IsNotExist(statErr) {
					t.Errorf("MaterializeConfig() wrote %s, want nothing", path)
				}
				return
			}
			got, err := os.ReadFile(path)
			if err != nil {
				t.Fatalf("read config.json: %v", err)
			}
			info, err := os.Stat(path)
			if err != nil {
				t.Fatal(err)
			}
			if info.Mode().Perm() != 0o600 {
				t.Errorf("config.json mode = %o, want 600", info.Mode().Perm())
			}
			if string(got) != test.Want {
				t.Errorf("config.json differs:\n--- want\n%s\n--- got\n%s", test.Want, got)
			}
		})
	}
}

func TestMaterializeConfigRejectsNonObjectDocuments(t *testing.T) {
	model, err := ModelFromConfig(goldenModel("openai"))
	if err != nil {
		t.Fatalf("ModelFromConfig() error = %v", err)
	}
	for _, test := range []struct{ merge, wantErr string }{
		{merge: "[1,2]", wantErr: "KAGENT_TORUS_CONFIG_JSON must merge an object over the torus config, not an array"},
		{merge: "null", wantErr: "KAGENT_TORUS_CONFIG_JSON must merge an object over the torus config, not null"},
		{merge: "42", wantErr: "KAGENT_TORUS_CONFIG_JSON must merge an object over the torus config, not a scalar"},
		{merge: "{", wantErr: "KAGENT_TORUS_CONFIG_JSON is not valid JSON"},
	} {
		t.Run(test.merge, func(t *testing.T) {
			dir := t.TempDir()
			err := MaterializeConfig(dir, &model, test.merge)
			if err == nil || err.Error() != test.wantErr {
				t.Fatalf("MaterializeConfig() error = %v, want exactly %q", err, test.wantErr)
			}
			if entries, _ := os.ReadDir(dir); len(entries) != 0 {
				t.Errorf("MaterializeConfig() left %v in %s, want an empty directory", entries, dir)
			}
		})
	}
}

func TestMaterializeConfigMatchesGoldenWithoutMerge(t *testing.T) {
	dir := t.TempDir()
	model, err := ModelFromConfig(goldenModel("openai"))
	if err != nil {
		t.Fatalf("ModelFromConfig() error = %v", err)
	}
	if err := MaterializeConfig(dir, &model, "   "); err != nil {
		t.Fatalf("MaterializeConfig() error = %v", err)
	}
	got, err := os.ReadFile(filepath.Join(dir, "config.json"))
	if err != nil {
		t.Fatalf("read config.json: %v", err)
	}
	golden, err := os.ReadFile(filepath.Join("testdata", "model-openai.json"))
	if err != nil {
		t.Fatalf("read golden: %v", err)
	}
	if !bytes.Equal(got, golden) {
		t.Errorf("MaterializeConfig() without a merge differs from the OpenAI golden:\n--- golden\n%s\n--- written\n%s", golden, got)
	}
}

// assertGolden compares got against a golden file byte for byte, writing the
// file instead when -update-goldens is set.
func assertGolden(t *testing.T, path string, got []byte) {
	t.Helper()
	if *updateGoldens {
		if err := os.WriteFile(path, got, 0o644); err != nil {
			t.Fatalf("write golden %s: %v", path, err)
		}
		return
	}
	want, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("read golden %s: %v", path, err)
	}
	if !bytes.Equal(want, got) {
		t.Errorf("%s differs from the rendered document:\n--- golden\n%s\n--- rendered\n%s", path, want, got)
	}
}
