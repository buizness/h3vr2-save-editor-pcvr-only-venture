//go:build !windows

package main

import (
	"fmt"
	"os"
)

// Test builds only: print the address instead of opening a browser.
func openBrowser(url string) { fmt.Fprintln(os.Stderr, "URL", url) }
