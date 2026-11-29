// Copied from github.com/kagent-dev/kagent/go/harness/internal/utils (Apache-2.0, v1.0.1),
// with TestEnsurePrivateDirRejectsSymlink added.

package osutil

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestBoundedBufferConsumesWritesAndBoundsRetainedOutput(t *testing.T) {
	buffer := NewBoundedBuffer(5)
	for _, value := range []string{"abc", "def", "ghi"} {
		written, err := buffer.Write([]byte(value))
		if err != nil || written != len(value) {
			t.Fatalf("Write(%q) = %d, %v", value, written, err)
		}
	}
	if got := buffer.String(); got != "abcde" {
		t.Fatalf("String() = %q, want %q", got, "abcde")
	}
}

func TestReplacePrivateFileAtomicallyReplacesPrivateContents(t *testing.T) {
	path := filepath.Join(t.TempDir(), "nested", "state.json")
	for _, contents := range []string{"before", "after"} {
		if err := ReplacePrivateFile(path, []byte(contents)); err != nil {
			t.Fatal(err)
		}
	}
	contents, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	if string(contents) != "after" {
		t.Fatalf("contents = %q, want %q", contents, "after")
	}
	if info, err := os.Stat(path); err != nil || info.Mode().Perm() != 0o600 {
		t.Fatalf("file permissions = %v, %v", info, err)
	}
	if info, err := os.Stat(filepath.Dir(path)); err != nil || info.Mode().Perm() != 0o700 {
		t.Fatalf("directory permissions = %v, %v", info, err)
	}
}

func TestEnsurePrivateDirRejectsSymlink(t *testing.T) {
	dir := t.TempDir()
	target := filepath.Join(dir, "real")
	if err := os.Mkdir(target, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(dir, "link")
	if err := os.Symlink(target, link); err != nil {
		t.Fatal(err)
	}
	err := EnsurePrivateDir(link)
	if err == nil {
		t.Fatal("EnsurePrivateDir(symlink) = nil error, want rejection")
	}
	if !strings.Contains(err.Error(), "is not a directory") {
		t.Fatalf("EnsurePrivateDir(symlink) = %q, want error containing %q", err, "is not a directory")
	}
}
