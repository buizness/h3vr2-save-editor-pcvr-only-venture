package main

import (
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

// openBrowser shows the editor in its own app window (Edge or Chrome "app mode": no tabs, no
// address bar) using a separate profile, so the window is its own process: when it closes, the
// app quits. Without Edge or Chrome it falls back to the default browser and the tab heartbeat.
func openBrowser(url string) {
	local := os.Getenv("LOCALAPPDATA")
	profile := filepath.Join(local, "H3VR2SaveEditor", "window")
	os.MkdirAll(profile, 0o755)
	for _, exe := range appBrowsers() {
		if _, err := os.Stat(exe); err != nil {
			continue
		}
		cmd := exec.Command(exe, "--app="+url, "--user-data-dir="+profile, "--no-first-run",
			"--no-default-browser-check", "--window-size=1320,860", "--disable-features=Translate")
		if err := cmd.Start(); err != nil {
			continue
		}
		start := time.Now()
		go func() {
			cmd.Wait()
			if time.Since(start) > 5*time.Second { // the window was open and has been closed
				os.Exit(0)
			}
			// It exited at once (handed off to another window); the tab heartbeat takes over.
		}()
		return
	}
	cmd := exec.Command("rundll32", "url.dll,FileProtocolHandler", url)
	cmd.SysProcAttr = &syscall.SysProcAttr{HideWindow: true}
	cmd.Start()
}

func appBrowsers() []string {
	var out []string
	for _, env := range []string{"ProgramFiles(x86)", "ProgramFiles", "LOCALAPPDATA"} {
		base := os.Getenv(env)
		if base == "" {
			continue
		}
		out = append(out, filepath.Join(base, "Microsoft", "Edge", "Application", "msedge.exe"))
	}
	for _, env := range []string{"ProgramFiles", "ProgramFiles(x86)", "LOCALAPPDATA"} {
		base := os.Getenv(env)
		if base == "" {
			continue
		}
		out = append(out, filepath.Join(base, "Google", "Chrome", "Application", "chrome.exe"))
	}
	return out
}
