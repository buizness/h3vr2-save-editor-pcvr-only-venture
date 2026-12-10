// One-file H3VR2 Save Editor: carries the whole desktop app inside. On first run it unpacks to
// %LOCALAPPDATA%\H3VR2SaveEditor\app-<version>, then starts it; later runs start it right away.
package main

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	_ "embed"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
)

//go:embed app.zip
var appZip []byte

const appDir = "H3VR2 Save Editor"
const appExe = "H3VR2 Save Editor.exe"

func main() {
	sum := sha256.Sum256(appZip)
	ver := hex.EncodeToString(sum[:6])
	local := os.Getenv("LOCALAPPDATA")
	if local == "" {
		home, _ := os.UserHomeDir()
		local = filepath.Join(home, "AppData", "Local")
	}
	base := filepath.Join(local, "H3VR2SaveEditor")
	dest := filepath.Join(base, "app-"+ver)
	exe := filepath.Join(dest, appDir, appExe)

	if _, err := os.Stat(filepath.Join(dest, ".complete")); err != nil {
		if err := unpack(base, dest); err != nil {
			fail("Couldn't unpack the editor into " + base + ":\n" + err.Error())
		}
		cleanOld(base, "app-"+ver)
	}
	cmd := exec.Command(exe, os.Args[1:]...)
	cmd.Dir = filepath.Dir(exe)
	if err := cmd.Start(); err != nil {
		os.RemoveAll(dest) // broken install: unpack again next time
		fail("Couldn't start the editor:\n" + err.Error() + "\n\nRun it again to reinstall.")
	}
}

// unpack extracts into a temporary folder, then moves it into place, so a half-finished unpack
// is never used.
func unpack(base, dest string) error {
	if err := os.MkdirAll(base, 0o755); err != nil {
		return err
	}
	tmp, err := os.MkdirTemp(base, "unpacking-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	zr, err := zip.NewReader(bytes.NewReader(appZip), int64(len(appZip)))
	if err != nil {
		return err
	}
	for _, f := range zr.File {
		p := filepath.Join(tmp, filepath.FromSlash(f.Name))
		if !strings.HasPrefix(p, tmp+string(filepath.Separator)) {
			return fmt.Errorf("bad path in package: %s", f.Name)
		}
		if f.FileInfo().IsDir() {
			if err := os.MkdirAll(p, 0o755); err != nil {
				return err
			}
			continue
		}
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			return err
		}
		if err := extract(f, p); err != nil {
			return err
		}
	}
	if err := os.WriteFile(filepath.Join(tmp, ".complete"), []byte("ok"), 0o644); err != nil {
		return err
	}
	os.RemoveAll(dest)
	return os.Rename(tmp, dest)
}

func extract(f *zip.File, p string) error {
	r, err := f.Open()
	if err != nil {
		return err
	}
	defer r.Close()
	w, err := os.Create(p)
	if err != nil {
		return err
	}
	if _, err := io.Copy(w, r); err != nil {
		w.Close()
		return err
	}
	return w.Close()
}

// cleanOld removes earlier versions this launcher unpacked (never anything else).
func cleanOld(base, keep string) {
	ents, _ := os.ReadDir(base)
	for _, e := range ents {
		n := e.Name()
		if e.IsDir() && n != keep && (strings.HasPrefix(n, "app-") || strings.HasPrefix(n, "unpacking-")) {
			os.RemoveAll(filepath.Join(base, n))
		}
	}
}
