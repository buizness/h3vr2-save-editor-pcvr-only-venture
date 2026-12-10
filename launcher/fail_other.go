//go:build !windows

package main

import (
	"fmt"
	"os"
)

func fail(msg string) { fmt.Fprintln(os.Stderr, "FAIL:", msg); os.Exit(1) }
