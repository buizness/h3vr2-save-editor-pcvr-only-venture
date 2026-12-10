// H3VR2 Save Editor (Windows): serves the editor page on 127.0.0.1 and does the file work the
// browser isn't allowed to do (AppData). Only folders the user opens in the page (plus the backup
// folder) can be read or written, and every request must carry this run's secret token.
package main

import (
	"crypto/rand"
	_ "embed"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"time"
)

//go:embed page.html
var page string

var (
	token    string
	mu       sync.Mutex
	roots    []string // folders the user opened; every path used must be inside one
	lastPing = time.Now()
)

func main() {
	b := make([]byte, 24)
	rand.Read(b)
	token = hex.EncodeToString(b)

	backup := backupDir()
	allow(backup)

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fatal("Couldn't start: " + err.Error())
	}
	addr := ln.Addr().String()

	mux := http.NewServeMux()
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" || r.Host != addr {
			http.NotFound(w, r)
			return
		}
		boot, _ := json.Marshal(map[string]any{"token": token, "saves": findSaves(), "backup": backup, "sep": string(filepath.Separator)})
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		w.Header().Set("Cache-Control", "no-store")
		io.WriteString(w, strings.Replace(page, "/*H3EXE*/null", string(boot), 1))
	})
	api := func(path string, h func(w http.ResponseWriter, r *http.Request) error) {
		mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) {
			if r.Host != addr || r.Header.Get("X-Token") != token {
				http.Error(w, "forbidden", http.StatusForbidden)
				return
			}
			if err := h(w, r); err != nil {
				code := http.StatusBadRequest
				if errors.Is(err, os.ErrNotExist) {
					code = http.StatusNotFound
				}
				http.Error(w, err.Error(), code)
			}
		})
	}

	api("/api/ping", func(w http.ResponseWriter, r *http.Request) error {
		mu.Lock()
		lastPing = time.Now()
		mu.Unlock()
		return nil
	})
	api("/api/open", func(w http.ResponseWriter, r *http.Request) error {
		p, err := filepath.Abs(strings.Trim(strings.TrimSpace(r.URL.Query().Get("path")), `"'`))
		if err != nil {
			return err
		}
		st, err := os.Stat(p)
		if err != nil {
			return fmt.Errorf("%s doesn't exist", p)
		}
		if !st.IsDir() {
			return fmt.Errorf("%s is a file, not a folder", p)
		}
		allow(p)
		return json.NewEncoder(w).Encode(map[string]string{"path": p, "name": filepath.Base(p)})
	})
	api("/api/stat", func(w http.ResponseWriter, r *http.Request) error {
		p, err := checked(r)
		if err != nil {
			return err
		}
		st, err := os.Stat(p)
		if err != nil {
			return err
		}
		kind := "file"
		if st.IsDir() {
			kind = "directory"
		}
		return json.NewEncoder(w).Encode(map[string]any{"kind": kind, "size": st.Size()})
	})
	api("/api/list", func(w http.ResponseWriter, r *http.Request) error {
		p, err := checked(r)
		if err != nil {
			return err
		}
		ents, err := os.ReadDir(p)
		if err != nil {
			return err
		}
		out := []map[string]string{}
		for _, e := range ents {
			kind := "file"
			if e.IsDir() {
				kind = "directory"
			} else if !e.Type().IsRegular() {
				continue
			}
			out = append(out, map[string]string{"name": e.Name(), "kind": kind})
		}
		return json.NewEncoder(w).Encode(out)
	})
	api("/api/read", func(w http.ResponseWriter, r *http.Request) error {
		p, err := checked(r)
		if err != nil {
			return err
		}
		data, err := os.ReadFile(p)
		if err != nil {
			return err
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		_, err = w.Write(data)
		return err
	})
	api("/api/write", func(w http.ResponseWriter, r *http.Request) error {
		if r.Method != http.MethodPost {
			return errors.New("POST only")
		}
		p, err := checked(r)
		if err != nil {
			return err
		}
		data, err := io.ReadAll(io.LimitReader(r.Body, 512<<20))
		if err != nil {
			return err
		}
		// Write next to the target, then swap it in, so a failed write never leaves half a file.
		tmp := p + ".h3vr2-writing"
		if err := os.WriteFile(tmp, data, 0o644); err != nil {
			return err
		}
		if err := os.Rename(tmp, p); err != nil {
			os.Remove(tmp)
			return err
		}
		return nil
	})
	api("/api/mkdir", func(w http.ResponseWriter, r *http.Request) error {
		p, err := checked(r)
		if err != nil {
			return err
		}
		return os.MkdirAll(p, 0o755)
	})
	api("/api/remove", func(w http.ResponseWriter, r *http.Request) error {
		if r.Method != http.MethodPost {
			return errors.New("POST only")
		}
		p, err := checked(r)
		if err != nil {
			return err
		}
		if st, err := os.Stat(p); err != nil || st.IsDir() {
			return errors.New("only files can be removed")
		}
		return os.Remove(p)
	})

	go func() { // quit a while after the editor tab is closed
		for range time.Tick(15 * time.Second) {
			mu.Lock()
			idle := time.Since(lastPing)
			mu.Unlock()
			if idle > 4*time.Minute {
				os.Exit(0)
			}
		}
	}()

	openBrowser("http://" + addr + "/")
	http.Serve(ln, mux)
}

func allow(p string) {
	mu.Lock()
	defer mu.Unlock()
	p = filepath.Clean(p)
	for _, r := range roots {
		if strings.EqualFold(r, p) {
			return
		}
	}
	roots = append(roots, p)
}

// checked returns the request's path if it's inside a folder the user opened.
func checked(r *http.Request) (string, error) {
	p, err := filepath.Abs(r.URL.Query().Get("path"))
	if err != nil {
		return "", err
	}
	p = filepath.Clean(p)
	mu.Lock()
	defer mu.Unlock()
	for _, root := range roots {
		if strings.EqualFold(p, root) || strings.HasPrefix(strings.ToLower(p), strings.ToLower(root)+string(filepath.Separator)) {
			return p, nil
		}
	}
	return "", errors.New("that path is outside the folders opened in the editor")
}

func findSaves() []string {
	local := os.Getenv("LOCALAPPDATA")
	if local == "" {
		home, _ := os.UserHomeDir()
		local = filepath.Join(home, "AppData", "Local")
	}
	found, _ := filepath.Glob(filepath.Join(local, "Venture", "data", "users", "*", "com.rustltd.h3vr2", "external-data", "files", "SaveData"))
	sort.Strings(found)
	if found == nil {
		found = []string{}
	}
	return found
}

func backupDir() string {
	home, _ := os.UserHomeDir()
	docs := filepath.Join(home, "Documents")
	if st, err := os.Stat(filepath.Join(home, "OneDrive", "Documents")); err == nil && st.IsDir() {
		if _, err := os.Stat(docs); err != nil {
			docs = filepath.Join(home, "OneDrive", "Documents")
		}
	}
	p := filepath.Join(docs, "My Games") // the page keeps backups in H3VR2_SaveBackups inside it
	os.MkdirAll(filepath.Join(p, "H3VR2_SaveBackups"), 0o755)
	return p
}

func fatal(msg string) {
	exec.Command("msg", "*", "H3VR2 Save Editor: "+msg).Run()
	os.Exit(1)
}
